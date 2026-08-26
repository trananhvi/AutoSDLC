export interface Run {
  id: string;
  kind: 'epic' | 'story';
  parentRunId: string | null;
  issueKey: string;
  projectKey: string;
  title: string;
  state: string;
  status: 'running' | 'done' | 'blocked' | 'aborted' | 'failed';
  attempt: number;
  ordinal: number | null;
  estCostUsd: number;
  startedAt: number;
  endedAt: number | null;
  error: string | null;
  live?: boolean;
  children?: number;
}

export interface Step {
  id: string;
  runId: string;
  agent: string;
  state: string;
  model: string | null;
  sessionId: string | null;
  status: string;
  inputTokens: number;
  outputTokens: number;
  estCostUsd: number;
  durationMs: number | null;
  verdict: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface Artifact {
  id: string;
  runId: string;
  kind: string;
  path: string | null;
  ref: string | null;
  createdAt: number;
}

export interface AutoEvent {
  id: number;
  runId: string;
  rootRunId: string;
  stepId: string | null;
  ts: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface RunDetail {
  run: Run;
  steps: Step[];
  children: Array<Run & { steps: Step[]; artifacts: Artifact[] }>;
  artifacts: Artifact[];
}

export interface Health {
  ok: boolean;
  uptimeSec: number;
  anthropicApiKeyPresent: boolean;
  activeRuns: Array<{ runId: string; issueKey: string; kind: string; startedAt: number }>;
  quota: { used: number; limit: number; remaining: number } | null;
  rateLimitPausedMs: number;
  trigger: string | null;
  projects: Array<{ key: string; label: string | null; repo: string }>;
}
