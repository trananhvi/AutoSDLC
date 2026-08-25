import type { JiraClient } from './client.ts';

export class TransitionError extends Error {
  constructor(
    readonly issueKey: string,
    readonly target: string,
    readonly available: string[],
  ) {
    super(
      `Cannot move ${issueKey} to "${target}". Reachable from its current status: ` +
        `${available.join(', ') || '(none)'}. If the status exists but is not listed, it is not ` +
        `wired into the project workflow yet.`,
    );
    this.name = 'TransitionError';
  }
}

const norm = (value: string) => value.trim().toLowerCase();

/**
 * Moves an issue to a status by name.
 *
 * Jira has no "set status" call: you fetch the transitions legal from the
 * issue's *current* status and post one by id. Those ids differ per project and
 * per workflow, so they are always resolved at runtime rather than configured.
 *
 * Returns false when the issue is already in the target status, which makes
 * the call idempotent and safe to run on resume after a crash.
 */
export async function moveTo(client: JiraClient, issueKey: string, target: string): Promise<boolean> {
  const issue = await client.getIssue(issueKey, ['status']);
  if (norm(issue.fields.status.name) === norm(target)) return false;

  const { transitions } = await client.transitions(issueKey);
  const match = transitions.find((t) => norm(t.to.name) === norm(target));

  if (!match) {
    throw new TransitionError(issueKey, target, transitions.map((t) => t.to.name));
  }

  await client.doTransition(issueKey, match.id);
  return true;
}

/** Every status configured on the project, across all issue types. */
export async function projectStatuses(client: JiraClient, projectKey: string): Promise<string[]> {
  const byType = await client.request<Array<{ name: string; statuses: Array<{ name: string }> }>>(
    'GET',
    `/rest/api/3/project/${encodeURIComponent(projectKey)}/statuses`,
  );
  return [...new Set(byType.flatMap((t) => t.statuses.map((s) => s.name)))];
}

/**
 * The logical workflow, and the Jira status each state wants.
 *
 * Kept as data so a project whose board does not have the full set can still
 * run: `planStatuses` falls back to a coarser status and reports what it had to
 * merge, rather than failing at the first transition.
 */
export interface StatusMap {
  INTAKE: string;
  DECOMPOSE: string;
  DISPATCH: string;
  EPIC_DONE: string;
  REFINE: string;
  BUILD: string;
  REVIEW: string;
  TEST: string;
  DONE: string;
  NEEDS_HUMAN: string;
}

export const DESIRED_STATUSES: StatusMap = {
  INTAKE: 'Ready for AI',
  DECOMPOSE: 'Decomposing',
  DISPATCH: 'In Progress',
  EPIC_DONE: 'Done',
  REFINE: 'Refining',
  BUILD: 'In Progress',
  REVIEW: 'In Review',
  TEST: 'In Test',
  DONE: 'Done',
  NEEDS_HUMAN: 'Blocked',
};

/** Ordered fallbacks, coarsest last. Every list ends in a status Jira always has. */
const FALLBACKS: Record<keyof StatusMap, string[]> = {
  INTAKE: ['Ready for AI', 'To Do'],
  DECOMPOSE: ['Decomposing', 'In Progress'],
  DISPATCH: ['In Progress'],
  EPIC_DONE: ['Done'],
  REFINE: ['Refining', 'In Progress'],
  BUILD: ['In Progress'],
  REVIEW: ['In Review', 'In Progress'],
  TEST: ['In Test', 'In Review', 'In Progress'],
  DONE: ['Done'],
  NEEDS_HUMAN: ['Blocked', 'To Do'],
};

export interface StatusPlan {
  map: StatusMap;
  /** States that had to share a status with another, and what was lost. */
  degraded: Array<{ state: keyof StatusMap; wanted: string; using: string }>;
  missing: string[];
}

export function planStatuses(available: string[]): StatusPlan {
  const have = new Set(available.map(norm));
  const map = {} as StatusMap;
  const degraded: StatusPlan['degraded'] = [];
  const missing: string[] = [];

  for (const state of Object.keys(FALLBACKS) as Array<keyof StatusMap>) {
    const options = FALLBACKS[state];
    const chosen = options.find((name) => have.has(norm(name)));
    const wanted = options[0]!;

    if (!chosen) {
      // Nothing usable at all: keep the desired name so the error names it.
      map[state] = wanted;
      missing.push(wanted);
      continue;
    }
    map[state] = chosen;
    if (norm(chosen) !== norm(wanted)) {
      degraded.push({ state, wanted, using: chosen });
      if (!missing.includes(wanted)) missing.push(wanted);
    }
  }

  return { map, degraded, missing };
}
