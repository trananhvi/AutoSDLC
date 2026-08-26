import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  AgentRole,
  Artifact,
  ArtifactKind,
  AutoEvent,
  EventType,
  Run,
  RunKind,
  RunState,
  RunStatus,
  Step,
  StepStatus,
} from './types.ts';
import { newId, projectKeyOf } from './ids.ts';

const SCHEMA_VERSION = 2;

const MIGRATIONS: string[] = [
  /* v1 */ `
  CREATE TABLE runs (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,
    parent_run_id TEXT REFERENCES runs(id),
    issue_key     TEXT NOT NULL,
    title         TEXT NOT NULL,
    state         TEXT NOT NULL,
    status        TEXT NOT NULL,
    attempt       INTEGER NOT NULL DEFAULT 0,
    ordinal       INTEGER,
    est_cost_usd  REAL NOT NULL DEFAULT 0,
    started_at    INTEGER NOT NULL,
    ended_at      INTEGER,
    error         TEXT
  );
  CREATE INDEX runs_parent  ON runs(parent_run_id);
  CREATE INDEX runs_issue   ON runs(issue_key);
  CREATE INDEX runs_status  ON runs(status);

  CREATE TABLE steps (
    id                     TEXT PRIMARY KEY,
    run_id                 TEXT NOT NULL REFERENCES runs(id),
    agent                  TEXT NOT NULL,
    state                  TEXT NOT NULL,
    model                  TEXT,
    session_id             TEXT,
    status                 TEXT NOT NULL,
    exit_code              INTEGER,
    input_tokens           INTEGER NOT NULL DEFAULT 0,
    output_tokens          INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens      INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens  INTEGER NOT NULL DEFAULT 0,
    est_cost_usd           REAL NOT NULL DEFAULT 0,
    duration_ms            INTEGER,
    verdict                TEXT,
    started_at             INTEGER NOT NULL,
    ended_at               INTEGER
  );
  CREATE INDEX steps_run ON steps(run_id, started_at);

  CREATE TABLE events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id      TEXT NOT NULL,
    root_run_id TEXT NOT NULL,
    step_id     TEXT,
    ts          INTEGER NOT NULL,
    type        TEXT NOT NULL,
    payload     TEXT NOT NULL
  );
  CREATE INDEX events_run  ON events(run_id, id);
  CREATE INDEX events_root ON events(root_run_id, id);

  CREATE TABLE artifacts (
    id         TEXT PRIMARY KEY,
    run_id     TEXT NOT NULL REFERENCES runs(id),
    kind       TEXT NOT NULL,
    path       TEXT,
    ref        TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX artifacts_run ON artifacts(run_id);

  CREATE TABLE cursors (
    name       TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,

  /* v2 — route work by Jira project, so two customers never share a repo. */ `
  ALTER TABLE runs ADD COLUMN project_key TEXT NOT NULL DEFAULT '';
  UPDATE runs SET project_key = substr(issue_key, 1, instr(issue_key, '-') - 1)
    WHERE project_key = '' AND instr(issue_key, '-') > 1;
  CREATE INDEX runs_project ON runs(project_key);
  `,
];

type RunRow = {
  id: string; kind: string; parent_run_id: string | null; issue_key: string; project_key: string;
  title: string; state: string; status: string; attempt: number; ordinal: number | null;
  est_cost_usd: number; started_at: number; ended_at: number | null; error: string | null;
};

type StepRow = {
  id: string; run_id: string; agent: string; state: string; model: string | null;
  session_id: string | null; status: string; exit_code: number | null;
  input_tokens: number; output_tokens: number; cache_read_tokens: number;
  cache_creation_tokens: number; est_cost_usd: number; duration_ms: number | null;
  verdict: string | null; started_at: number; ended_at: number | null;
};

export interface CreateRunInput {
  kind: RunKind;
  issueKey: string;
  title: string;
  state: RunState;
  parentRunId?: string | null;
  ordinal?: number | null;
}

export interface FinishStepInput {
  status: StepStatus;
  exitCode?: number | null;
  sessionId?: string | null;
  model?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  estCostUsd?: number;
  verdict?: string | null;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.migrate();
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    const current = row.user_version ?? 0;
    for (let v = current; v < SCHEMA_VERSION; v++) {
      this.db.exec(MIGRATIONS[v]!);
    }
    if (current < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  close(): void {
    this.db.close();
  }

  // ── runs ───────────────────────────────────────────────────────────────────

  createRun(input: CreateRunInput): Run {
    const id = newId(input.kind);
    const now = Date.now();
    // Derived, never passed in: the project key and the issue key cannot disagree.
    const projectKey = projectKeyOf(input.issueKey) ?? '';
    this.db
      .prepare(
        `INSERT INTO runs (id, kind, parent_run_id, issue_key, project_key, title, state, status,
                           attempt, ordinal, est_cost_usd, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, 0, ?)`,
      )
      .run(id, input.kind, input.parentRunId ?? null, input.issueKey, projectKey, input.title,
           input.state, input.ordinal ?? null, now);
    return this.getRun(id)!;
  }

  /** Every run recorded for one issue, newest first. */
  runsForIssue(issueKey: string, limit = 20): Run[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE issue_key = ? ORDER BY started_at DESC LIMIT ?')
      .all(issueKey, limit) as RunRow[];
    return rows.map(toRun);
  }

  /** Every run for one customer's project, newest first. */
  runsForProject(projectKey: string, limit = 50): Run[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE project_key = ? ORDER BY started_at DESC LIMIT ?')
      .all(projectKey, limit) as RunRow[];
    return rows.map(toRun);
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /** The most recent run for an issue — how the poller detects "already claimed". */
  latestRunForIssue(issueKey: string): Run | null {
    const row = this.db
      .prepare('SELECT * FROM runs WHERE issue_key = ? ORDER BY started_at DESC LIMIT 1')
      .get(issueKey) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  activeRuns(): Run[] {
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE status = 'running' ORDER BY started_at`)
      .all() as RunRow[];
    return rows.map(toRun);
  }

  listRuns(kind?: RunKind, limit = 50): Run[] {
    const sql = kind
      ? 'SELECT * FROM runs WHERE kind = ? ORDER BY started_at DESC LIMIT ?'
      : 'SELECT * FROM runs ORDER BY started_at DESC LIMIT ?';
    const rows = (kind
      ? this.db.prepare(sql).all(kind, limit)
      : this.db.prepare(sql).all(limit)) as RunRow[];
    return rows.map(toRun);
  }

  childRuns(parentRunId: string): Run[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE parent_run_id = ? ORDER BY ordinal, started_at')
      .all(parentRunId) as RunRow[];
    return rows.map(toRun);
  }

  setRunState(id: string, state: RunState): void {
    this.db.prepare('UPDATE runs SET state = ? WHERE id = ?').run(state, id);
  }

  bumpAttempt(id: string): number {
    this.db.prepare('UPDATE runs SET attempt = attempt + 1 WHERE id = ?').run(id);
    return this.getRun(id)?.attempt ?? 0;
  }

  addRunCost(id: string, delta: number): void {
    this.db.prepare('UPDATE runs SET est_cost_usd = est_cost_usd + ? WHERE id = ?').run(delta, id);
  }

  finishRun(id: string, status: RunStatus, state: RunState, error?: string | null): void {
    this.db
      .prepare('UPDATE runs SET status = ?, state = ?, ended_at = ?, error = ? WHERE id = ?')
      .run(status, state, Date.now(), error ?? null, id);
  }

  /** Walks up to the owning epic run. Story events file under their epic. */
  rootRunId(runId: string): string {
    let cursor = runId;
    for (let hops = 0; hops < 8; hops++) {
      const row = this.db
        .prepare('SELECT parent_run_id FROM runs WHERE id = ?')
        .get(cursor) as { parent_run_id: string | null } | undefined;
      if (!row?.parent_run_id) return cursor;
      cursor = row.parent_run_id;
    }
    return cursor;
  }

  // ── steps ──────────────────────────────────────────────────────────────────

  createStep(runId: string, agent: AgentRole, state: RunState, model: string | null): Step {
    const id = newId('step');
    this.db
      .prepare(
        `INSERT INTO steps (id, run_id, agent, state, model, status, started_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(id, runId, agent, state, model, Date.now());
    return this.getStep(id)!;
  }

  getStep(id: string): Step | null {
    const row = this.db.prepare('SELECT * FROM steps WHERE id = ?').get(id) as StepRow | undefined;
    return row ? toStep(row) : null;
  }

  stepsForRun(runId: string): Step[] {
    const rows = this.db
      .prepare('SELECT * FROM steps WHERE run_id = ? ORDER BY started_at')
      .all(runId) as StepRow[];
    return rows.map(toStep);
  }

  finishStep(id: string, input: FinishStepInput): Step {
    const step = this.getStep(id);
    if (!step) throw new Error(`No such step: ${id}`);
    const endedAt = Date.now();
    this.db
      .prepare(
        `UPDATE steps SET status = ?, exit_code = ?, session_id = COALESCE(?, session_id),
                          model = COALESCE(?, model),
                          input_tokens = ?, output_tokens = ?,
                          cache_read_tokens = ?, cache_creation_tokens = ?,
                          est_cost_usd = ?, verdict = ?, duration_ms = ?, ended_at = ?
         WHERE id = ?`,
      )
      .run(
        input.status, input.exitCode ?? null, input.sessionId ?? null, input.model ?? null,
        input.inputTokens ?? 0, input.outputTokens ?? 0,
        input.cacheReadTokens ?? 0, input.cacheCreationTokens ?? 0,
        input.estCostUsd ?? 0, input.verdict ?? null,
        endedAt - step.startedAt, endedAt, id,
      );
    if (input.estCostUsd) this.addRunCost(step.runId, input.estCostUsd);
    return this.getStep(id)!;
  }

  /** Steps started since a wall-clock instant — backs the daily quota. */
  countStepsSince(since: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM steps WHERE started_at >= ?')
      .get(since) as { n: number };
    return row.n;
  }

  // ── events ─────────────────────────────────────────────────────────────────

  insertEvent(
    runId: string,
    rootRunId: string,
    stepId: string | null,
    type: EventType,
    payload: Record<string, unknown>,
  ): AutoEvent {
    const ts = Date.now();
    const json = JSON.stringify(payload);
    const res = this.db
      .prepare(
        'INSERT INTO events (run_id, root_run_id, step_id, ts, type, payload) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(runId, rootRunId, stepId, ts, type, json);
    return { id: Number(res.lastInsertRowid), runId, rootRunId, stepId, ts, type, payload };
  }

  /**
   * Every distinct root the event log actually uses.
   *
   * Derived from the events themselves rather than from the runs table: a run
   * re-parented after its events were written is no longer a root, but its
   * events still point at it, and inferring roots from `runs` silently loses
   * them.
   */
  eventRootIds(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT root_run_id AS id FROM events')
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  eventsForRoot(rootRunId: string, afterId = 0, limit = 1000): AutoEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE root_run_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(rootRunId, afterId, limit) as Array<{
        id: number; run_id: string; root_run_id: string; step_id: string | null;
        ts: number; type: string; payload: string;
      }>;
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      rootRunId: r.root_run_id,
      stepId: r.step_id,
      ts: r.ts,
      type: r.type as EventType,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    }));
  }

  // ── artifacts & cursors ────────────────────────────────────────────────────

  addArtifact(runId: string, kind: ArtifactKind, path: string | null, ref: string | null): Artifact {
    const id = newId('art');
    const createdAt = Date.now();
    this.db
      .prepare('INSERT INTO artifacts (id, run_id, kind, path, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, runId, kind, path, ref, createdAt);
    return { id, runId, kind, path, ref, createdAt };
  }

  artifactsForRun(runId: string): Artifact[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at')
      .all(runId) as Array<{
        id: string; run_id: string; kind: string; path: string | null;
        ref: string | null; created_at: number;
      }>;
    return rows.map((r) => ({
      id: r.id, runId: r.run_id, kind: r.kind as ArtifactKind,
      path: r.path, ref: r.ref, createdAt: r.created_at,
    }));
  }

  getCursor(name: string): string | null {
    const row = this.db.prepare('SELECT value FROM cursors WHERE name = ?').get(name) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setCursor(name: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO cursors (name, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(name, value, Date.now());
  }
}

function toRun(r: RunRow): Run {
  return {
    id: r.id,
    kind: r.kind as RunKind,
    parentRunId: r.parent_run_id,
    issueKey: r.issue_key,
    projectKey: r.project_key,
    title: r.title,
    state: r.state as RunState,
    status: r.status as RunStatus,
    attempt: r.attempt,
    ordinal: r.ordinal,
    estCostUsd: r.est_cost_usd,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    error: r.error,
  };
}

function toStep(r: StepRow): Step {
  return {
    id: r.id,
    runId: r.run_id,
    agent: r.agent as AgentRole,
    state: r.state as RunState,
    model: r.model,
    sessionId: r.session_id,
    status: r.status as StepStatus,
    exitCode: r.exit_code,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    estCostUsd: r.est_cost_usd,
    durationMs: r.duration_ms,
    verdict: r.verdict,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}
