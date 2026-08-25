import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/**
 * The contract a repository must satisfy to be an AutoSDLC target.
 *
 * This lives in the *target repo*, not here, because only that repo knows how
 * it is built. Customer 1's login page may be .NET and customer 2's bookstore
 * Node; the orchestrator never learns the difference, it just reads
 * `testCommand`. Every field has a Node-shaped default so a repo that follows
 * the common conventions needs no file at all.
 */

export const TargetContractSchema = z.object({
  /** The QA agent's only ground truth. Must exit non-zero on failure. */
  testCommand: z.string().min(1).default('npm test'),
  /** Run once per fresh worktree. Null for repos that need no install step. */
  installCommand: z.string().min(1).nullable().default('npm install'),
  /** Optional extra gate before a PR is opened. */
  typecheckCommand: z.string().min(1).nullable().default(null),
  /** Fed into the context pack so agents match house style. */
  conventionsFile: z.string().min(1).nullable().default('CONVENTIONS.md'),
  /** Branch naming: `auto/BOOK-3`. */
  branchPrefix: z.string().min(1).default('auto/'),
  /** Where agents write structured JSON output. Must be gitignored. */
  artifactDir: z.string().min(1).default('.autosdlc'),
  /** Hints for the repo map. Empty means "let the agent find its own way". */
  entryPoints: z.array(z.string()).default([]),
  /** Paths agents must never modify, on top of the global policy denylist. */
  protectedPaths: z.array(z.string()).default([]),
});

export type TargetContract = z.infer<typeof TargetContractSchema>;

export const TARGET_FILENAME = 'autosdlc.target.json';

export interface LoadedTarget {
  contract: TargetContract;
  /** False when the repo has no `autosdlc.target.json` and defaults were used. */
  explicit: boolean;
  path: string;
}

/**
 * Reads the target contract from a repo, falling back to defaults.
 *
 * A missing file is not an error — it means "the Node defaults are fine" — but
 * `explicit: false` is worth surfacing in the dashboard, because a repo that
 * never declared its test command is one `npm test` away from silently
 * reporting green on a suite that never ran.
 */
export function loadTargetContract(repoPath: string): LoadedTarget {
  const path = resolve(repoPath, TARGET_FILENAME);

  if (!existsSync(path)) {
    return { contract: TargetContractSchema.parse({}), explicit: false, path };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${String(err)}`);
  }

  const parsed = TargetContractSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid ${TARGET_FILENAME} at ${path}:\n${issues}`);
  }

  return { contract: parsed.data, explicit: true, path };
}

/** Branch name for a story, e.g. `auto/BOOK-3`. */
export function branchNameFor(contract: TargetContract, issueKey: string): string {
  return `${contract.branchPrefix}${issueKey}`;
}
