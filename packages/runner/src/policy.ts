import { isAbsolute, relative, resolve } from 'node:path';

/**
 * The safety layer. Evaluated in the orchestrator, called from the PreToolUse
 * hook bridge, so every rule lives in one testable place rather than being
 * duplicated across four agent configurations.
 *
 * Deny rules are deliberately narrow and specific. A broad rule that blocks
 * legitimate work teaches you nothing except that the agent gave up.
 */

export interface PolicyContext {
  /** The run's git worktree. Nothing outside it may be written. */
  worktreePath: string;
  /** Protected from agent pushes. */
  baseBranch: string;
  /** Repo-declared paths agents must not rewrite (from autosdlc.target.json). */
  protectedPaths?: string[];
  /**
   * Whether the orchestrator has recorded a green test run for this story.
   * Gates merges — an agent may never merge its own unverified work.
   */
  testsGreen?: boolean;
  /**
   * Agents commit; the orchestrator pushes.
   *
   * Denying `git push` outright is stronger than policing which branch it
   * targets, and it costs the agent nothing: its job is to produce commits.
   * With this off, no argument about refspecs or remotes can reach the network.
   */
  allowPush?: boolean;
}

export interface PolicyInput {
  toolName: string;
  toolInput: Record<string, unknown>;
}

export interface PolicyDecision {
  allow: boolean;
  /** Stable identifier for the rule that fired, so denials are countable. */
  rule?: string;
  reason?: string;
}

const ALLOW: PolicyDecision = { allow: true };

/** Split a shell line into the individual commands it actually runs. */
export function splitCommands(command: string): string[] {
  return command
    .split(/\r?\n|&&|\|\||[;|]/g)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function tokens(command: string): string[] {
  return command.split(/\s+/).filter((t) => t.length > 0);
}

/** Strips surrounding quotes so `"main"` and `main` compare equal. */
function unquote(value: string): string {
  return value.replace(/^['"]|['"]$/g, '');
}

function checkGitPush(command: string, ctx: PolicyContext): PolicyDecision | null {
  const parts = tokens(command);
  if (parts[0] !== 'git' || !parts.includes('push')) return null;

  if (!ctx.allowPush) {
    return {
      allow: false,
      rule: 'git.push.disabled',
      reason:
        'Agents commit; the orchestrator pushes and opens the pull request. ' +
        'Commit your work locally and finish — the branch will be published for you.',
    };
  }

  if (parts.some((t) => t === '--force' || t === '-f' || t.startsWith('--force-with-lease'))) {
    return {
      allow: false,
      rule: 'git.push.force',
      reason: 'Force-pushing is never permitted. Push a normal commit to the story branch.',
    };
  }

  const protectedNames = new Set([ctx.baseBranch, 'main', 'master']);
  // `git push origin main`, `git push origin HEAD:main`, `git push origin +main`
  for (const token of parts.slice(parts.indexOf('push') + 1)) {
    if (token.startsWith('-')) continue;
    const ref = unquote(token).replace(/^\+/, '');
    const target = ref.includes(':') ? ref.slice(ref.indexOf(':') + 1) : ref;
    if (protectedNames.has(target.replace(/^refs\/heads\//, ''))) {
      return {
        allow: false,
        rule: 'git.push.protected-branch',
        reason:
          `Pushing to "${target}" is not permitted. Work lands on the story branch and ` +
          'reaches the base branch only through a reviewed pull request.',
      };
    }
  }
  return null;
}

function checkDestructive(command: string, ctx: PolicyContext): PolicyDecision | null {
  const parts = tokens(command);

  if (parts[0] === 'rm' && parts.some((t) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(t))) {
    const targets = parts.slice(1).filter((t) => !t.startsWith('-')).map(unquote);
    const escaping = targets.filter((t) => !isInside(ctx.worktreePath, resolve(ctx.worktreePath, t)));
    if (targets.length === 0 || escaping.length > 0) {
      return {
        allow: false,
        rule: 'fs.recursive-delete',
        reason: `Recursive delete outside the run worktree is not permitted: ${escaping.join(', ') || '(no target)'}`,
      };
    }
  }

  if (parts[0] === 'git' && parts[1] === 'reset' && parts.includes('--hard')) {
    return {
      allow: false,
      rule: 'git.reset.hard',
      reason:
        'git reset --hard discards work the orchestrator may not have recorded. ' +
        'Revert specific files instead.',
    };
  }

  return null;
}

function checkMerge(command: string, ctx: PolicyContext): PolicyDecision | null {
  const isMerge =
    /\bgh\s+pr\s+merge\b/.test(command) ||
    /\bgit\s+merge\b/.test(command) ||
    /pulls\/\d+\/merge/.test(command);

  if (isMerge && !ctx.testsGreen) {
    return {
      allow: false,
      rule: 'pr.merge.unverified',
      reason:
        'Merging requires a recorded green test run for this story. ' +
        'The orchestrator merges; agents do not.',
    };
  }
  return null;
}

/**
 * A nested `claude --bare` would authenticate with an API key instead of the
 * subscription — the one thing this project must never do by accident.
 */
function checkNestedBare(command: string): PolicyDecision | null {
  if (/\bclaude\b/.test(command) && /(^|\s)--bare(\s|$)/.test(command)) {
    return {
      allow: false,
      rule: 'claude.bare',
      reason:
        '`claude --bare` bypasses subscription auth and requires an API key. ' +
        'This system never bills an API key.',
    };
  }
  return null;
}

/**
 * The one place a write target is judged, shared by the write tools and by
 * Bash.
 *
 * Keeping this single is not tidiness. The first version of this policy checked
 * only the write tools, and a live run walked straight through it with
 * `printf ... >> CONVENTIONS.md`. Any rule that exists for `Write` and not for
 * `Bash` is not a rule.
 */
function checkPathTarget(raw: string, ctx: PolicyContext, via: string): PolicyDecision | null {
  if (raw.length === 0) return null;
  const target = isAbsolute(raw) ? raw : resolve(ctx.worktreePath, raw);

  if (!isInside(ctx.worktreePath, target)) {
    return {
      allow: false,
      rule: 'fs.write-outside-worktree',
      reason: `Writes are confined to the run worktree. Refused ${via}: ${target}`,
    };
  }

  for (const protectedPath of ctx.protectedPaths ?? []) {
    if (resolve(ctx.worktreePath, protectedPath) === target) {
      return {
        allow: false,
        rule: 'fs.protected-path',
        reason:
          `${protectedPath} is declared protected by this repository and must not be ` +
          `modified (attempted ${via}).`,
      };
    }
  }
  return null;
}

function checkWritePath(input: PolicyInput, ctx: PolicyContext): PolicyDecision | null {
  const raw = input.toolInput.file_path ?? input.toolInput.path ?? input.toolInput.notebook_path;
  if (typeof raw !== 'string') return null;
  return checkPathTarget(raw, ctx, `via ${input.toolName}`);
}

/**
 * Files a shell line redirects into: `> f`, `>> f`, `2> f`.
 * Excludes `>&1`-style descriptor duplication and `/dev/null`.
 */
export function redirectTargets(command: string): string[] {
  const targets: string[] = [];
  const re = /(?:^|\s)(?:\d+)?>{1,2}(?!&)\s*("[^"]+"|'[^']+'|[^\s&|;<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    const target = unquote(match[1]!);
    if (target === '/dev/null' || target.toLowerCase() === 'nul') continue;
    targets.push(target);
  }
  return targets;
}

/** Files a command rewrites in place, without a redirect. */
export function inPlaceTargets(command: string): string[] {
  const parts = tokens(command);
  const positional = (from: number) =>
    parts.slice(from).filter((t) => !t.startsWith('-')).map(unquote);

  switch (parts[0]) {
    case 'tee':
      return positional(1);
    case 'sed':
      // Only `-i` rewrites the file; a plain sed just prints.
      return parts.some((t) => t === '-i' || t.startsWith('-i.')) ? positional(1).slice(-1) : [];
    case 'mv':
    case 'cp':
      // The destination is the last positional argument.
      return positional(1).slice(-1);
    case 'truncate':
      return positional(1);
    case 'dd':
      return parts.filter((t) => t.startsWith('of=')).map((t) => unquote(t.slice(3)));
    default:
      return [];
  }
}

function checkBashFileMutation(command: string, ctx: PolicyContext): PolicyDecision | null {
  for (const target of [...redirectTargets(command), ...inPlaceTargets(command)]) {
    const decision = checkPathTarget(target, ctx, 'via Bash');
    if (decision) return decision;
  }
  return null;
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit', 'MultiEdit']);

/**
 * The single entry point. Returns `allow: true` for anything no rule objects
 * to — this is a denylist, not an allowlist, because tool scoping via
 * `--allowedTools` already does the allowlisting.
 */
export function evaluateToolUse(input: PolicyInput, ctx: PolicyContext): PolicyDecision {
  if (WRITE_TOOLS.has(input.toolName)) {
    return checkWritePath(input, ctx) ?? ALLOW;
  }

  if (input.toolName === 'Bash') {
    const command = input.toolInput.command;
    if (typeof command !== 'string') return ALLOW;

    for (const segment of splitCommands(command)) {
      const decision =
        checkNestedBare(segment) ??
        checkGitPush(segment, ctx) ??
        checkDestructive(segment, ctx) ??
        checkMerge(segment, ctx) ??
        checkBashFileMutation(segment, ctx);
      if (decision) return decision;
    }
  }

  return ALLOW;
}
