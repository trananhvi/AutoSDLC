# 7. State, events and metrics

The SQLite schema, the event bus, JSONL replay, and how every metric is derived.

The organising principle: **nothing is counted as it happens.** Every number the
system reports is derived from recorded runs, steps and events, so a metric can
never drift from what the log says.

---

## 7.1 Storage

`data/autosdlc.db`, via Node's built-in **`node:sqlite`** (`DatabaseSync`) — no
`better-sqlite3`, no native build step. This is why the project requires Node 22+
and recommends 24.

```ts
this.db.exec('PRAGMA journal_mode = WAL');   // reader (HTTP) never blocks writer (run)
this.db.exec('PRAGMA foreign_keys = ON');
```

WAL matters here: the dashboard polls `/api/runs` every 3 seconds while a run is
writing events. Without WAL those contend.

### Migrations

An array of SQL strings indexed by version, applied against `PRAGMA
user_version` ([store.ts:147-154](../../packages/core/src/store.ts#L147-L154)):

```ts
const row = this.db.prepare('PRAGMA user_version').get();
for (let v = row.user_version ?? 0; v < SCHEMA_VERSION; v++) this.db.exec(MIGRATIONS[v]!);
```

Currently at **v2**. v2 added `project_key` for multi-project routing and
backfilled it from existing issue keys with `substr`/`instr` — so upgrading did
not lose the history.

No migration framework. For a schema this size, an array and an integer is the
whole feature.

---

## 7.2 The tables

```mermaid
erDiagram
  runs {
    TEXT id PK
    TEXT kind "epic | story"
    TEXT parent_run_id FK
    TEXT issue_key
    TEXT project_key "derived"
    TEXT state "where in the machine"
    TEXT status "running|done|blocked|aborted|failed"
    INT attempt "rework count"
    INT ordinal "dispatch position"
    REAL est_cost_usd
  }
  steps {
    TEXT id PK
    TEXT run_id FK
    TEXT agent
    TEXT model
    TEXT session_id "enables --resume"
    TEXT status
    INT input_tokens
    INT output_tokens
    TEXT verdict
  }
  events {
    INT id PK "autoincrement — the SSE cursor"
    TEXT run_id
    TEXT root_run_id "the owning epic"
    TEXT step_id
    TEXT type
    TEXT payload "JSON"
  }
  artifacts {
    TEXT id PK
    TEXT run_id FK
    TEXT kind
    TEXT path
    TEXT ref "e.g. PR URL"
  }
  runs ||--o{ runs : parent
  runs ||--o{ steps : ""
  runs ||--o{ artifacts : ""
  runs ||--o{ events : ""
```

### `runs`

**`state` and `status` are orthogonal, deliberately.** `state` is where in the
machine the run sits (`BUILD`, `DISPATCH`); `status` is the lifecycle of the row
(`running`, `done`, `blocked`, `aborted`, `failed`). A run can be `blocked` in
state `NEEDS_HUMAN`, or `done` in state `EPIC_DONE`. Collapsing them into one
column would lose the answer to "where did it stop?"

**`project_key` is derived, never passed in**
([store.ts:166](../../packages/core/src/store.ts#L166)):

```ts
const projectKey = projectKeyOf(input.issueKey) ?? '';
```

So the project and the issue key cannot disagree. There is no code path that can
file a `BOOK-3` run under `LOGIN`.

**`parent_run_id` is self-referential** — stories point at their epic.
`rootRunId()` walks up with a hop limit of 8, so a corrupted cycle degrades to a
wrong answer rather than an infinite loop.

### `steps`

`session_id` is captured from the `system/init` stream message. **It is what
makes `--resume` possible**, and therefore what makes both the repair turn and
the rework loop work.

Tokens are stored in four buckets — input, output, cache-read, cache-creation —
because the cache split is most of what determines the estimate, and collapsing
them would make the numbers uninterpretable.

`finishStep` uses `COALESCE(?, session_id)` so a later update never nulls out a
session id that was already captured.

### `events`

`id` is `INTEGER PRIMARY KEY AUTOINCREMENT` — monotonic, and it doubles as the
**SSE cursor** for `Last-Event-ID`.

Two indexes because there are two access patterns: `(run_id, id)` for one run,
`(root_run_id, id)` for a whole epic's feed.

`payload` is a JSON string. Untyped on purpose — event payloads change shape as
the system grows, and a normalised schema would mean a migration per event type.

### `artifacts`

`path` for on-disk files (the preserved backlog), `ref` for URLs (the PR). The
backlog is copied to `data/backlogs/<runId>.json` **before the throwaway
decomposition worktree is removed** — it is the highest-value artifact of the
whole run and the one a human most wants to inspect afterwards.

### `cursors`

A key/value table for poll bookmarks. Present, unused by current code paths.

---

## 7.3 The event bus

[`EventBus.emit()`](../../packages/core/src/events.ts#L48) is **the single write
path for everything observable**. One call, three destinations:

```mermaid
flowchart LR
  E["bus.emit"] --> S[(SQLite<br/>queryable index)]
  E --> J["JSONL<br/>data/events/&lt;root&gt;.jsonl<br/><b>replay source of truth</b>"]
  E --> L["in-process subscribers<br/>the SSE feed"]
```

One method, so the three can never disagree about what happened.

**The JSONL append is synchronous.** `appendFileSync`, not a stream:

> Ordering in the file must match ordering in the DB, and a POC that loses the
> tail of a run on crash is not worth debugging.

**A broken subscriber cannot take down a run.** Each listener is called inside a
`try`/`catch` that swallows — an SSE client that disconnected mid-write must not
fail the agent step producing the events.

**`truncate()`** caps tool inputs at 1000 chars and outputs at 2000 before they
are stored. Without it, one `Read` of a large file turns the feed into a wall of
text and the database into a copy of the repository.

### The root-run bug

`emit()` resolves a run's root **once**, on its first event, and caches it. That
is a performance choice with a correctness consequence, and it caused a real
failure:

Stories used to be created first and parented to their epic *afterwards*. By
then their first events had already been written with `root_run_id = the story
itself`. So:

- "one JSONL replays the whole feature" was not true — each story had its own file
- opening the epic in the dashboard showed no story events
- **every epic-level quality metric silently read zero**

Fixed at the cause: `parentRunId` is now passed at creation
([story-machine.ts:64-72](../../packages/orchestrator/src/story-machine.ts#L64-L72)),
and defensively in `metrics` — see §7.5.

---

## 7.4 Event types

29 types in five groups
([types.ts:99-134](../../packages/core/src/types.ts#L99-L134)):

| Group | Types |
|---|---|
| **Run lifecycle** | `run.started`, `run.finished`, `run.aborted`, `run.failed` |
| **Epic** | `epic.decomposed`, `story.created`, `story.dispatched`, `story.skipped` |
| **Agent** | `agent.started`, `agent.text`, `agent.thinking`, `agent.finished`, **`agent.verdict`**, `subagent.text` |
| **Tools** | `tool.pre`, `tool.post`, **`tool.denied`** |
| **Health** | `api.retry`, `rate_limit.wait`, `output.invalid` |
| **Effects** | `jira.issue.created`, `jira.comment`, `jira.transition`, `git.commit`, `pr.opened`, `pr.merged` |

Two carry most of the analytical weight.

**`agent.verdict`** is an agent's *validated structured output*, distinct from
its process exit. A step can exit 0 having written a review that requests
changes — `agent.finished` says the process was fine, `agent.verdict` says the
code was not. Every quality metric reads this type and nothing else.

**`tool.denied`** is the governance record. It is how we learned the Dev agent
tries to merge its own work and tries to push — behaviour no amount of reading
the prompt would have revealed.

---

## 7.5 Metrics

[`computeMetrics(store)`](../../packages/core/src/metrics.ts#L92) — a pure
function over recorded state, recomputed per request. Nothing is incremented as
it happens, so nothing can drift.

### Rates always carry their denominator

```ts
const rate = (n, d) => (d === 0 ? null : n / d);
```

`null`, not `0`. *"0% success over no runs"* is a different claim from *"no
data"*, and the dashboard renders `null` as `—`. This is asserted directly in
[metrics.test.ts:23-32](../../packages/core/test/metrics.test.ts#L23-L32).

Running work is excluded from success rates: the denominator is *finished* runs,
not total runs. A story in `BUILD` is neither a success nor a failure yet.

### Roots come from events, not runs

```ts
const events = store.eventRootIds().flatMap((id) => store.eventsForRoot(id, 0, 100_000));
```

`eventRootIds()` is `SELECT DISTINCT root_run_id FROM events`
([store.ts:347](../../packages/core/src/store.ts#L347)) — derived from the
events themselves, not inferred from the runs table.

Two cases break the inference-from-`runs` approach:

- a story started from the CLI is its own root
- a story re-parented after its events were written is no longer a root, but its
  events still point at it

Both were silently uncounted before. That regression has its own test
([metrics.test.ts:95-111](../../packages/core/test/metrics.test.ts#L95-L111)).

### What is computed

| Group | Metrics |
|---|---|
| Epics | total, done, blocked, success rate, avg stories, avg api-equiv, avg duration |
| Stories | total, done, blocked, success rate, avg api-equiv, avg duration, reworked, **rework rate** |
| Agents | per role: steps, ok, failed, invalid output, avg duration, avg tokens, spend, **share of spend** |
| Quality | refinements, **amendment rate**, reviews approved/rejected, blocking findings, QA pass/fail, unverified findings |
| Governance | **denials by rule**, rate-limit waits, invalid-output repairs, **human interventions** |
| Spend | total api-equivalent, steps in the last 24h, and a note saying it is not a bill |

Roles that never ran are omitted rather than shown as zero rows.

### The measured numbers

From the M3–M5 runs:

| Metric | Value | What it means |
|---|---|---|
| Story success rate | 71% (5/7) | |
| Api-equiv per story | $1.45 | Not billed — runs on the plan |
| **Rework rate** | **0%** | The reviewer never blocked. Either the Dev agent is good or the reviewer is permissive — seven stories is not enough to say which. |
| **BA amendment rate** | **75%** | The epic text and the code disagreed 3 times in 4. The strongest argument in the system for keeping a refine step. |
| Policy denials | 3 | |
| Human interventions | 2 | The honest cost of autonomy |

`spend.note` is carried in the payload itself, so the number cannot be quoted
without its caveat:

> *"Token estimates at API rates. NOT billed — agents run on a Claude subscription."*

---

## 7.6 Replay

```bash
npm run cli -- replay <runId>
```

Reconstructs a run **from its JSONL alone** — no database
([events.ts:81-89](../../packages/core/src/events.ts#L81-L89)). Useful when a
run failed overnight and you want to know where.

This is why the JSONL append is synchronous and why it is described as the
source of truth: SQLite is the queryable index, the file is the record. If the
database were deleted, every run would still be reconstructable.

The CLI's renderer is shared between live runs and replay
([scripts/cli.ts](../../scripts/cli.ts)), so a replayed run looks exactly like
watching it happen.

One bug worth recording: the epic-level `run.finished` was once rendered with
the *story* shape, printing `tests=FAILING` on a successful epic. The two share
an event type and differ by payload — `p.stories !== undefined` now
discriminates ([format.ts:71-74](../../packages/web/src/format.ts#L71-L74)).

---

## 7.7 Run identifiers

```ts
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}
```

`story_m9x2p1_a1b2c3d4`. Run ids appear in log lines, directory names, Jira
comments and dashboard URLs, so a raw UUID is a poor trade — the base-36
timestamp makes them roughly sortable and recognisable at a glance.

`slugKey()` exists in the same file and is currently unused.

---

## See also

- [dashboard.md](./dashboard.md#55-the-live-feed) — how events reach the browser
- [agent-loop.md](./agent-loop.md) — what produces them
