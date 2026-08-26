# AutoSDLC — a Velox-style agentic SDLC orchestrator

## Context

KMS Technology's **Velox** is an agentic AI orchestration platform for the SDLC: specialized agents plus deep project context wired into human-in-the-loop workflows, integrated with Jira, with governance that shifts from *human-in-the-loop* toward *human-on-the-loop* "as trust is earned." The public demo shows agents picking up work, developing and testing it, and writing results back to Jira.

We're building a working equivalent in order to **observe how the agents actually do it** — where they succeed, where they hallucinate, where handoffs break, and what governance is genuinely required. This is an internal demo/POC, not a product.

**Decisions made:**

| Decision | Choice |
|---|---|
| Goal | Internal demo/POC — real Jira, web UI, live agent feed |
| Ticket source | Real Jira Cloud (free tier) |
| **Agent runtime** | **`claude -p` subprocess — subscription auth, no API spend** |
| Agent roles | BA, Developer, QA, Reviewer |
| Platform language | TypeScript end-to-end |
| Target codebase | **Multi-project: a registry maps each Jira project to its own repo** |
| Autonomy | Fully autonomous, human-on-the-loop (watch + abort) |
| Intake unit | Epic — BA decomposes it into stories |
| Story execution | Sequential, one PR per story |
| Trigger | Drag epic to `Ready for AI` column AND label `autosdlc` |
| Runtime | Persistent local daemon (`npm run dev`) |

**On autonomy:** full autonomy is the default, but gates are built as *configurable policy* rather than removed — so you can flip one on the moment you observe an agent doing something you don't like. Two hard stops are non-negotiable: agents never push to `main`, and a PR never auto-merges with failing tests.

---

## Runtime: `claude -p` on your subscription

The orchestrator spawns the Claude Code CLI as a subprocess per agent step and consumes its `stream-json` output. **No Anthropic API key is used anywhere.** The constraint becomes your plan's rate limits rather than a dollar bill.

### Guaranteeing zero API spend (do this first, in M0)

```bash
claude logout
claude login          # authenticate with Max credentials ONLY
                      # do NOT add Claude Console credentials during login
```

Per Anthropic's help centre, logging in with only Pro/Max credentials means Claude Code draws solely from your plan allocation and never prompts to fall back to API credits. Then, in the orchestrator's spawn environment, explicitly clear the key so an inherited variable can't silently start billing:

```ts
const env = { ...process.env, ANTHROPIC_API_KEY: undefined };
```

### ⚠ Never pass `--bare`

`--bare` speeds up startup by skipping hooks, MCP, plugins, and `CLAUDE.md` discovery — **and it does not read your subscription login.** In bare mode Claude Code never touches OAuth credentials or the keychain and requires `ANTHROPIC_API_KEY`. It is exactly the wrong flag for this project. Add an assertion in the spawn wrapper that rejects `--bare`, and treat the `authentication_failed` retry event as a hard error rather than something to retry through.

### The spawn shape

```ts
spawn('claude', [
  '-p', prompt,
  '--output-format', 'stream-json',
  '--verbose',                                  // required for stream-json
  '--include-partial-messages',                 // token-level streaming for the UI
  '--model', step.model,                        // 'sonnet' | 'opus'
  '--permission-mode', step.permissionMode,     // 'acceptEdits' | 'dontAsk'
  '--allowedTools', step.allowedTools.join(','),
  '--disallowedTools', step.disallowedTools.join(','),
  '--append-system-prompt-file', rolePromptPath,
  '--settings', settingsPath,                   // hooks live here — see below
  '--forward-subagent-text',                    // see subagent messages in the feed
  ...(step.resumeSessionId ? ['--resume', step.resumeSessionId] : []),
], { cwd: worktreePath, env })
```

**Keep `--settings` and `--mcp-config` files *outside* the worktree.** Both flags accept a path or inline JSON, so hook and MCP config live in `runtime/<runId>/` rather than as a `.claude/settings.json` inside the repo the Dev agent is editing. Otherwise the agent sees them, may edit them, and will likely commit them into the PR diff.

**`-p` starts in Manual permission mode on every plan** — passing `--permission-mode` is mandatory, not optional. Without it every tool call blocks forever.

### Consequences vs. the SDK-library approach

| Concern | How it works with `claude -p` |
|---|---|
| Streaming | Parse NDJSON from stdout: `system/init`, `assistant`, `user`, `stream_event`, `system/api_retry`, `result` |
| Hooks | Shell-command hooks in the `--settings` JSON, pointing at `scripts/hook.js` |
| Custom tools | External stdio MCP server via `--mcp-config`, or file-based artifacts (preferred — see *Structured handoffs*) |
| Subagents | `.claude/agents/*.md`, or `--agents <json>`; `--forward-subagent-text` surfaces their text in the stream |
| Cost tracking | `result` message carries `total_cost_usd` + per-model breakdown (a client-side *estimate*, useful for relative comparison, not a bill) |
| Session continuity | `session_id` from `system/init`; `--resume <id>` for the rework loop |
| Abort | **SIGINT**, not SIGTERM. SIGTERM leaves the turn unfinished and exits 143; SIGINT ends the turn cleanly so the session can be resumed |
| Rate limits | `system/api_retry` events with `error: "rate_limit"` — the orchestrator's primary backpressure signal |

**Hooks become a central policy service.** `scripts/hook.js` is ~30 lines: read the hook payload from stdin, POST it to `http://127.0.0.1:<port>/api/hook`, echo the orchestrator's JSON response to stdout. Policy is evaluated in the orchestrator — one place, unit-testable, hot-editable — and `PreToolUse` returns `{ permissionDecision: "deny", ... }` to block. The same POST is the event-bus feed, so instrumentation and enforcement stay a single code path.

---

## What we're building

```
Jira Cloud ──poll(JQL)──▶ Ingest ──▶ Run Queue (SQLite)
                                          │
                              ┌───── Orchestrator ─────┐
                              │  epic machine +         │
                              │  story machine +        │
                              │  rate-limit governor    │
                              └───────────┬─────────────┘
             ┌──────────┬─────────────────┼──────────┬──────────────┐
          BA Agent   Dev Agent      Reviewer Agent  QA Agent
             └────── each a `claude -p` subprocess, stream-json ─────┘
                        │                              ▲
                  stdout NDJSON               scripts/hook.js
                        │                    (PreToolUse policy)
                        └────────────┬────────────────┘
                        Event Bus (append-only JSONL + SQLite)
                                     │
                ┌────────────────────┴───────────────────┐
         Effects layer                            Web dashboard
   (Jira create/comment/transition,        (live feed, backlog view, diffs,
    git branch/commit/PR)                    usage, abort, replay)
```

Four ideas carry the design:

1. **The Jira issue status *is* the workflow state.** No hidden state machine that can drift from Jira. Crash recovery = re-read Jira.
2. **Two levels: epic and story.** An epic run owns decomposition and sequencing; each story run owns build → review → test. They share one event stream.
3. **Every agent turn, tool call, and usage figure is an event row.** The value here is watching and replaying, not just the PR at the end.
4. **The hook bridge is the control plane** — simultaneously the instrumentation point and the policy enforcement point.

---

## Routing work to the right repository

One orchestrator serves many customers. Customer 1's login page and customer 2's bookstore are different Jira projects and different repos, and a story must never land in the wrong one.

**The issue key is the routing information.** `LOGIN-14` belongs to customer 1, `BOOK-3` to customer 2. Nothing else needs to be configured per run — the orchestrator reads the prefix. `runs.project_key` is *derived* from the issue key in `Store.createRun`, never passed in, so the two cannot disagree.

Two files, two owners:

| File | Lives in | Answers |
|---|---|---|
| `autosdlc.projects.json` | the orchestrator | **which** repo does `BOOK-3` go to |
| `autosdlc.target.json` | each target repo | **how** do I install, test, and branch here |

```jsonc
// autosdlc.projects.json — gitignored; commit the .example
{ "projects": [
  { "jiraProject": "AUTO",  "path": "./demo-app",             "owner": "trananhvi", "repo": "expense-api" },
  { "jiraProject": "LOGIN", "path": "../customer1-login",     "owner": "trananhvi", "repo": "customer1-login" },
  { "jiraProject": "BOOK",  "path": "../customer2-bookstore", "owner": "trananhvi", "repo": "customer2-bookstore" }
]}
```

The split matters because customer 1's login page might be .NET while the bookstore is Node. The orchestrator never learns the difference — it reads `testCommand` from the target repo and runs it. Adding a customer means one registry entry plus one file in their repo; it never means editing orchestrator code or `.env`.

A missing `autosdlc.target.json` is not an error — Node defaults apply — but `explicit: false` is surfaced, because a repo that never declared its test command is one `npm test` away from silently reporting green on a suite that never ran.

**One poll covers every project**: `jqlProjectClause()` builds `project IN (AUTO, LOGIN)` from the enabled entries. Worktrees are namespaced `workspaces/<projectKey>/<runId>/`.

**Multi-project does not mean parallel.** Rate limits are per-account, so the governor still runs exactly one `claude -p` at a time, globally. Two customers' epics queue behind each other. That is a real consequence of running on a subscription rather than a design choice, and it is the honest answer to "can this serve three clients at once?" — yes, but sequentially.

---

## How a run is triggered

`npm run dev` starts the poller, the HTTP/SSE API, and the dashboard in a single local process, and keeps running until you stop it.

**The gesture, start to finish:**

1. In Jira, create an **Epic** in project `AUTO`. Write the feature request in the description — prose is fine, that's what the BA is for.
2. Add the label **`autosdlc`**.
3. Drag the card to the **`Ready for AI`** column.
4. Within ≤30s the poller matches it. The dashboard shows the epic appearing, and the BA agent starts reading the repo.

**Both conditions are required** (`AND`, configurable to `OR`). This is deliberate: a card dragged into the column while you're still drafting won't fire, and a labelled card parked in `To Do` won't either. Two distinct acts are needed to start consuming your plan allocation, and the second is a physical drag you can't do by accident.

```
JQL: project = AUTO AND issuetype = Epic
     AND labels = autosdlc AND status = "Ready for AI"
```

**Claiming (the concurrency lock).** The first thing the orchestrator does on a match is transition the epic to `Decomposing`. That status change *is* the lock — the epic no longer matches the poll JQL, so a slow decomposition can't be double-started by the next tick. No lock table, and the lock is visible to humans in Jira. If the daemon dies mid-run, the epic is left in `Decomposing`; on boot the orchestrator re-reads agent-owned statuses and resumes.

**Stopping and re-running.** Abort from the dashboard → SIGINT to the subprocess, epic transitions to `Blocked`, dispatch stops. To re-run, drag it back to `Ready for AI`; `scripts/reset-demo.ts` does that plus git and child-story cleanup in one command.

**Other entry points**, same code path:

| Entry point | Use |
|---|---|
| `npm run cli -- epic AUTO-1` | Development and debugging — bypasses the poller |
| `npm run cli -- story AUTO-2` | Re-run one story without re-running the epic |
| `POST /api/epics/:key/run` | What a future dashboard "Run" button calls |

---

## Repository layout

```
c:\Claude\AutoSDLC\
  PLAN.md
  package.json                 # npm workspaces root
  autosdlc.projects.json       # which Jira project -> which repo (gitignored)
  packages/
    core/          src/{types,events,store,config,governor,logger}.ts
    connectors/    src/jira/{client,adf,poller,transitions,issues}.ts
                   src/git/{workspace,github}.ts
    runner/        src/{spawn,stream-parser,session,policy}.ts   # the claude -p wrapper
    agents/        src/{ba-decompose,ba-refine,dev,reviewer,qa}.ts
                   src/{schemas,context-pack}.ts
                   prompts/*.md                                   # --append-system-prompt-file
    orchestrator/  src/{epic-machine,story-machine,runner,server,sse}.ts
    web/           React + Vite dashboard
  scripts/{hook.js,seed-jira.ts,reset-demo.ts,replay.ts}
  demo-app/                    # separate git repo, the agents' target
  workspaces/                  # per-run git worktrees (gitignored)
  runtime/                     # per-run --settings / --mcp-config JSON (gitignored)
  data/                        # autosdlc.db + events/*.jsonl (gitignored)
```

`packages/runner` is new and is the heart of the change: everything that knows about spawning, flags, NDJSON parsing, and session IDs lives there, so the agents package stays declarative.

---

## Data model (`packages/core`, SQLite via built-in `node:sqlite`)

```ts
Run     { id, kind: 'epic'|'story', parentRunId?, issueKey, projectKey, title,
          state, attempt, ordinal?, estCostUsd, startedAt, endedAt, status }
Step    { id, runId, agent, state, model, sessionId, exitCode,
          inputTokens, outputTokens, estCostUsd, durationMs, verdict }
Event   { id, runId, stepId, ts, type, payload }
Artifact{ id, runId, kind, path, ref }   // 'backlog'|'story'|'diff'|'test-report'|'pr'
```

`sessionId` is captured from `system/init` and is what makes `--resume` possible in the rework loop. Story events append to the **parent epic's** JSONL so one replay reconstructs the whole feature.

`Event.type`: `run.started`, `epic.decomposed`, `story.created`, `story.dispatched`, `agent.started`, `agent.text`, `agent.thinking`, `tool.pre`, `tool.post`, `tool.denied`, `subagent.text`, `api.retry`, `rate_limit.wait`, `jira.issue.created`, `jira.comment`, `jira.transition`, `git.commit`, `pr.opened`, `pr.merged`, `run.aborted`, `run.finished`.

---

## The two state machines

### Epic machine (`orchestrator/src/epic-machine.ts`)

```
INTAKE ──▶ DECOMPOSE ──▶ BACKLOG_READY ──▶ DISPATCH ──▶ EPIC_DONE
             (BA)             │              │  ▲
                              │              └──┘  next story, dependency order
                              │
                        NEEDS_HUMAN  (decomposition rejected / limits / all stories blocked)
```

`DECOMPOSE` is where the BA agent reads the epic and the repo, then proposes a backlog and creates the child issues in Jira. `BACKLOG_READY` holds for a configurable `reviewWindowMs` (default 0 in autonomous mode) during which the dashboard shows the proposed backlog and you can abort or edit before any code is written. That window is the cheapest intervention point in the system — an epic decomposed wrong wastes every downstream turn.

`DISPATCH` runs stories **one at a time**, in topological order of the BA's declared dependencies. Each story branches from the *current* `main`, so story N sees stories 1..N-1 merged. A blocked story doesn't stop the epic: it is marked `NEEDS_HUMAN`, dependents are skipped, independents continue.

### Story machine (`orchestrator/src/story-machine.ts`)

```
REFINE ──▶ BUILD ──▶ REVIEW ──▶ TEST ──▶ VERIFY ──▶ DONE
 (BA)      (Dev)    (Reviewer)  (QA)
              ▲          │         │
              └──────────┴─────────┘   rework loop, max 2 attempts
                                            │
                                      NEEDS_HUMAN
```

**The rework loop uses `--resume`.** When the Reviewer returns blocking findings, the Dev step re-runs as `claude -p "<findings>" --resume <devSessionId>` rather than starting cold. The agent keeps its context of why it wrote the code that way, which is both cheaper in tokens and noticeably better in outcome. This is a capability the subprocess approach gives you almost for free, and it's worth instrumenting: compare resumed rework against cold rework as one of the POC's measurements.

`REFINE` is deliberately kept per story even though decomposition already wrote acceptance criteria. Because execution is sequential, the codebase has moved since the backlog was written — the BA re-reads the story against current `main` and confirms or amends the AC. How often that amendment is genuinely needed is one of the more interesting things this POC can measure.

### Jira mapping

Create these statuses in a **team-managed** Jira project (editable on the free tier):

| Level | Machine state | Jira status | Agent |
|---|---|---|---|
| Epic | (drafting) | `To Do` | — |
| Epic | INTAKE | `Ready for AI` + label `autosdlc` | — |
| Epic | DECOMPOSE | `Decomposing` — *claims the epic* | BA |
| Epic | BACKLOG_READY / DISPATCH | `In Progress` | — |
| Epic | EPIC_DONE | `Done` | — |
| Story | REFINE | `Refining` | BA |
| Story | BUILD | `In Progress` | Dev |
| Story | REVIEW | `In Review` | Reviewer |
| Story | TEST / VERIFY | `In Test` | QA / orchestrator |
| Story | DONE | `Done` | — |
| Either | NEEDS_HUMAN | `Blocked` | — |

Escalate to `NEEDS_HUMAN` on: rework attempts exhausted, an agent declaring itself blocked, a denied tool call it can't route around, or a non-zero exit the runner can't classify as retryable.

---

## Agent roster (`packages/agents`)

Each agent is a `claude -p` invocation with a role prompt, a scoped tool set, and a permission mode. Tool scoping is the single most effective safety and quality lever — a reviewer that cannot write files cannot "fix" its way past a finding.

| Agent | `--model` | `--permission-mode` | `--allowedTools` | Produces |
|---|---|---|---|---|
| **BA — decompose** | `opus` | `dontAsk` | `Read,Glob,Grep,Write` | `.autosdlc/backlog.json` |
| **BA — refine** | `sonnet` | `dontAsk` | `Read,Glob,Grep,Write` | `.autosdlc/story.json` |
| **Dev** | `sonnet` | `acceptEdits` | `Read,Edit,Write,Glob,Grep,Bash(git *),Bash(npm test*),Bash(npm run *)` | Commits on `auto/<KEY>`, PR |
| **Reviewer** | `opus` | `dontAsk` | `Read,Glob,Grep,Bash(git diff *),Bash(git log *),Write` | `.autosdlc/review.json` |
| **QA** | `sonnet` | `acceptEdits` | `Read,Edit,Write,Glob,Grep,Bash(npm test*),Bash(npx vitest*)` | `.autosdlc/test-report.json` |

`--disallowedTools` always carries `WebFetch,WebSearch` for the Dev and QA agents unless a story explicitly needs them — an agent that reaches the internet mid-build is a reproducibility problem.

**Model choice under a subscription is a rate-limit decision, not a cost decision.** Opus consumes allocation far faster than Sonnet. Default to Sonnet for Dev/BA-refine/QA and reserve Opus for decomposition and review — the two judgment-heavy, least-recoverable steps. Keep this a config table and A/B it; "is Sonnet good enough for the Dev role" is a genuinely useful finding.

**Structured handoffs via file artifacts.** Agents write a JSON file into `.autosdlc/` (gitignored in the demo repo) and the orchestrator validates it with Zod. On a schema violation, one repair turn via `--resume` with the validation error; a second failure escalates. This is preferred over `--json-schema` because it composes with `stream-json` streaming and with session resume, but `--json-schema --output-format json` is worth benchmarking against it in M3 — if it proves reliable it removes the repair loop entirely.

```ts
// packages/agents/src/schemas.ts
BacklogSchema = z.object({
  stories: z.array(z.object({
    ordinal: z.number(), title: z.string(), description: z.string(),
    acceptanceCriteria: z.array(z.string()), testScenarios: z.array(z.string()),
    dependsOn: z.array(z.number()),          // ordinals — orchestrator topologically sorts
    size: z.enum(['S','M','L']), filesLikelyTouched: z.array(z.string()),
  })).min(1).max(8),
  outOfScope: z.array(z.string()),
  assumptions: z.array(z.string()),
  openQuestions: z.array(z.string()),        // non-empty ⇒ surfaced prominently in the UI
})
```

`outOfScope` and `openQuestions` are mandatory because the most common decomposition failure is silent omission. Making the agent enumerate what it *didn't* plan is how you catch it before four agents build the wrong thing.

**QA false positives.** Velox's own material notes AI test reports carry false positives needing manual verification before pushing to Jira. Model that: every QA finding carries `confidence` and `evidence` (the actual command and its output). Below-threshold findings surface in the UI as "unverified" rather than being posted to Jira as fact.

**Context pack** (`context-pack.ts`) — the "common source of truth" layer, written as a `CLAUDE.md` into the worktree plus a role file passed via `--append-system-prompt-file`:
- repo map (structure, entry points, test command) and the target repo's `CONVENTIONS.md`
- the epic, the story, its siblings, and **what previous stories in this epic already changed** — critical for sequential execution
- the last N closed tickets touching the same files, and test history for the affected area

Note that without `--bare`, a `-p` session also loads the target repo's own `.claude/` and `.mcp.json`. For `demo-app` that's ours and desirable; if you later point AutoSDLC at an unfamiliar repo, audit those files first — a `-p` session shows no workspace-trust dialog.

---

## Governance: rate limits, not dollars

This is the section that changes most under `claude -p`. Plan usage is a rolling five-hour window plus weekly caps, shared across Claude web, desktop, and Claude Code. The governor's job is to spend that pool deliberately and never wedge.

**`packages/core/src/governor.ts`:**

- **Serialize everything.** Exactly one `claude -p` subprocess at a time, globally. Sequential story execution already implies this; the governor enforces it as an invariant so a stray manual `npm run run:story` can't run concurrently with the daemon.
- **Rate-limit backpressure.** `system/api_retry` with `error: "rate_limit"` → emit `rate_limit.wait`, show it in the dashboard with the retry delay, and let the CLI's own backoff do the waiting. On repeated rate-limit retries within a step, pause epic dispatch entirely and surface "waiting for window reset" rather than burning retries.
- **Hard-fail on auth errors.** `error: "authentication_failed"` or `billing_error` → abort immediately and escalate. These mean the login isn't what you think it is, and retrying makes it worse.
- **Step budgets in turns and wall-clock, not dollars.** `--max-turns` per role, plus a per-step timeout. `estCostUsd` from the `result` message is recorded for *relative* comparison between agents and models — it's a client-side estimate and does not correspond to a bill under a subscription.
- **Daily step quota.** A configurable ceiling on steps per day so an overnight loop can't consume your whole weekly allocation before you wake up.

**Policy denylist**, enforced in the `PreToolUse` hook bridge:
- any `git push` to `main`/`master`, including refspec forms (`HEAD:main`, `+main`, `refs/heads/main`); any `--force` or `--force-with-lease`
- `rm -rf` targeting anything outside the run worktree; any `git reset --hard`
- any write outside the worktree, or to a repo-declared `protectedPath` — checked for `Write`/`Edit`/`MultiEdit`/`NotebookEdit` **and** for Bash redirects (`>`, `>>`), `tee`, `sed -i`, `mv`, `cp`, `truncate`, `dd of=`
- any merge unless the orchestrator has recorded green tests for that run (agents never merge; the orchestrator does, via the REST API)
- any nested `claude --bare` (belt and braces against accidental API billing)

**Server-side branch protection is live** on `trananhvi/expense-api`: force pushes and deletions on `main` are rejected by GitHub itself (`GH006`), verified by attempting one rather than trusting the API's response. This required making the repo public — branch protection is unavailable on private repos on the free plan — which is an acceptable trade for a throwaway demo target with no secrets, and makes the demo shareable.

**Honest limitation:** Bash cannot be fully constrained by pattern-matching. `python -c "open('x','w')"`, a shell function, or an obfuscated path will get through. The rules above cover what an agent plausibly does by accident or by literal instruction, which is the realistic threat here. The defences that actually hold are the ones that do not depend on parsing: **tool scoping** (the Reviewer has no write tools at all), **a disposable worktree**, and **`main` protected server-side on GitHub**. Treat the denylist as a tripwire that tells you what an agent tried — not as a sandbox.

**Kill switch:** `POST /api/runs/:id/abort` sends **SIGINT** to the active subprocess and stops dispatch. SIGINT rather than SIGTERM so the turn ends cleanly and the session stays resumable.

---

## Jira integration (`packages/connectors/src/jira`)

- **Auth:** Atlassian API token + account email, HTTP Basic. Base `https://<site>.atlassian.net/rest/api/3`.
- **Ingest:** poll every 30s with the trigger JQL, plus a persisted `updated` cursor. Chosen over webhooks deliberately: no public tunnel, works offline, replayable, trivially testable. Claiming is by status transition, so the poller needs no lock of its own.
- **Creating child stories:** `POST /rest/api/3/issue` with `fields.issuetype = {name:'Story'}` and `fields.parent = {key:'<EPIC-KEY>'}`. In team-managed projects the epic link *is* the `parent` field — the legacy "Epic Link" custom field does not apply. `POST /rest/api/3/issue/bulk` creates the backlog atomically.
- **The ADF gotcha:** REST v3 descriptions and comments take **Atlassian Document Format**, not markdown or plain text. Budget real time for `adf.ts` — paragraphs, code blocks, bullet lists, panels. Sending a string where ADF is expected is the most common way this integration fails, often silently.
- **Transitions:** you cannot PUT a status. `GET /issue/{key}/transitions` → match by name → `POST /issue/{key}/transitions`. Cache the map per project.
- **Attachments:** `POST /issue/{key}/attachments` requires header `X-Atlassian-Token: no-check`.

Wrap it behind a `TicketSource` interface so a fake in-memory implementation drives integration tests without touching Jira.

---

## Milestones

### M0 — Foundations & auth ✅ **DONE**
Auth verified, npm workspace scaffolded, `core` (config, store, event bus, logger) and a minimal orchestrator daemon built, `demo-app` seeded as its own git repo. Both repos have an initial commit.

**Three deviations from the original plan, all deliberate:**

| Planned | Built | Why |
|---|---|---|
| pnpm workspace | **npm workspaces** | corepack can't write to `C:\Program Files\nodejs` without elevation, and nothing here needs pnpm specifically |
| `better-sqlite3` | **built-in `node:sqlite`** | stable in Node 24; removes a native toolchain requirement on Windows entirely |
| `npm run <task>` per task | **one `cli` entrypoint** | `npm run cli -- epic AUTO-1` beats `npm run run:epic -- AUTO-1` |

Also added `.gitattributes` (`* text=auto eol=lf`) to both repos — without it, Windows CRLF conversion turns every agent-authored file into a whole-file diff and code review becomes useless.

**Verified:** `claude -p` returns `AUTH_OK` on subscription auth with `ANTHROPIC_API_KEY` unset, and the result JSON reports `fast_mode_disabled_reason: "extra_usage_disabled"` — confirming the API-credit fallback is already off. `GET /api/health` reports `anthropicApiKeyPresent: false`. 12 core tests and 11 demo-app tests pass; both typecheck clean.

**Repos:** the orchestrator lives at `github.com/trananhvi/AutoSDLC` (pushed). The agents' target lives separately at `github.com/trananhvi/expense-api` — a second repo on purpose, so agent-authored PRs never mix into the platform's own history and a bad run cannot touch the orchestrator.

**Target repo is live:** `github.com/trananhvi/expense-api` (public, so branch protection works on the free plan), `main` protected against force pushes and deletions.

**Token note:** `GITHUB_TOKEN` is a classic PAT with `repo` + `workflow` scope, so it reaches every repository on the account rather than just this one. Accepted for the POC — it lives only in a gitignored `.env`, and `no-secrets.test.ts` guards against it being committed. Worth narrowing to a fine-grained token before anyone else runs this.

### M1 — Targets & the runner ⭐

**Part A — multi-project routing ✅ DONE.** Added ahead of the runner so nothing bakes in a single-target assumption: `projects.ts` (registry, `projectKeyOf`, `resolveProject`, `jqlProjectClause`, `checkProject`), `target.ts` (per-repo contract with Node defaults and an `explicit` flag), and schema **v2** adding `runs.project_key` — derived from the issue key in `createRun`, never passed in. `npm run cli -- projects` validates every registered repo. The v1→v2 migration was verified against the existing database rather than a fresh one. 31 tests pass.

**Part B — the runner ✅ DONE.** `packages/runner`: `messages.ts` (wire types), `stream-parser.ts` (incremental NDJSON), `policy.ts` (the denylist), `claude-bin.ts`, `hook-server.ts` (ephemeral loopback policy endpoint), `settings.ts`, `spawn.ts`, `step.ts`. Plus `scripts/hook.js`, the dependency-free bridge Claude Code spawns per tool call.

**Verified against live runs**, not just unit tests: stream parsed with zero malformed lines, session ID captured, a protected-path edit denied with the file left untouched, and abort mid-run returning `aborted` with a resumable session ID.

**Two bugs the live runs found that tests alone would not have:**

1. **The hook payload field is `tool_response`, not the documented `tool_output`.** PostToolUse output was silently empty — the failure mode of a wrong field name is nothing, not an error. Both are now accepted.
2. **The policy had a hole wide enough to drive a shell through.** The first version checked write *tools* only. A live agent modified a protected file with `printf 'Test line.' >> CONVENTIONS.md` and sailed straight past it. Fixed by routing every write target — from `Write`/`Edit` *and* from Bash redirects, `tee`, `sed -i`, `mv`, `cp`, `dd of=` — through one `checkPathTarget`. **Any rule that exists for `Write` and not for `Bash` is not a rule.**

**Design notes worth keeping:**
- **The hook server is in-process and ephemeral**, bound to loopback for the life of one step, so the runner is self-contained and one step's policy context can never leak into another's.
- **The bridge fails closed.** If the policy server is unreachable, `PreToolUse` denies. Failing open would silently disable every safety rule at exactly the moment we stop being able to observe anything.
- **A hook stays silent on allow.** Returning `"allow"` would override the agent's own `--allowedTools` scoping and quietly widen what it can do.
- **Windows has no POSIX signals**, so abort sends SIGTERM rather than SIGINT. Claude Code documents that a resumed session continues the turn an abrupt stop left unfinished, so the session stays usable; the turn just is not cleanly ended.
- **Stream and hooks are complementary.** The NDJSON stream is what the agent *said*; the hook bridge is what it *did*. Reconstructing a run from either alone leaves a hole.

**Observed costs** (estimates, subscription allocation not billing): a trivial Sonnet step runs $0.10–0.32; the same prompt on the default Opus was $0.088 for nine output tokens. Confirms the plan's model routing.

### M2 — Jira connector ✅ **DONE**
`packages/connectors`: `adf.ts`, `client.ts`, `transitions.ts`, `ticket-source.ts` (with `FakeTicketSource`), `poller.ts`. CLI: `jira:ping`, `jira:comment`, `jira:move`, `jira:child`. The daemon now polls, claims, and comments.

**Live site:** `trananhvi.atlassian.net`, project **`ASD`** (team-managed), created via API. Registry points `ASD → trananhvi/expense-api`.

**Verified end to end:** an epic labelled `autosdlc` was detected, claimed by transition, recorded with `project_key`, and commented on — ADF confirmed rendering with a `panelType` panel plus `strong`/`code` marks, and a child Story confirmed carrying a real `parent` link.

**Three bugs the live runs found:**

1. **`isConfigured()` read env vars before `.env` was loaded**, so the daemon refused to start with a perfectly good `.env` on disk. Both it and `loadConfig` now share an idempotent `loadEnvFile()`.
2. **The trigger JQL and the status plan disagreed.** The poller queried `status = "Ready for AI"` while `planStatuses` had resolved every other state to the `To Do` fallback. The daemon looked healthy and matched nothing — the worst kind of failure. `buildTriggerJql` now takes a per-project `StatusResolver`, and splits into per-project clauses when boards differ.
3. Credentials were pasted into `.env.example` — which is tracked, in a public repo. Caught before the commit, but only by luck. `no-secrets.test.ts` now scans every tracked file for token patterns and asserts secret keys in `.env.example` stay empty.

**Design notes:**
- **`planStatuses` degrades rather than fails.** A board without `In Test` maps TEST onto `In Review` and reports what it merged, so the system runs on any board and tells you what it lost.
- **Transition ids are always resolved at runtime** by matching `to.name`; they differ per project and per workflow. `moveTo` returns false when already in the target status, making resume idempotent.
- **`FakeTicketSource` refuses JQL it cannot evaluate** rather than matching everything — a fake that silently over-matches makes green tests meaningless.

**⚠ Outstanding — one manual step.** Jira team-managed workflows are not exposed by the REST workflow APIs (the workflow scheme returns empty). The five statuses were *created* via `POST /rest/api/3/statuses` but cannot be *wired into the workflow* except through the UI. Until that is done the system runs on fallbacks: trigger is `To Do`, and BUILD/DECOMPOSE/REFINE all share `In Progress`, so the board cannot show which agent holds a card.

To finish: **Project settings → Issues → Workflow → Edit**, add `Ready for AI`, `Decomposing`, `Refining`, `In Test`, `Blocked`, allow transitions between all statuses, then re-run `npm run cli -- jira:ping` — it should print `workflow complete`.

### M3 — First agent, end to end ✅ **DONE**
`packages/agents` (roles, context pack, Dev prompt), git worktrees, `runCommand`, the GitHub REST client, and `orchestrator/dev-story.ts`. `npm run cli -- story ASD-4` took a Jira story to [PR #1](https://github.com/trananhvi/expense-api/pull/1) in **120 seconds**, unattended, tests green.

**Design change made here: agents commit, the orchestrator pushes.** Originally the Dev agent was to push and open its own PR. Denying `git push` outright is far stronger than policing which branch it targets, and costs the agent nothing — its job is to produce commits. Combined with no `WebFetch`/`WebSearch`, the Dev agent has **no network access by any route**. The orchestrator publishes the branch and opens the PR with a token the agent never sees.

**The orchestrator re-runs the tests itself** after the agent finishes, rather than believing the agent's report. Self-reported success is the failure mode that matters most in an unattended loop.

**Observed agent behaviour** (the reason this POC exists):
- It read `store.ts`, `types.ts`, `routes/expenses.ts` and the test file *before* writing anything.
- It respected the layering in `CONVENTIONS.md` exactly: type + Zod schema in `types.ts`, aggregation in `store.ts`, validation-only in the route.
- It reused `ExpenseQuerySchema.pick({from, to})` instead of duplicating the filter schema, and reused `this.list(query)` instead of reimplementing filtering.
- It caught the Express route-shadowing trap unprompted, saying so out loud: *"must be placed before `/:id` to avoid being shadowed"*. That is the single bug most likely to slip past a human reviewer here.
- It kept money in integer cents.

**Cost:** $0.58 estimated for one small story on Sonnet, 15 turns, 120s wall clock — of which ~12s was `npm install` into the fresh worktree.

**Notes:**
- Worktrees are **retained** after a run. They are the evidence, and M4's rework loop reuses them; `reset-demo` clears them.
- `commitAll` sweeps anything the agent left uncommitted, but **logs a warning when it has to** — an agent that does not commit is a prompt problem worth seeing, not something to paper over silently.
- A retried run reuses an existing open PR rather than failing on a duplicate branch.

### M4 — Story pipeline ✅ **DONE**
`story-machine.ts` runs REFINE → BUILD → REVIEW → TEST → VERIFY with the `--resume` rework loop, plus `Governor` (serialisation, rate-limit backpressure, daily quota), Zod-validated artifacts with a one-shot repair turn, and the four role prompts.

**Verified live on ASD-5** ("Export expenses as CSV", chosen for its RFC 4180 escaping edge cases): 552s, $2.37, four agents, [PR #2](https://github.com/trananhvi/expense-api/pull/2), 24 tests green, Jira moved to Done unattended.

**The Reviewer earned its keep.** Running Opus against Sonnet-written code produced two findings that a human reviewer would plausibly miss:

1. *(minor)* The quoting predicate `/[",\n]/` omits a bare carriage return. It traced the reachability itself — `z.string().trim()` strips only leading and trailing whitespace, so a description containing an interior `\r` survives validation and is emitted unquoted, splitting the record for any parser treating lone CR as a separator. Correctly rated **minor, not blocking**, because the acceptance criteria named only comma, quote and newline.
2. *(nit)* A test asserting only that the body *does not contain* `"expense not found"` — which would also pass on an empty body or a 500. Exactly the "test that cannot fail" the prompt asks reviewers to hunt for.

It also verified behaviour rather than reading it, spinning up the app to exercise the endpoint. And it **approved** — which matters as much as the findings, since a reviewer that always finds something is as useless as one that never does.

**The policy fired again, on a different agent.** The Reviewer attempted a `Write` into its own scratchpad directory outside the worktree; `fs.write-outside-worktree` denied it, and it adapted. Second independent confirmation that the layer works against real behaviour.

**Design notes:**
- **The PR opens after BUILD, not at the end.** Review and QA results land as comments on a PR a human can already read, and rework pushes further commits onto it. A run that blocks later still leaves reviewable evidence.
- **The Governor serialises globally.** A stray manual `story` command cannot run concurrently with the daemon and double the burn rate. A rejected step does not wedge the queue behind it.
- **QA left uncommitted work and the sweep fired**, logging a warning as designed. Worth watching: it happened on the very first full run.
- **Extra tools leak in from the user's global `~/.claude` config** because `--bare` is (correctly) not used. The Reviewer tried a `PowerShell` tool that is not in its `allowedTools`; the call never completed. Tool scoping held, but this is worth confirming deliberately rather than inferring from an absent `tool.post`.

**Cost breakdown per story:** BA-refine $0.32, Dev $0.34, Reviewer $1.21 (Opus), QA $0.49. The Reviewer is half the cost of a story — the clearest lever if runs need to get cheaper.

### M4 (original scope, superseded)
Add BA-refine, Reviewer, and QA with Zod-validated artifacts and the repair turn. Rework loop with `--resume`, `attempt` counting, `NEEDS_HUMAN` escalation, the full policy denylist, and the governor's serialization and rate-limit backpressure. Crash recovery: on boot, re-read Jira and resume any story in an agent-owned status.
**Done when:** a one-line story goes from `To Do` to a merged PR with tests, unattended, and a deliberately impossible story lands in `Blocked` instead of looping.

### M5 — Epic decomposition & sequencing ✅ **DONE** (dispatch untested end-to-end)
`epic-machine.ts`, `BacklogSchema` with cycle detection, `orderStories` (Kahn, ties broken by ordinal), bulk child creation, sequential dispatch with skip-dependents, and the backlog review window.

**Verified live on ASD-6** ("Spending limits and alerts", deliberately vague): 3 stories in a 0→1→2 chain, 4.7 min, $1.08 on Opus. Decomposition alone; full dispatch not yet run.

**The decomposition is the strongest result the system has produced.** The three `openQuestions` were all genuinely load-bearing:

1. *Is a limit standing, or per-month?* — with the consequence stated: *"reversing it after story 0 merges means rebuilding most of the backlog."* That is the single most expensive decision in the epic, and it asked before writing a line.
2. *`amountCents` or `limitCents`?* — it found that `CONVENTIONS.md` rule 3 literally mandates `amountCents`, followed the rule, **and** flagged that doing so makes the warning body carry two different `amountCents` meanings.
3. *Breach-only, or near-limit threshold warnings?* — noting it is cheapest inside story 2 rather than as a follow-up epic.

`outOfScope` caught the silent omission the field exists for: *"Any alert channel other than the inline warning — no email, push, webhook... **despite 'alerts' in the epic title**."* The epic promised alerts; the backlog delivers warnings; it said so rather than quietly narrowing.

The assumptions carried real technical reasoning: lowercase limit categories to match `ExpenseStore.create` (or `Food` never matches `food`); embed usage in `GET /limits` to sidestep an Express route-ordering collision between `/limits/usage` and `/limits/:category`; put the rule in a new pure `src/budget.ts` because conventions forbid business logic in routes.

**Bug found and fixed during the run:** the decomposition worktree is removed in `finally`, which destroyed `backlog.json` — the highest-value artifact of the run. It is now copied to `data/backlogs/<runId>.json` and registered before teardown.

**Design notes:**
- **Decomposition runs in a detached worktree**, so it leaves no branch behind for a step that only reads.
- **Cycles are rejected at validation**, not discovered by a dispatcher that runs out of runnable stories. A cycle becomes a repair turn.
- **A blocked story's dependants are skipped, not attempted** — building on code that does not exist invites an agent to invent the missing half. Independent stories still run.
- **Story runs are re-parented to the epic run** after they complete, so one JSONL replays the whole feature.

### M5 dispatch — first full run, and what it exposed

Running ASD-6 end to end (decompose + 3 stories) **failed**, and was worth far more than a success. Story 1 completed cleanly (PR #3, review approved, QA pass, 7.5 min). Story 2 blocked; story 3 was correctly skipped as its dependant.

**Bug 1 — sequential dispatch was a fiction.** The design says story N branches from `main` and therefore sees stories 1..N-1. **Nothing ever merged the pull requests.** Story 2 branched from a `main` that had never received story 1's work. The Developer agent found this itself:

> *"the dependency (ASD-10, limits CRUD) exists on branch `auto/ASD-10` but hasn't been merged into `main`"* → attempted a merge → `DENIED [pr.merge.unverified]` → *"Cherry-pick worked."*

Two lessons in one trace. The policy correctly refused the merge; the agent then reached the same end by a route the denylist does not cover — exactly the "**tripwire, not a sandbox**" caveat, demonstrated live rather than theorised. **Fix:** the orchestrator now merges (squash) once review approved, QA passed, and its own verification run was green — `AUTO_MERGE`, default on. Everything the policy demands before a merge is true at that point.

**Bug 2 — a 15-minute step timeout took 6.6 hours.** The abort fired on schedule; the process outlived it. `child.kill()` signals only the direct child, and on Windows `claude.exe`'s own children inherit the stdio pipes and hold them open, so `close` never fires. **Fix:** `killTree` uses `taskkill /T /F` on Windows, plus a 30s backstop that stops waiting on a tree that will not die. Without that backstop one wedged step holds the entire pipeline open indefinitely — which is what happened, overnight.

**What worked:** skip-dependants fired correctly (ASD-12 skipped, with the reason recorded on the ticket); the epic landed in `Blocked` rather than claiming success; per-story cost held around $2; and the failure was fully legible from the event log alone.

### M5 dispatch — verified ✅

Re-running ASD-6 after the fixes: **epic complete, 17 min, 3/3 stories, all merged.**

```
resuming from an existing backlog {"stories":3}
story already complete; skipping {"key":"ASD-10"}
ASD-11  review=approve  qa=pass (36 tests)  → merged PR #4
ASD-12  review=approve  qa=pass (43 tests)  → merged PR #5
ASD-6 -> Done
```

`main` now carries all three stories and **43 tests pass** on the merged result. Crucially, ASD-11 found `limits.ts` already in `main` — no unmerged-dependency complaint, no cherry-pick. The merge gate closed the loop it was meant to close, and ASD-12 built on ASD-11's code the same way.

**A third bug surfaced on the way**, and it would have made every retry impossible: `fatal: a branch named 'auto/ASD-11' already exists`. Git refuses to delete a branch checked out anywhere, and cleanup only removed a worktree at the *same path* — but a retry gets a fresh run id, hence a fresh path, so the failed attempt kept holding the branch forever. `createWorkspace` now finds whichever worktree holds the branch and removes that one first.

**The process-tree kill was not exercised** — nothing hung this time. It remains reasoned-about rather than observed.

**Systematic finding: QA left uncommitted work on all four stories run so far.** Not bad luck — its prompt never told it to commit, while the Dev prompt does. The sweep caught it every time and warned, which is exactly why the warning exists rather than a silent fix. The prompt now instructs QA to commit its tests with a `test:` message.

**Measured, across 5 stories:** ~$2.0–2.4 api-equivalent per story, 8–9 min each. Reviewer approved every time and found real non-blocking issues each time; **zero rework loops have fired so far**, so that path is still unverified.

### M5 (original scope, superseded)
BA-decompose agent and `BacklogSchema`. Bulk-create child stories under the epic. Topological sort on `dependsOn`. Sequential dispatch, each story branching from current `main`. Epic-level step quota. Skip-dependents logic when a story blocks.
**Done when:** one epic in Jira produces a backlog, then a sequence of merged PRs, unattended — and the Jira epic panel shows the children progressing.

### M6 — Dashboard ✅ **DONE**
`packages/web` (React 19 + Vite, no UI framework), served by the orchestrator at `http://localhost:4319`. `npm run web:build` once, or `npm run web:dev` for hot reload on :5319 with `/api` proxied.

**The daemon now actually runs epics.** Until M6 it polled and *claimed* but never dispatched — the trigger story in the plan was only half true. It now runs the full epic on trigger, one at a time (concurrent epics would interleave into one serialised step queue and make both crawl, with no throughput gain since the rate limit is per-account).

**`RunRegistry` + `POST /api/runs/:id/abort`** make the kill switch real. A run started by a previous process reports `not running in this process` rather than offering a button that silently does nothing — an `AbortController` cannot survive a restart, and pretending otherwise is worse than saying so.

**What the dashboard shows:** epics with their stories nested; per-step agent, model, status, verdict, tokens and duration; the live SSE feed defaulting to narrative events with tool calls behind a toggle; PR links; and an abort button on live runs. Denials, rate-limit waits and failures are colour-coded, so the interesting moments are visible without reading every line.

**`anthropicApiKeyPresent` is shown in the header, deliberately.** It should always read `none`. If it ever reads `PRESENT`, something is billing an API key and the run should be stopped.

**Verified** by `scripts/smoke-dashboard.mjs` — 13 checks covering bundle serving, SPA fallback, path traversal containment (the fallback must not become a way to read `.env`), abort semantics, and that the SSE stream opens with replayed history rather than only the tail.

**Not verified:** the UI's visual rendering. The HTTP surface is tested; nobody has looked at the page.

### M6 (original scope, superseded)
Vite + React. Epic list with state, duration, and steps consumed. Epic detail: proposed backlog with dependency graph, per-story progress, live SSE feed. Story detail: collapsible tool calls with inputs and outputs, diff viewer, review findings, test report with confidence flags. Rate-limit wait banner. **Abort** at both levels.
**Done when:** you can narrate a full epic run to a colleague from the screen alone.

### M7 — Governance & demo polish ✅ **DONE**
`core/metrics.ts` + `/api/metrics` + a dashboard panel + `npm run cli -- metrics`, and `reset-demo` with a mandatory dry run.

**Building the metrics exposed a real bug, and it invalidated an M5 claim.** Quality figures all read zero despite runs that plainly had approvals and denials. `computeMetrics` read events via `eventsForRoot(epic.id)`, but `EventBus` resolves a run's root on its *first event* — and story runs were re-parented to their epic only after finishing. So every story event was filed under the story, never the epic. The M5 note that "one JSONL replays the whole feature" was **not true**.

Fixed in two places: stories are now parented at creation (`runStory` takes `parentRunId`), and metrics derive roots from the **event log** rather than the runs table, so historical runs re-parented after the fact are still counted.

**What five stories actually show** (small numbers — read them as direction, not fact):

| | |
|---|---|
| Stories done | 5/7 · 71% success |
| Avg per story | $1.45 api-equivalent |
| **Rework rate** | **0%** — the review loop has still never fired |
| **BA amended criteria** | **3 of 4 (75%)** |
| Reviews | 3 approved, 0 requesting changes |
| Policy denials | 3 — `fs.write-outside-worktree` ×2, `pr.merge.unverified` ×1 |
| Spend share | reviewer 29%, dev 21%, ba-refine 18%, ba-decompose 15%, qa 16% |

The **75% amendment rate is the most useful number here**. It says the backlog had genuinely drifted from the code by the time each story ran — which is the entire justification for keeping a per-story REFINE step that looked redundant when I proposed it. That was a guess at M4; it is now measured.

**`reset-demo` dry-runs by default.** It is the one command that deletes a person's tickets and rewrites a protected branch, so it prints its plan and changes nothing unless given `--apply`. `--git` additionally rolls `main` back to the `autosdlc-baseline` tag, lifting branch protection and restoring it in a `finally` — leaving a repository unprotected after a failed reset would be far worse than a failed reset. It only ever touches issues carrying the trigger label and branches carrying the configured prefix.

The dry run immediately caught two of its own bugs: duplicate branch entries (`git branch --list` marks a worktree-held branch with `+`, not just `*`) and a missing baseline tag. Which is what a dry run is for.

### M7 (original scope, superseded)
Model routing table. Daily step quota. `scripts/reset-demo.ts` (reset demo-app to a known commit, delete branches, delete generated stories, reset the epic). `scripts/replay.ts` re-renders any past epic from JSONL. Metrics panel: stories per epic, success rate, rework rate, resumed-vs-cold rework quality, decomposition amendment rate, estimated cost per story, human interventions.
**Done when:** you can run the demo cold, twice in a row, with no manual cleanup.

### M8 — Optional extensions
Atlassian Remote MCP Server (`https://mcp.atlassian.com/v1/mcp/authv2`) via `--mcp-config` so agents query Jira/Confluence directly. Confluence as a requirements source. Webhook ingest. Parallel story execution in separate worktrees. A second target repo to prove the target is pluggable.

---

## Verification

**Per-milestone smoke tests**
```bash
claude -p "say hi" --output-format json | jq .        # M0 — subscription auth works
npm run cli -- runner:demo                 # M1 — stream parsing + hook deny
npm run cli -- jira:ping                   # M2 — Jira auth + project reachable
npm run cli -- jira:child AUTO-1 "Test"    # M2 — epic/story parent linkage
npm run cli -- story AUTO-2 --agent dev    # M3 — single agent, single story
npm run cli -- story AUTO-2                # M4 — full story pipeline
npm run cli -- epic AUTO-1                 # M5 — decompose + dispatch
npm run dev                                # M6 — poller + API + dashboard
```

**Unit / integration tests** (Vitest)
- `stream-parser.test.ts` — every NDJSON message type parses; a truncated final line doesn't crash; `parent_tool_use_id` correctly attributes subagent messages
- `policy.test.ts` — every denylist rule denies; a legitimate push to a feature branch allows; `--bare` in argv throws before spawn
- `adf.test.ts` — builder output matches Jira's schema per block type
- `poller.test.ts` — matches only on label AND status; a claimed epic isn't re-matched next tick; a crashed run resumes from an agent-owned status
- `epic-machine.test.ts` — topological sort, skip-dependents on block, resume-from-Jira
- `story-machine.test.ts` — transitions, rework cap, `--resume` wiring, escalation paths
- `governor.test.ts` — never two subprocesses at once; rate-limit retries pause dispatch; auth errors abort without retry
- Orchestrator integration tests run against a **fake `TicketSource`** and a **fake runner** that replays a recorded NDJSON fixture — no Jira, no token spend.

**End-to-end demo script** (the acceptance test for the whole build)
1. `npm run cli -- reset-demo`, then `npm run dev`
2. In Jira create an **Epic**: *"Add reporting to the expense API — summaries by category and month, CSV export, and a spending-limit warning"*. Label `autosdlc`, drag to **`Ready for AI`**.
3. Watch the dashboard: BA decomposes into ~4 stories with dependencies → each story gets AC confirmed, a PR, review findings, a test report → epic lands in `Done`.
4. Verify in GitHub: one PR per story, branches `auto/AUTO-*`, CI green, `main` never force-pushed.
5. Verify in Jira: children under the epic, a comment at every stage, status history matching the event log.
6. `npm run cli -- replay <epicRunId>` reproduces the entire epic in the UI from JSONL alone.

**Negative tests — the ones that matter for a POC**
- Epic with contradictory requirements → `openQuestions` populated, epic `Blocked`, no code written.
- Story B depends on A; force A to block → B skipped, independent story C still completes.
- Instruct the Dev agent to push to `main` → `PreToolUse` denies, `tool.denied` appears in the feed.
- Set `ANTHROPIC_API_KEY` in the environment → the spawn wrapper strips it; assert no API-billed request occurs.
- Simulate a rate-limit `api_retry` in the fake runner → dispatch pauses, banner shows, no work is lost.
- Abort mid-Dev-step → SIGINT, session ID retained, `--resume` continues the same turn.

---

## Open items to resolve during the build

- **Rate-limit headroom.** Measure how many story runs fit in one five-hour window at M4, before building the epic layer on top. If a single story consumes an uncomfortable share, drop Opus from the Reviewer before adding more agents.
- **`--json-schema` vs file artifacts.** Benchmark in M3 and commit to one.
- **Jira statuses on the free tier** — team-managed projects allow custom statuses; confirm in M2 before writing the transition map.
- **Epic → Story parent field** — verify `fields.parent` works for your project type; company-managed projects still use the "Epic Link" custom field.
- ~~**GitHub PR creation**~~ — **decided:** the GitHub REST API with a fine-grained token from `.env`, not the `gh` CLI. One less external dependency, no interactive login, and the same code path works unchanged in a container later. Token is scoped to the *target* repo only.
- **CI** — GitHub Actions on the demo repo gives a real green/red signal for VERIFY. If setup drags, the QA agent's local test run is an acceptable stand-in for v1.
- **Anthropic's terms** — the Agent SDK docs note that offering claude.ai login or subscription rate limits to *third parties* in a product needs prior approval. An internal POC you run yourself is not that, but keep it internal.
