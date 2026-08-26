# 1. The agent loop

How one agent step runs, from `runAgent(...)` to a validated JSON artifact.

This is the core of the system. Everything else — Jira, GitHub, the dashboard —
exists to feed this loop or to observe it.

---

## 1.1 There are three nested loops

People say "the agent loop" and mean different things. In AutoSDLC there are
three, and they have different owners:

```mermaid
flowchart TB
  subgraph L3["Loop 3 — the epic (orchestrator)"]
    direction TB
    subgraph L2["Loop 2 — the story (orchestrator)"]
      direction TB
      subgraph L1["Loop 1 — the turn (Claude Code, opaque to us)"]
        t[think → tool_use → tool_result → repeat]
      end
      L1 --> phases[REFINE → BUILD → REVIEW ⇄ TEST → VERIFY]
    end
    phases --> stories[story 1 → story 2 → story 3, sequential]
  end
```

**Loop 1 — the turn.** Claude Code's own reason/act cycle inside a single
`claude -p` invocation. We do not implement this and cannot see inside it except
through the NDJSON stream and the hook bridge. Bounded by `--max-turns`
(25–60 depending on role) and a 15-minute wall clock.

**Loop 2 — the story.** Ours. Five phases, with one cycle: REVIEW can send work
back to BUILD when the reviewer reports blocking findings.

**Loop 3 — the epic.** Ours. Stories dispatched sequentially in topological
order of their declared dependencies.

The rest of this document is about the seam between loop 1 and loop 2 — how a
single agent step is run and how its result is turned into a decision.

---

## 1.2 One step, end to end

`runStep()` in [step.ts:64](../../packages/runner/src/step.ts#L64) is the whole
seam. Nine things happen in order:

```mermaid
sequenceDiagram
  participant SM as Story machine
  participant G as Governor
  participant RS as runStep
  participant HS as Hook server
  participant CC as claude -p
  participant HK as hook.js

  SM->>G: run("ASD-11:dev", fn)
  G->>G: await promise chain (serialise)
  G->>G: await rate-limit pause
  G->>G: assertQuota()
  G->>RS: fn()
  RS->>HS: startHookServer(policy)  →  127.0.0.1:PORT
  RS->>RS: write runtime/<runId>/<stepId>.settings.json
  RS->>CC: spawn(claude, [-p, prompt, --settings, ...])
  loop every tool call
    CC->>HK: PreToolUse payload on stdin
    HK->>HS: POST /hook
    HS->>HS: evaluateToolUse()
    HS-->>HK: {} or deny
    HK-->>CC: echo verdict
  end
  CC-->>RS: NDJSON on stdout (assistant, system, result)
  RS->>RS: classify exit → StepStatus
  RS->>HS: close()
  RS-->>SM: StepResult
  SM->>SM: readArtifact() + Zod validate
```

### Step 1 — admission through the Governor

Every step goes through
[`governor.run()`](../../packages/core/src/governor.ts#L42). Three gates, in
order:

1. **Serialise.** A promise chain, not a semaphore. One step at a time,
   process-wide. The chain is kept alive on rejection
   (`this.#chain = result.catch(() => undefined)`), or one failed step would
   deadlock every step queued behind it.
2. **Wait out a rate-limit pause**, if one is in effect.
3. **Assert the daily quota** — `MAX_STEPS_PER_DAY`, default 120, over a rolling
   24h window counted from the `steps` table.

### Step 2 — the ephemeral policy server

`startHookServer()` binds an HTTP server to `127.0.0.1:0` — port 0, so the OS
assigns a free one. It lives exactly as long as this step.

Why in-process per step rather than one shared route on the orchestrator's
:4319? Two reasons. The runner stays independently usable and testable. And a
step's `PolicyContext` — its worktree path, its `testsGreen` flag, its
`allowPush` — can never be confused with another step's, because there is no
shared registry to look the wrong one up in.

### Step 3 — settings written outside the worktree

```
runtime/<runId>/<stepId>.settings.json
```

Deliberately not `.claude/settings.json` inside the repo the Dev agent is
editing ([settings.ts:56-62](../../packages/runner/src/settings.ts#L56-L62)).
Inside, it would be visible to the agent, editable by it, and would land in the
pull request diff.

The file wires three hooks — `PreToolUse`, `PostToolUse`, `Stop` — each invoking
`process.execPath` (the current Node binary) with `scripts/hook.js` and the
step's endpoint. Note `args` is used rather than a single `command` string: with
`args` present Claude Code spawns the command directly instead of through a
shell, which on Windows avoids bash-quoting the path into silent failure.

### Step 4 — spawn

[`buildArgs()`](../../packages/runner/src/spawn.ts#L91) is pure and separately
tested, because a flag list is easy to get subtly wrong. A typical Dev step:

```bash
claude -p "<prompt>" \
  --output-format stream-json --verbose \
  --forward-subagent-text \
  --model sonnet \
  --permission-mode acceptEdits \
  --allowedTools Read,Edit,Write,Glob,Grep,Bash \
  --disallowedTools WebFetch,WebSearch \
  --append-system-prompt-file packages/agents/prompts/dev.md \
  --settings runtime/story_.../step_....settings.json \
  --max-turns 60
```

`--permission-mode` is **mandatory**, not optional. `-p` starts in Manual mode,
so without it every tool call blocks forever waiting for a prompt nobody can
answer.

`--verbose` is required alongside `--output-format stream-json` for the stream
to emit anything useful.

The child environment has six variables stripped
([spawn.ts:61](../../packages/runner/src/spawn.ts#L61)) and `--bare` is refused
before a process is created.

### Step 5 — the NDJSON stream

`stdout` arrives in arbitrary chunks that split mid-line, so
[`StreamParser`](../../packages/runner/src/stream-parser.ts) buffers until a
newline. A line that fails to parse is *recorded*, not thrown — losing one
malformed line is recoverable; crashing a Dev step ten minutes in is not.
`flush()` drains a trailing line with no newline, which is exactly what an abort
mid-write leaves behind.

Message types the runner acts on
([messages.ts](../../packages/runner/src/messages.ts)):

| Message | Why it matters |
|---|---|
| `system/init` | Carries `session_id`. **This is what makes `--resume` possible.** |
| `system/api_retry` | Backpressure. `error: "rate_limit"` → pause dispatch. `authentication_failed` → stop the daemon. |
| `assistant` | Text and thinking blocks → `agent.text` / `agent.thinking` events. A non-null `parent_tool_use_id` means it came from a subagent. |
| `result` | Terminal. Usage, `num_turns`, `total_cost_usd`, `is_error`. |

Types are permissive on purpose. Claude Code adds message types between
versions, and a parser that threw on an unrecognised `type` would turn a routine
CLI upgrade into a broken orchestrator.

> `total_cost_usd` is a **client-side estimate at API rates**. Under a
> subscription it is not a bill. The dashboard labels it `api-equiv` for exactly
> this reason.

### Step 6 — the hook bridge, in parallel

The stream tells you what the agent *said*. The hooks tell you what it *did*.
Reconstructing a run from either alone leaves a hole — which is why `runStep`
consumes both ([step.ts:56-63](../../packages/runner/src/step.ts#L56-L63)).

Full detail in [policy-and-safety.md](./policy-and-safety.md). The short
version: `hook.js` reads the payload from stdin, POSTs it to the step's policy
server, and echoes the response. It **fails closed** — if the server is
unreachable, the tool call is denied.

One field is worth calling out because it cost real debugging time. The
documented `PostToolUse` field is `tool_output`; the payload that actually
arrives uses **`tool_response`**. Both are accepted
([step.ts:196](../../packages/runner/src/step.ts#L196)):

```ts
output: truncate(payload.tool_response ?? payload.tool_output, 2000),
```

Before that fix, every `tool.post` event carried an empty output and the feed
looked plausible while showing nothing.

### Step 7 — classification

[`classify()`](../../packages/runner/src/spawn.ts#L263) turns an exit into a
`StepStatus` the state machine can act on. Order matters:

```
timeout aborted → 'timeout'
user aborted    → 'aborted'
spawn error     → 'failed'
fatal auth retry seen  → 'auth_failed'    ← stops the whole daemon
exit 0 + result + !is_error → 'ok'
rate_limit retry seen  → 'rate_limited'   ← wait, don't rework
otherwise       → 'failed'
```

Auth failures are separated from generic failures deliberately: a broken login
must stop the daemon, whereas a failed step is just a step. Retrying against a
broken login only burns the window.

### Step 8 — artifact validation

The agent's real output is not its final message — it is a JSON file it wrote
into `.autosdlc/`. [`readArtifact()`](../../packages/agents/src/artifacts.ts#L25)
reads it and validates against a Zod schema.

Every failure message is written to be handed straight back to the agent:

```
.autosdlc/backlog.json does not match the required schema:
  - stories.0.acceptanceCriteria: Array must contain at least 1 element(s)
  - stories: story 2 depends on ordinal 5, which does not exist
```

### Step 9 — the repair turn

On a validation failure, the agent gets **exactly one** repair turn, resumed in
the same session ([story-machine.ts:197-213](../../packages/orchestrator/src/story-machine.ts#L197-L213)):

```ts
result = await invoke(
  repairPrompt(contract.artifactDir, artifact.file, read.error),
  result.sessionId ?? undefined,   // ← --resume
);
```

The repair prompt ends with: *"Do not redo the work — the rest of what you did
is fine."* Resumed rather than cold, so the agent still has the context of the
work it just did and only rewrites the file.

One retry, not N. A second failure means the agent does not understand the
schema, and a third attempt will not change that.

---

## 1.3 The rework loop

The one cycle in the story machine, at
[story-machine.ts:302-354](../../packages/orchestrator/src/story-machine.ts#L302-L354).

```mermaid
flowchart TB
  R[REVIEW: reviewer opus] --> V{blocking<br/>findings?}
  V -->|none| T[TEST]
  V -->|yes| A{attempt ≥<br/>MAX_REWORK_ATTEMPTS?}
  A -->|yes| B[BLOCKED<br/>Jira comment + PR evidence]
  A -->|no| D["dev --resume &lt;sessionId&gt;<br/>with the blockers"]
  D --> P[publish: commit, push,<br/>same PR]
  P --> R
```

Three design choices here:

**Only `blocking` sends work back.** The reviewer emits four severities —
`blocking`, `major`, `minor`, `nit` — and its prompt says: *"Use it when you can
name the input that breaks it."* Everything else is posted as a PR comment and
does not gate. A reviewer that can block on a nit produces a loop that never
terminates.

**Rework resumes the Dev's own session**, not a cold start. It still knows why it
wrote the code that way. Cheaper and better — though, honestly, unmeasured: cold
rework has never been run as a comparison.

**The PR is reused, not reopened.** `publish()` only creates a PR when
`prNumber === null` ([story-machine.ts:465](../../packages/orchestrator/src/story-machine.ts#L465)),
so rework pushes further commits onto the same pull request. A human reading it
sees the whole conversation.

> **This loop has never fired in a real run.** Every story so far was approved on
> the first review. It is the least-tested logic in the system.

---

## 1.4 The publish step

Called after BUILD, after each rework, and after TEST
([story-machine.ts:446](../../packages/orchestrator/src/story-machine.ts#L446)).
Five things, in order:

1. **Sweep.** `commitAll()` commits anything the agent left uncommitted — and
   records that it had to, via a `git.commit` event with `event: 'swept'`.
2. **Require commits.** No commits since `baseSha` → the step produced no work →
   blocked. An agent that ran successfully and changed nothing is a failure.
3. **Emit the diff shape.** File count and `--stat` into the event log.
4. **Push.** By the orchestrator. The agent has no network tools and no token.
5. **Open or reuse the PR.**

The sweep exists because agents forget to commit. On the M5 run, QA left
uncommitted work on **all four stories** — its prompt never told it to commit.
The prompt was fixed; the sweep stayed, because "the agent forgot" is a failure
mode worth surviving *and* worth counting.

---

## 1.5 Abort and timeout

Both routes call the same `stop()` in
[spawn.ts:200](../../packages/runner/src/spawn.ts#L200):

```
stop(reason)
  → killTree(child, SIGTERM on Windows / SIGINT on POSIX)
  → +10s  killTree(child, SIGKILL)
  → +30s  abandon: destroy pipes, synthesise 'close'
```

`killTree` matters. `child.kill()` signals only the direct child; on Windows,
`claude.exe` spawns its own children which inherit the stdio pipes and keep them
open, so `close` never fires and the runner waits forever. **A 15-minute step
timeout once took 6.6 hours this way** — the abort fired exactly on schedule and
the process simply outlived it. The fix is `taskkill /T /F`, plus the 30-second
abandon as a last resort so one wedged step cannot hold the pipeline open.

On POSIX the stop signal is SIGINT rather than SIGTERM so the turn ends cleanly
and the session stays resumable. Windows has no graceful equivalent.

Abort reaches a step through an `AbortSignal` threaded from the daemon's
`AbortController`, registered in the `RunRegistry` as soon as the run row exists
so the dashboard's abort button has something to act on
([index.ts:117-120](../../packages/orchestrator/src/index.ts#L117-L120)).

---

## 1.6 Who the agents are

[roles.ts](../../packages/agents/src/roles.ts) — the full configuration table:

| Role | Model | maxTurns | allowedTools | Notably denied |
|---|---|---|---|---|
| `ba-decompose` | opus | 40 | Read, Glob, Grep, Write | Bash, Edit, network |
| `ba-refine` | sonnet | 25 | Read, Glob, Grep, Write | Bash, Edit, network |
| `dev` | sonnet | 60 | Read, Edit, Write, Glob, Grep, Bash | network |
| `reviewer` | opus | 30 | Read, Glob, Grep, Bash, Write | **Edit, MultiEdit**, network |
| `qa` | sonnet | 40 | Read, Edit, Write, Glob, Grep, Bash | network |

**Opus for decomposition and review.** Under a subscription this is a
rate-limit decision, not a cost one. Both are the highest-leverage,
least-recoverable judgments in the pipeline: a wrong backlog wastes every
downstream turn, and a review that misses a defect ships it.

**The Reviewer has `Write` but not `Edit`.** It needs `Write` to produce
`review.json`. Denying `Edit` and `MultiEdit` means it cannot modify the code it
is reviewing. A reviewer that can fix its own finding is not a reviewer.

**No role has `WebFetch` or `WebSearch`.** An agent that reaches the internet
mid-build makes the run unreproducible.

**No role may push.** `allowPush: false` for all five. Agents produce commits;
the orchestrator publishes.

Each role also gets a `--append-system-prompt-file` from
`packages/agents/prompts/`, and every agent reads `CLAUDE.md` — the context pack
written into the worktree, which Claude Code loads automatically.

---

## 1.7 The context pack

[context-pack.ts](../../packages/agents/src/context-pack.ts) builds the
"common source of truth" layer: what an agent should know before touching a
line of the repo. Written as `CLAUDE.md` into the worktree root; the target repo
gitignores that filename so it never reaches a PR diff.

Contents:

- Which repo this is, which branch, what it was created from
- A commands table — test, typecheck, install — with the line
  *"The test command is the single source of truth for whether your change works."*
- A shallow repo map, 2 levels deep, capped at 60 entries
- `entryPoints` from the target contract
- `CONVENTIONS.md` from the target repo, truncated at 8000 chars
- Protected paths

Kept small deliberately. A tight repo map beats letting the agent grep blindly,
but an enormous context pack is just an expensive way to bury the three facts
that matter.

**Gap:** `precedingStories` — telling the Dev agent what earlier stories in this
epic already delivered — is implemented
([context-pack.ts:79-88](../../packages/agents/src/context-pack.ts#L79-L88)) but
never passed by the story machine. Agents rediscover merged work by reading the
code.

---

## 1.8 Structured handoffs

Agents hand off through validated JSON, never prose
([schemas.ts](../../packages/agents/src/schemas.ts)).

```mermaid
flowchart LR
  BD[ba-decompose] -->|backlog.json| EM[epic machine]
  EM -->|Jira stories| BR[ba-refine]
  BR -->|story.json<br/>acceptanceCriteria| DEV[dev]
  DEV -->|commits| RV[reviewer]
  RV -->|review.json<br/>findings| DEV
  RV -->|approve| QA[qa]
  QA -->|test-report.json| VER[orchestrator VERIFY]
```

Four schemas, each with a validation rule that exists because of a specific
failure mode:

**`BacklogSchema`** — beyond field types, a `superRefine` rejects duplicate
ordinals, self-dependencies, dangling dependencies, and **dependency cycles**
([schemas.ts:123-148](../../packages/agents/src/schemas.ts#L123-L148)). A cycle
would deadlock sequential dispatch. Catching it at validation time turns a hang
into a repair turn.

**`StorySchema`** — requires `amended: boolean` and forces the BA to state
`openQuestions` and `outOfScope` explicitly. `outOfScope` is then fed to the
reviewer with *"do not report these as gaps"*, so a deliberate omission is not
re-litigated downstream.

**`ReviewSchema`** — four severities; only `blocking` gates.

**`TestReportSchema`** — every finding requires `evidence` (*"the actual command
and output"*) and a `confidence`. Anything below `high` is posted as an
**unverified observation**, not a fact
([schemas.ts:85-96](../../packages/agents/src/schemas.ts#L85-L96)). This follows
Velox's own published observation that AI test reports carry false positives
needing manual verification.

---

## 1.9 What a step costs

Measured across the M3–M5 runs:

| | |
|---|---|
| Per story, wall clock | ~8–9 min |
| Per story, api-equivalent | ~$1.45 |
| Decomposition alone | ~$1 |
| Story success rate | 71% (5/7 finished) |
| Rework rate | **0%** |
| BA amendment rate | **75%** |
| Policy denials | 3 |

The two numbers worth staring at: a 0% rework rate over seven stories means the
reviewer never blocked, which is either a well-behaved Dev agent or a reviewer
that is too permissive — and there is not yet enough data to say which. A 75% BA
amendment rate means the epic text and the code disagreed three times out of
four, which is the strongest argument in the whole system for keeping a refine
step before build.

---

## See also

- [policy-and-safety.md](./policy-and-safety.md) — the hook bridge and PreToolUse policy in full
- [state-and-events.md](./state-and-events.md) — where every event from this loop lands
- [configuration.md](./configuration.md) — the knobs: timeouts, turn caps, quotas
