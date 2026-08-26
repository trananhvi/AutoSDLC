import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export class GitError extends Error {
  constructor(readonly args: string[], readonly stderr: string, readonly code: number | null) {
    super(`git ${args.join(' ')} failed (${code}): ${stderr.trim().slice(0, 400)}`);
    this.name = 'GitError';
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await run('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; code?: number };
    throw new GitError(args, e.stderr ?? String(err), e.code ?? null);
  }
}

export interface Workspace {
  /** Absolute path to the worktree the agent operates in. */
  path: string;
  branch: string;
  baseBranch: string;
  /** The commit the branch started from, for diffing what the agent did. */
  baseSha: string;
  remove(): Promise<void>;
}

export interface CreateWorkspaceOptions {
  repoPath: string;
  worktreeRoot: string;
  projectKey: string;
  runId: string;
  branch: string;
  baseBranch: string;
  remote: string;
  /**
   * Check out detached instead of creating a branch.
   *
   * Decomposition only reads the repository; leaving a branch behind for every
   * epic would litter the repo with refs nothing ever pushes.
   */
  detached?: boolean;
}

/**
 * Creates an isolated git worktree for one run.
 *
 * A worktree rather than a clone: it shares the object store, so setup is fast,
 * while the working directory is genuinely separate. The agent cannot see or
 * touch the main checkout, and a run that goes wrong is discarded by deleting a
 * directory.
 *
 * The branch always starts from the *remote* base, never from whatever happens
 * to be checked out locally — otherwise story N would silently build on an
 * uncommitted local edit.
 */
export async function createWorkspace(options: CreateWorkspaceOptions): Promise<Workspace> {
  const { repoPath, remote, baseBranch, branch } = options;
  const path = resolve(options.worktreeRoot, options.projectKey, options.runId);

  mkdirSync(resolve(options.worktreeRoot, options.projectKey), { recursive: true });
  await git(repoPath, ['fetch', remote, baseBranch, '--quiet']);

  // A retried run must not trip over its own leftovers. Order matters: a
  // branch checked out in *another* worktree cannot be deleted, and a retry
  // gets a fresh run id and therefore a fresh path — so clearing only this
  // path leaves the previous attempt still holding the branch.
  await removeWorktreeIfPresent(repoPath, path);
  await removeWorktreeForBranch(repoPath, branch);
  await deleteBranchIfPresent(repoPath, branch);

  const startPoint = `${remote}/${baseBranch}`;
  await git(
    repoPath,
    options.detached
      ? ['worktree', 'add', '--detach', path, startPoint]
      : ['worktree', 'add', '-b', branch, path, startPoint],
  );
  const baseSha = (await git(path, ['rev-parse', 'HEAD'])).trim();

  return {
    path,
    branch,
    baseBranch,
    baseSha,
    remove: async () => {
      await removeWorktreeIfPresent(repoPath, path);
    },
  };
}

async function removeWorktreeIfPresent(repoPath: string, path: string): Promise<void> {
  try {
    await git(repoPath, ['worktree', 'remove', path, '--force']);
  } catch {
    // Not registered as a worktree; fall through to the directory check.
  }
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  await git(repoPath, ['worktree', 'prune']).catch(() => undefined);
}

async function deleteBranchIfPresent(repoPath: string, branch: string): Promise<void> {
  await git(repoPath, ['branch', '-D', branch]).catch(() => undefined);
}

/** Every registered worktree and the branch it has checked out, if any. */
export async function listWorktrees(repoPath: string): Promise<Array<{ path: string; branch: string | null }>> {
  const out = await git(repoPath, ['worktree', 'list', '--porcelain']).catch(() => '');
  const worktrees: Array<{ path: string; branch: string | null }> = [];
  let current: { path: string; branch: string | null } | null = null;

  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      current = { path: trimmed.slice('worktree '.length), branch: null };
    } else if (trimmed.startsWith('branch ') && current) {
      current.branch = trimmed.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

/**
 * Releases a branch held by an earlier attempt's worktree.
 *
 * Git refuses to delete a branch that is checked out anywhere, so a failed run
 * leaves its branch permanently un-reusable until its worktree is removed. That
 * turned a retry of one story into a hard failure.
 */
async function removeWorktreeForBranch(repoPath: string, branch: string): Promise<void> {
  for (const worktree of await listWorktrees(repoPath)) {
    if (worktree.branch === branch) await removeWorktreeIfPresent(repoPath, worktree.path);
  }
}

export interface WorkStatus {
  dirty: boolean;
  /** Paths with uncommitted changes. */
  files: string[];
}

export async function status(path: string): Promise<WorkStatus> {
  const out = await git(path, ['status', '--porcelain']);
  const files = out.split('\n').map((l) => l.slice(3).trim()).filter(Boolean);
  return { dirty: files.length > 0, files };
}

export interface Commit {
  sha: string;
  subject: string;
}

/** Commits the agent added on top of the base. */
export async function commitsSince(path: string, baseSha: string): Promise<Commit[]> {
  const out = await git(path, ['log', '--format=%H%x1f%s', `${baseSha}..HEAD`]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject] = line.split('\x1f');
      return { sha: sha!.trim(), subject: subject ?? '' };
    });
}

export async function diffStat(path: string, baseSha: string): Promise<string> {
  return (await git(path, ['diff', '--stat', `${baseSha}..HEAD`])).trim();
}

export async function diff(path: string, baseSha: string): Promise<string> {
  return await git(path, ['diff', `${baseSha}..HEAD`]);
}

export async function changedFiles(path: string, baseSha: string): Promise<string[]> {
  const out = await git(path, ['diff', '--name-only', `${baseSha}..HEAD`]);
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

/**
 * Commits anything the agent left uncommitted.
 *
 * Agents forget to commit, or commit only part of their work. Rather than
 * failing the step, the orchestrator sweeps up — but records that it had to,
 * because an agent that never commits is a prompt problem worth seeing.
 */
export async function commitAll(path: string, message: string): Promise<string | null> {
  const { dirty } = await status(path);
  if (!dirty) return null;
  await git(path, ['add', '-A']);
  await git(path, ['commit', '-m', message, '--no-verify']);
  return (await git(path, ['rev-parse', 'HEAD'])).trim();
}

/**
 * Pushes the story branch.
 *
 * Done by the orchestrator, never by the agent: the agent has no network tools
 * at all, so it cannot push anywhere, to any branch, by any means.
 */
export async function pushBranch(path: string, remote: string, branch: string): Promise<void> {
  await git(path, ['push', '--set-upstream', remote, `${branch}:${branch}`]);
}
