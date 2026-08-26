# AutoSDLC — overall design

A Velox-style agentic SDLC orchestrator. A Jira epic goes in; decomposed
stories, reviewed pull requests, and merged code come out, unattended.

This document is the map. Each numbered area has its own detailed document,
listed at the end.

Written against the code as of `1f3655c`. Where the code and this document
disagree, the code is right — file and line references are given throughout so
you can check.

---

## 1. What it actually does

```mermaid
flowchart LR
  J[Jira epic<br/>labelled + dragged] --> P[Poller<br/>every 30s]
  P --> EM[Epic machine]
  EM -->|BA decompose, Opus| B[backlog.json]
  B --> C[Child stories<br/>created in Jira]
  C --> SM[Story machine<br/>one at a time]
  SM --> PR[Pull request<br/>reviewed, tested, squash-merged]
  PR --> M[main]
  M -.->|next story branches from here| SM
```

Four agent roles, each a separate `claude -p` subprocess with its own tool
scope, model, and system prompt:

| Role | Model | Writes code? | Produces |
|---|---|---|---|
| `ba-decompose` | opus | no | `backlog.json` — the story list, dependencies, open questions |
| `ba-refine` | sonnet | no | `story.json` — acceptance criteria checked against the code |
| `dev` | sonnet | **yes** | commits on a story branch |
| `reviewer` | opus | **no** (no Edit tool) | `review.json` — findings by severity |
| `qa` | sonnet | yes (tests) | `test-report.json` — pass/fail with evidence |

Agents run on a **Claude subscription** via the `claude` CLI. No Anthropic API
key is used anywhere, and four independent mechanisms enforce that — see
[§7](#7-trust-boundaries) and [policy-and-safety.md](./design/policy-and-safety.md).

---

## 2. The shape of one run

A concrete trace, in the order it happens. Timings are from the measured M3–M5
runs: roughly **8–9 minutes and ~$1.50 api-equivalent per story** (an estimate
at API rates — nothing is billed).

```
1.  Poller finds ASD-6: labelled `autosdlc` AND in `Ready for AI`   [30s tick]
2.  Daemon claims it — transitions to `Decomposing`.
       The status change IS the lock. It no longer matches the query.
3.  Detached worktree created from origin/main.
4.  ba-decompose (opus) reads the repo, writes .autosdlc/backlog.json
5.  Backlog validated by Zod: ordinals unique, no self-deps, no cycles.
       Failure → one repair turn, resumed in the same session.
6.  Backlog copied to data/backlogs/<runId>.json before the worktree dies.
7.  Child stories bulk-created in Jira, each with `parent` = the epic.
8.  Epic → `In Progress`. Stories dispatched in topological order.

    For each story, sequentially:
      a. Story worktree + branch auto/ASD-11 from origin/main
      b. `npm install`, CLAUDE.md context pack written
      c. REFINE   ba-refine  → story.json      → Jira comment
      d. BUILD    dev        → commits
      e. push + open PR                          ← PR opens HERE, not at the end
      f. REVIEW   reviewer   → review.json     → PR comment
           blocking findings? → dev --resume with the findings → back to (e)
      g. TEST     qa         → test-report.json → PR comment
      h. VERIFY   orchestrator runs the test suite ITSELF
      i. MERGE    squash-merge → main
      j. Story → Done

9.  Epic → Done if every story completed, else Blocked.
```

Three things in that trace are load-bearing and easy to miss:

**The PR opens after BUILD, not at the end** ([story-machine.ts:295](../packages/orchestrator/src/story-machine.ts#L295)).
Review findings and test reports land as comments on a pull request a human can
already read. A run that later blocks still leaves reviewable evidence.

**The orchestrator runs the tests itself at VERIFY**
([story-machine.ts:383](../packages/orchestrator/src/story-machine.ts#L383)).
QA's own report is an agent's claim. The merge gate is a command the
orchestrator ran, not a JSON field an agent wrote.

**Stories are sequential and merged between each**
([story-machine.ts:411](../packages/orchestrator/src/story-machine.ts#L411)).
Story N branches from `main`, so without merging it cannot see stories 1..N-1.
A live run proved this the hard way: with auto-merge off, the Dev agent on story
2 found its dependency sitting unmerged on another branch and *cherry-picked
it*.

---

## 3. Package map

```mermaid
flowchart TD
  core[core<br/>types · config · store · events · governor · metrics]
  runner[runner<br/>spawn claude -p · stream · hooks · policy]
  connectors[connectors<br/>Jira · GitHub · git worktrees]
  agents[agents<br/>roles · prompts · schemas · context pack]
  orch[orchestrator<br/>daemon · epic machine · story machine · HTTP]
  web[web<br/>React dashboard]

  runner --> core
  connectors --> core
  agents --> core
  agents --> runner
  agents --> connectors
  orch --> core
  orch --> runner
  orch --> connectors
  orch --> agents
  web -.HTTP.-> orch
```

Six workspaces, ~10k lines including tests. The dependency graph is a DAG with
`core` at the bottom and `orchestrator` at the top; nothing imports upward.

| Package | Owns | Key files |
|---|---|---|
| `core` | Vocabulary and state. Nothing here knows about Jira, GitHub, or Claude. | [types.ts](../packages/core/src/types.ts), [store.ts](../packages/core/src/store.ts), [events.ts](../packages/core/src/events.ts) |
| `runner` | Everything about running `claude -p` as a subprocess. Usable standalone. | [spawn.ts](../packages/runner/src/spawn.ts), [step.ts](../packages/runner/src/step.ts), [policy.ts](../packages/runner/src/policy.ts) |
| `connectors` | The outside world: Jira REST, GitHub REST, git. | [jira/client.ts](../packages/connectors/src/jira/client.ts), [git/github.ts](../packages/connectors/src/git/github.ts), [git/workspace.ts](../packages/connectors/src/git/workspace.ts) |
| `agents` | Who the agents are and what they hand each other. | [roles.ts](../packages/agents/src/roles.ts), [schemas.ts](../packages/agents/src/schemas.ts), `prompts/*.md` |
| `orchestrator` | The two state machines, the daemon, the HTTP surface. | [epic-machine.ts](../packages/orchestrator/src/epic-machine.ts), [story-machine.ts](../packages/orchestrator/src/story-machine.ts) |
| `web` | React 19 + Vite dashboard, built to static files the orchestrator serves. | [App.tsx](../packages/web/src/App.tsx) |

**Why `runner` is separate from `orchestrator`.** The runner has no idea what a
story is. It knows how to spawn a Claude process, parse its NDJSON, serve a
policy endpoint, and classify the exit. That boundary is what makes
`npm run cli -- runner:demo` possible — one live agent run with no Jira, no git,
no state machine.

**Why `agents` depends on `runner`.** `RoleConfig` embeds `PermissionMode`,
which is a runner concept. The alternative — duplicating the type — is worse.

---

## 4. The two state machines

Deliberately separate types. An epic run and a story run share a database table
but never share a state value, so confusing them is a compile error rather than
a runtime surprise ([types.ts:11-32](../packages/core/src/types.ts#L11-L32)).

```mermaid
stateDiagram-v2
  direction LR
  state "Epic machine" as E {
    INTAKE --> DECOMPOSE
    DECOMPOSE --> BACKLOG_READY
    BACKLOG_READY --> DISPATCH
    DISPATCH --> EPIC_DONE
    DECOMPOSE --> NEEDS_HUMAN
    DISPATCH --> NEEDS_HUMAN
  }
```

```mermaid
stateDiagram-v2
  direction LR
  state "Story machine" as S {
    REFINE --> BUILD
    BUILD --> REVIEW
    REVIEW --> BUILD: blocking findings<br/>(dev --resume)
    REVIEW --> TEST: approved
    TEST --> VERIFY
    VERIFY --> DONE: green + merged
    VERIFY --> NEEDS_HUMAN: tests fail
    REFINE --> NEEDS_HUMAN
    BUILD --> NEEDS_HUMAN
  }
```

`NEEDS_HUMAN` is reachable from every state, and reaching it is not a crash: the
epic or story is transitioned to `Blocked` in Jira and an ADF comment explains
why, with a link to the PR if one exists
([story-machine.ts:129-146](../packages/orchestrator/src/story-machine.ts#L129-L146)).

Detail: [agent-loop.md](./design/agent-loop.md).

---

## 5. Runtime topology

At peak, one epic in flight, there are exactly these processes:

```mermaid
flowchart TB
  subgraph daemon["node (npm run dev) — one process"]
    poll[Poller<br/>setInterval 30s]
    mach[Epic + story machines]
    http[HTTP :4319<br/>API · SSE · static]
    hooksrv[Hook server<br/>ephemeral, 127.0.0.1:0]
    db[(SQLite<br/>data/autosdlc.db)]
  end

  claude["claude -p<br/>ONE at a time"]
  hookjs["node scripts/hook.js<br/>one per tool call"]

  mach -->|spawn| claude
  claude -->|stdout NDJSON| mach
  claude -->|PreToolUse| hookjs
  hookjs -->|POST /hook| hooksrv
  hooksrv -->|allow / deny| hookjs
  poll -->|HTTPS| Jira
  mach -->|HTTPS| GitHub
  mach --> db
  http --> db
  browser[Browser] -->|GET / · SSE| http
```

Three facts about this that matter:

**Exactly one `claude -p` at a time, process-wide.** The `Governor` serialises
every step through a promise chain
([governor.ts:42-54](../packages/core/src/governor.ts#L42-L54)). Not just per
epic — globally. A stray `npm run cli -- story ASD-11` cannot run concurrently
with the daemon and quietly double the burn rate. The rate limit is per-account,
so parallelism buys nothing anyway.

**The hook server is per-step and ephemeral**, bound to `127.0.0.1:0` for the
life of one agent step
([hook-server.ts:107](../packages/runner/src/hook-server.ts#L107)). In-process
rather than a shared orchestrator route, so one step's policy context can never
be confused with another's.

**`scripts/hook.js` is spawned once per tool call.** It is dependency-free plain
JS with no TypeScript loader, because its startup cost is paid on every single
tool use. It is a pipe: all policy lives in the orchestrator.

---

## 6. Data model

```mermaid
erDiagram
  runs ||--o{ runs : "parent_run_id (epic → story)"
  runs ||--o{ steps : ""
  runs ||--o{ artifacts : ""
  runs ||--o{ events : "run_id"
  runs ||--o{ events : "root_run_id"
```

`runs` — one row per epic or story attempt. Carries `state` (where in the
machine), `status` (running/done/blocked/aborted/failed — orthogonal),
`attempt` (rework count), `ordinal` (dispatch position), and `project_key`
derived from the issue key so it can never disagree with it
([store.ts:166](../packages/core/src/store.ts#L166)).

`steps` — one row per agent invocation. Holds the `session_id` captured from
`system/init`, which is what makes `--resume` possible, plus tokens, duration,
and an estimated cost.

`events` — the append-only narrative. Every event carries both `run_id` and
`root_run_id`, so one JSONL file replays a whole feature.

`artifacts` — pointers to the backlog JSON on disk and to PR URLs.

Migrations are versioned with `PRAGMA user_version`, currently at 2
([store.ts:19-98](../packages/core/src/store.ts#L19-L98)).

Detail: [state-and-events.md](./design/state-and-events.md).

---

## 7. Trust boundaries

Four layers, in decreasing order of how much they actually hold:

**1. Tool scoping** (`--allowedTools` / `--disallowedTools`). The strongest and
cheapest lever. The Reviewer has no `Edit` at all, so it cannot "fix" its way
past its own finding. No role has `WebFetch` or `WebSearch` — an agent that
reaches the internet mid-build makes the run unreproducible
([roles.ts:27](../packages/agents/src/roles.ts#L27)).

**2. The disposable worktree.** Each run gets its own git worktree under
`workspaces/<PROJECT>/<runId>`. The agent cannot see the main checkout, and a
run that goes wrong is discarded by deleting a directory.

**3. Server-side branch protection.** `main` is protected on GitHub. Even if
every other layer failed, an agent cannot push to it — and agents have no
network tools and no token, so they cannot reach GitHub at all.

**4. The PreToolUse policy denylist.** Pattern-matching on Bash commands.
Stated plainly: **this is a tripwire, not a sandbox.** It tells you what an
agent tried. It cannot be complete — shell is too expressive. Its real value is
the `tool.denied` event stream, which is how we learned the Dev agent tries to
merge its own work and tries to push.

### Why no API key can be billed

| Guard | Where |
|---|---|
| `ANTHROPIC_API_KEY` is never read by config | [config.ts:71-73](../packages/core/src/config.ts#L71-L73) |
| Six env vars stripped from every child process | [spawn.ts:61-74](../packages/runner/src/spawn.ts#L61-L74) |
| `--bare` refused before a process is created | [spawn.ts:81-88](../packages/runner/src/spawn.ts#L81-L88) |
| A nested `claude --bare` in Bash is denied by policy | [policy.ts:161-172](../packages/runner/src/policy.ts#L161-L172) |
| The dashboard header shows `API key: none` | [Header.tsx:24-30](../packages/web/src/components/Header.tsx#L24-L30) |

Detail: [policy-and-safety.md](./design/policy-and-safety.md).

---

## 8. Where every configuration lives

Four files, each answering a different question. This separation is deliberate —
see [configuration.md](./design/configuration.md) for the full reference.

| File | Question it answers | Tracked? |
|---|---|---|
| `.env` | *Who am I?* Credentials, trigger, governance limits. | **No** — gitignored |
| `autosdlc.projects.json` | *Where does work go?* Jira project → repo routing. | **No** — machine-specific paths |
| `<target repo>/autosdlc.target.json` | *How is this repo built?* Test command, protected paths. | Yes, **in the target repo** |
| `packages/agents/prompts/*.md` | *Who are the agents?* Per-role system prompts. | Yes |

The third one is the interesting boundary. How to build and test a repository is
that repository's own business — customer 1's login page can be .NET and
customer 2's bookstore Node, and the orchestrator never learns the difference.
It reads `testCommand` ([target.ts:5-13](../packages/core/src/target.ts#L5-L13)).

---

## 9. The decisions worth understanding

**`claude -p` subprocess, not the Agent SDK or the API.** Runs on the Max
subscription. This was a bigger change than a substitution: it created the whole
`runner` package, made hooks the policy layer, made `--resume` the rework
mechanism, and turned governance from *cost* governance into *rate-limit*
governance. There is no dollar cap anywhere in this system — there is a step
quota, a global serialiser, and rate-limit backpressure.

**Polling, not webhooks.** No public tunnel, works offline, replayable,
trivially testable. A 30-second tick is far below the latency anyone perceives
for "I dragged a card." Detail:
[trigger-and-polling.md](./design/trigger-and-polling.md).

**Structured JSON handoffs, never prose.** The orchestrator must never parse an
agent's final message to decide what happens next. Agents write validated JSON
artifacts; Zod rejects them; a rejection becomes one repair turn resumed in the
same session ([schemas.ts:3-10](../packages/agents/src/schemas.ts#L3-L10)). That
is the difference between a demo that works once and a loop that runs
unattended.

**Both trigger conditions ANDed.** Label *and* status. Either alone is easy to
hit by accident — a card dragged in while still being drafted, a label left over
from last week. Two deliberate acts before plan allocation is spent.

**Events written to three places in one call.** SQLite (queryable), JSONL
(replay source of truth), and in-process subscribers (SSE). One method, so the
three can never disagree about what happened
([events.ts:28-70](../packages/core/src/events.ts#L28-L70)).

---

## 10. What is not built

Stated plainly, because it changes what you can trust:

- **The rework loop has never fired.** Across every story run so far the
  reviewer approved on the first pass. The most complex logic in the story
  machine — [story-machine.ts:302-354](../packages/orchestrator/src/story-machine.ts#L302-L354) —
  is therefore untested against reality.
- **No integration tests for the machines.** 196 unit tests cover the pieces;
  `FakeTicketSource` exists precisely so the machines could be tested end to end
  without a network, and that test was never written.
- **`precedingStories` is built but never passed.** The context pack can tell a
  Dev agent what earlier stories in the epic delivered
  ([context-pack.ts:79-88](../packages/agents/src/context-pack.ts#L79-L88)), and
  the story machine never supplies it. Agents rediscover merged work by reading
  the code.
- **`typecheckCommand` is advisory.** It is declared in the target contract and
  shown to agents in the context pack, but the orchestrator never runs it as a
  gate. Only `testCommand` is enforced.
- **Parallel story execution.** Deliberately not built — see §2.
- **Atlassian MCP.** The Jira client is hand-rolled REST.

---

## Detailed documents

| # | Document | Covers |
|---|---|---|
| 1 | [agent-loop.md](./design/agent-loop.md) | How one agent step runs end to end: process spawn, NDJSON stream, hooks, artifacts, repair turns, rework, abort, timeout |
| 2 | [jira-integration.md](./design/jira-integration.md) | REST v3 client, ADF, transitions, epic→story parenting, every call the system makes |
| 3 | [github-integration.md](./design/github-integration.md) | Token, REST client, worktrees, branch/push/PR/merge lifecycle |
| 4 | [trigger-and-polling.md](./design/trigger-and-polling.md) | How the daemon learns an epic is ready; JQL construction, claiming, status resolution |
| 5 | [dashboard.md](./design/dashboard.md) | React app, entry point, build, HTTP API, SSE stream and replay |
| 6 | [configuration.md](./design/configuration.md) | Every setting, its file, its default, and what breaks without it |
| 7 | [state-and-events.md](./design/state-and-events.md) | SQLite schema, the event bus, JSONL replay, metrics derivation |
| 8 | [policy-and-safety.md](./design/policy-and-safety.md) | Hook bridge, PreToolUse policy, tool scoping, the subscription guarantee |
