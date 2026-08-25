/**
 * Shared vocabulary for the whole system.
 *
 * The two state machines are deliberately separate types: an epic run and a
 * story run share a table but never share a state value, so mixing them up is
 * a compile error rather than a runtime surprise.
 */

export type RunKind = 'epic' | 'story';

export const EPIC_STATES = [
  'INTAKE',
  'DECOMPOSE',
  'BACKLOG_READY',
  'DISPATCH',
  'EPIC_DONE',
  'NEEDS_HUMAN',
] as const;
export type EpicState = (typeof EPIC_STATES)[number];

export const STORY_STATES = [
  'REFINE',
  'BUILD',
  'REVIEW',
  'TEST',
  'VERIFY',
  'DONE',
  'NEEDS_HUMAN',
] as const;
export type StoryState = (typeof STORY_STATES)[number];

export type RunState = EpicState | StoryState;

/** Lifecycle of the run row itself, orthogonal to which state it sits in. */
export type RunStatus = 'running' | 'done' | 'blocked' | 'aborted' | 'failed';

export const AGENT_ROLES = ['ba-decompose', 'ba-refine', 'dev', 'reviewer', 'qa'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/**
 * How an agent step ended. `invalid_output` means the agent finished but its
 * JSON artifact failed schema validation — the repair-turn trigger.
 */
export type StepStatus =
  | 'running'
  | 'ok'
  | 'invalid_output'
  | 'denied'
  | 'timeout'
  | 'aborted'
  | 'rate_limited'
  | 'auth_failed'
  | 'failed';

export interface Run {
  id: string;
  kind: RunKind;
  parentRunId: string | null;
  issueKey: string;
  /** Derived from the issue key. Routes the run to a repository. */
  projectKey: string;
  title: string;
  state: RunState;
  status: RunStatus;
  /** Rework attempts consumed by this run (story runs only). */
  attempt: number;
  /** Dispatch order within the parent epic (story runs only). */
  ordinal: number | null;
  /** Client-side ESTIMATE from `claude -p`. Not a bill — we run on a subscription. */
  estCostUsd: number;
  startedAt: number;
  endedAt: number | null;
  error: string | null;
}

export interface Step {
  id: string;
  runId: string;
  agent: AgentRole;
  /** The run state this step was executing. */
  state: RunState;
  model: string | null;
  /** Captured from the `system/init` event; what makes `--resume` possible. */
  sessionId: string | null;
  status: StepStatus;
  exitCode: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estCostUsd: number;
  durationMs: number | null;
  /** Short human-readable outcome, e.g. "3 blocking findings". */
  verdict: string | null;
  startedAt: number;
  endedAt: number | null;
}

export const EVENT_TYPES = [
  // run lifecycle
  'run.started',
  'run.finished',
  'run.aborted',
  'run.failed',
  // epic level
  'epic.decomposed',
  'story.created',
  'story.dispatched',
  'story.skipped',
  // agent level
  'agent.started',
  'agent.text',
  'agent.thinking',
  'agent.finished',
  /** An agent's validated structured output, distinct from its process exit. */
  'agent.verdict',
  'subagent.text',
  // tools
  'tool.pre',
  'tool.post',
  'tool.denied',
  // runtime health
  'api.retry',
  'rate_limit.wait',
  'output.invalid',
  // effects
  'jira.issue.created',
  'jira.comment',
  'jira.transition',
  'git.commit',
  'pr.opened',
  'pr.merged',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface AutoEvent {
  id: number;
  runId: string;
  /** The owning epic run, so one JSONL file replays a whole feature. */
  rootRunId: string;
  stepId: string | null;
  ts: number;
  type: EventType;
  payload: Record<string, unknown>;
}

export type ArtifactKind =
  | 'backlog'
  | 'story'
  | 'review'
  | 'test-report'
  | 'diff'
  | 'pr'
  | 'transcript';

export interface Artifact {
  id: string;
  runId: string;
  kind: ArtifactKind;
  path: string | null;
  ref: string | null;
  createdAt: number;
}
