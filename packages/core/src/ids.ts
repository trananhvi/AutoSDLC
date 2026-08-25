import { randomUUID } from 'node:crypto';

/**
 * Readable, sortable-ish ids. Run ids show up in log lines, directory names and
 * the dashboard URL, so a raw UUID is a poor trade.
 */
export function newId(prefix: string): string {
  const stamp = Date.now().toString(36);
  const rand = randomUUID().slice(0, 8);
  return `${prefix}_${stamp}_${rand}`;
}

/** Filesystem-safe form of a Jira key, for worktree and artifact paths. */
export function slugKey(issueKey: string): string {
  return issueKey.replace(/[^A-Za-z0-9-]/g, '-').toUpperCase();
}

export const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

/**
 * `BOOK-3` → `BOOK`. Returns null for anything that isn't an issue key.
 *
 * Lives here rather than in projects.ts so the store can derive a run's project
 * without depending on config loading.
 */
export function projectKeyOf(issueKey: string): string | null {
  const match = /^([A-Z][A-Z0-9_]*)-\d+$/.exec(issueKey.trim());
  return match?.[1] ?? null;
}
