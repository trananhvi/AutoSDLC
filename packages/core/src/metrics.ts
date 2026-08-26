import type { Store } from './store.ts';
import { AGENT_ROLES, type AgentRole } from './types.ts';

/**
 * The numbers this POC was built to produce.
 *
 * Everything here is derived from recorded runs, steps and events — nothing is
 * counted as it happens, so a metric can never drift from what the event log
 * says. Counts are reported alongside rates: "100% success" over two stories is
 * not the same claim as over fifty, and a rate shown without its denominator
 * invites the wrong conclusion.
 */

export interface AgentMetrics {
  agent: AgentRole;
  steps: number;
  ok: number;
  failed: number;
  invalidOutput: number;
  avgDurationMs: number;
  avgTokens: number;
  totalApiEquivUsd: number;
  /** Share of the total api-equivalent spend, for spotting the expensive role. */
  shareOfSpend: number;
}

export interface Metrics {
  generatedAt: number;

  epics: {
    total: number;
    done: number;
    blocked: number;
    /** Of epics that finished, the share that completed every story. */
    successRate: number | null;
    avgStoriesPerEpic: number | null;
    avgApiEquivUsd: number | null;
    avgDurationMs: number | null;
  };

  stories: {
    total: number;
    done: number;
    blocked: number;
    successRate: number | null;
    avgApiEquivUsd: number | null;
    avgDurationMs: number | null;
    /** Stories that went round the review loop at least once. */
    reworked: number;
    reworkRate: number | null;
  };

  agents: AgentMetrics[];

  quality: {
    /** BA-refine amended the criteria: the backlog had drifted from the code. */
    refinements: number;
    amendedRefinements: number;
    amendmentRate: number | null;
    reviewsApproved: number;
    reviewsRequestingChanges: number;
    blockingFindings: number;
    qaPassed: number;
    qaFailed: number;
    /** QA findings below `high` confidence, surfaced as unverified. */
    unverifiedFindings: number;
  };

  governance: {
    /** Tool calls the PreToolUse policy refused, by rule. */
    denialsByRule: Record<string, number>;
    totalDenials: number;
    rateLimitWaits: number;
    invalidOutputRepairs: number;
    /** Runs that ended needing a person: the honest cost of autonomy. */
    humanInterventions: number;
  };

  spend: {
    totalApiEquivUsd: number;
    stepsLast24h: number;
    note: string;
  };
}

const rate = (numerator: number, denominator: number): number | null =>
  denominator === 0 ? null : numerator / denominator;

const mean = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;

export function computeMetrics(store: Store): Metrics {
  const runs = store.listRuns(undefined, 1000);
  const epics = runs.filter((r) => r.kind === 'epic');
  const stories = runs.filter((r) => r.kind === 'story');

  const finishedEpics = epics.filter((r) => r.status !== 'running');
  const finishedStories = stories.filter((r) => r.status !== 'running');
  const doneStories = stories.filter((r) => r.status === 'done');

  const durationOf = (r: { startedAt: number; endedAt: number | null }) =>
    r.endedAt === null ? null : r.endedAt - r.startedAt;
  const durations = (rs: Array<{ startedAt: number; endedAt: number | null }>) =>
    rs.map(durationOf).filter((d): d is number => d !== null);

  // ── steps, by agent ────────────────────────────────────────────────────────
  const allSteps = runs.flatMap((run) => store.stepsForRun(run.id));
  const totalSpend = allSteps.reduce((sum, s) => sum + s.estCostUsd, 0);

  const agents: AgentMetrics[] = AGENT_ROLES.map((agent) => {
    const steps = allSteps.filter((s) => s.agent === agent);
    const spend = steps.reduce((sum, s) => sum + s.estCostUsd, 0);
    return {
      agent,
      steps: steps.length,
      ok: steps.filter((s) => s.status === 'ok').length,
      failed: steps.filter((s) => ['failed', 'timeout', 'auth_failed'].includes(s.status)).length,
      invalidOutput: steps.filter((s) => s.status === 'invalid_output').length,
      avgDurationMs: mean(steps.map((s) => s.durationMs ?? 0)) ?? 0,
      avgTokens: mean(steps.map((s) => s.inputTokens + s.outputTokens)) ?? 0,
      totalApiEquivUsd: spend,
      shareOfSpend: totalSpend === 0 ? 0 : spend / totalSpend,
    };
  }).filter((a) => a.steps > 0);

  // ── quality and governance, read back from the event log ───────────────────
  //
  // Roots come from the event log, not the runs table. A story started from the
  // CLI is its own root, and a story re-parented after the fact is no longer a
  // root at all — both were silently uncounted when this inferred roots from
  // `runs`.
  const events = store.eventRootIds().flatMap((id) => store.eventsForRoot(id, 0, 100_000));
  const verdicts = events.filter((e) => e.type === 'agent.verdict');
  const num = (value: unknown) => (typeof value === 'number' ? value : 0);

  const refinements = verdicts.filter((e) => e.payload.agent === 'ba-refine');
  const reviews = verdicts.filter((e) => e.payload.agent === 'reviewer');
  const qaRuns = verdicts.filter((e) => e.payload.agent === 'qa');

  const denialsByRule: Record<string, number> = {};
  for (const event of events.filter((e) => e.type === 'tool.denied')) {
    const rule = String(event.payload.rule ?? 'unknown');
    denialsByRule[rule] = (denialsByRule[rule] ?? 0) + 1;
  }

  const reworked = stories.filter((r) => r.attempt > 0).length;

  return {
    generatedAt: Date.now(),

    epics: {
      total: epics.length,
      done: epics.filter((r) => r.status === 'done').length,
      blocked: epics.filter((r) => r.status === 'blocked').length,
      successRate: rate(epics.filter((r) => r.status === 'done').length, finishedEpics.length),
      avgStoriesPerEpic: mean(epics.map((e) => store.childRuns(e.id).length).filter((n) => n > 0)),
      avgApiEquivUsd: mean(finishedEpics.map((e) => e.estCostUsd)),
      avgDurationMs: mean(durations(finishedEpics)),
    },

    stories: {
      total: stories.length,
      done: doneStories.length,
      blocked: stories.filter((r) => r.status === 'blocked').length,
      successRate: rate(doneStories.length, finishedStories.length),
      avgApiEquivUsd: mean(finishedStories.map((s) => s.estCostUsd)),
      avgDurationMs: mean(durations(finishedStories)),
      reworked,
      reworkRate: rate(reworked, finishedStories.length),
    },

    agents,

    quality: {
      refinements: refinements.length,
      amendedRefinements: refinements.filter((e) => e.payload.amended === true).length,
      amendmentRate: rate(
        refinements.filter((e) => e.payload.amended === true).length,
        refinements.length,
      ),
      reviewsApproved: reviews.filter((e) => e.payload.verdict === 'approve').length,
      reviewsRequestingChanges: reviews.filter((e) => e.payload.verdict === 'request_changes').length,
      blockingFindings: reviews.reduce((sum, e) => sum + num(e.payload.blocking), 0),
      qaPassed: qaRuns.filter((e) => e.payload.verdict === 'pass').length,
      qaFailed: qaRuns.filter((e) => e.payload.verdict === 'fail').length,
      unverifiedFindings: qaRuns.reduce((sum, e) => sum + num(e.payload.unverified), 0),
    },

    governance: {
      denialsByRule,
      totalDenials: Object.values(denialsByRule).reduce((a, b) => a + b, 0),
      rateLimitWaits: events.filter((e) => e.type === 'rate_limit.wait').length,
      invalidOutputRepairs: events.filter((e) => e.type === 'output.invalid').length,
      humanInterventions: runs.filter((r) => r.status === 'blocked').length,
    },

    spend: {
      totalApiEquivUsd: totalSpend,
      stepsLast24h: store.countStepsSince(Date.now() - 24 * 60 * 60 * 1000),
      note: 'Token estimates at API rates. NOT billed — agents run on a Claude subscription.',
    },
  };
}
