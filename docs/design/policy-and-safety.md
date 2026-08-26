# 8. Policy and safety

The hook bridge, the PreToolUse policy, tool scoping, and the guarantee that no
API key is ever billed.

---

## 8.1 Four layers, honestly ranked

In decreasing order of how much each actually holds:

| # | Layer | Holds because |
|---|---|---|
| 1 | **Tool scoping** (`--allowedTools`) | The tool is not in the agent's list. There is nothing to bypass. |
| 2 | **The disposable worktree** | The agent's filesystem view genuinely does not contain the main checkout. |
| 3 | **Server-side branch protection** | Enforced by GitHub, not by us. Holds even if all our code is wrong. |
| 4 | **The PreToolUse denylist** | Pattern-matching on shell strings. **A tripwire, not a sandbox.** |

Layer 4 is stated last and stated plainly because it is the one that looks
strongest and is weakest. It cannot be complete — shell is too expressive.

Its real value is not prevention, it is **observation**. The `tool.denied` event
stream is how we learned the Dev agent tries to merge its own work and tries to
push — behaviour no amount of reading the prompt would have revealed.

---

## 8.2 The hook bridge

```mermaid
sequenceDiagram
  participant CC as claude -p
  participant HK as node scripts/hook.js
  participant HS as Hook server (127.0.0.1:PORT)
  participant P as evaluateToolUse
  participant EB as EventBus

  CC->>HK: PreToolUse payload on stdin
  HK->>HS: POST /hook {payload, runId, stepId}
  HS->>P: {toolName, toolInput} + PolicyContext
  P-->>HS: {allow} or {allow:false, rule, reason}
  HS->>EB: tool.pre  /  tool.denied
  HS-->>HK: {} or hookSpecificOutput
  HK-->>CC: echo to stdout
  Note over CC: denied → the tool call does not run
```

### `scripts/hook.js` is a pipe, not a policy

Plain dependency-free JS, no TypeScript loader, because Claude Code spawns it
**once per tool call** — its startup cost is paid on every single tool use. All
policy lives in the orchestrator, in one testable place.

**It fails closed** ([hook.js:34-52](../../scripts/hook.js#L34-L52)):

```js
if (response === undefined) {
  if (isPreToolUse) blockWith('AutoSDLC policy server is unreachable; blocking as a precaution.');
}
```

The server is in-process with the runner and on loopback, so unreachable means
something is genuinely broken. Failing open would silently disable every safety
rule at exactly the moment we can no longer observe what is happening.

One retry, then block. A single transient loopback failure should not fail a
step; two means it is not transient.

### The deny response shape

```json
{ "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "…"
} }
```

**Only a denial produces output.** Staying silent on allow is deliberate
([hook-server.ts:117-133](../../packages/runner/src/hook-server.ts#L117-L133)):
returning `"allow"` would override the agent's own `--allowedTools` scoping and
quietly widen what it can do. The strongest layer must not be undermined by the
weakest.

The reason text is written **to be read by the agent**, and tells it what to do
instead:

> *"Agents commit; the orchestrator pushes and opens the pull request. Commit
> your work locally and finish — the branch will be published for you."*

A bare "denied" wastes turns while the agent retries variations.

### The `tool_response` field

The documented `PostToolUse` field is `tool_output`. The payload that actually
arrives uses **`tool_response`**. Both are accepted:

```ts
output: truncate(payload.tool_response ?? payload.tool_output, 2000),
```

Before this, every `tool.post` event carried an empty output. The feed looked
plausible and showed nothing.

---

## 8.3 The policy rules

[`evaluateToolUse()`](../../packages/runner/src/policy.ts#L271) is the single
entry point. A **denylist**, not an allowlist — `--allowedTools` already does
the allowlisting, and a second allowlist would mean two places to update.

Bash commands are first split into the individual commands they actually run
([policy.ts:49-54](../../packages/runner/src/policy.ts#L49-L54)):

```ts
command.split(/\r?\n|&&|\|\||[;|]/g)
```

Then every segment is checked against every rule. `git status && git push origin
main` is two segments, and the second is denied.

| Rule | Denies |
|---|---|
| `claude.bare` | A nested `claude --bare` — it would authenticate with an API key |
| `git.push.disabled` | **All pushes.** `allowPush` is false for every role. |
| `git.push.force` | Force-push, if pushing were ever enabled |
| `git.push.protected-branch` | Pushes to `main`/`master`/the base branch, including `HEAD:main` and `+main` |
| `fs.recursive-delete` | `rm -r` with a target outside the worktree, or with no target |
| `git.reset.hard` | Discards work the orchestrator may not have recorded |
| `pr.merge.unverified` | `gh pr merge`, `git merge`, `pulls/N/merge` without a recorded green test run |
| `fs.write-outside-worktree` | Any write target outside the run's worktree |
| `fs.protected-path` | Any write to a path the target repo declared protected |

**Denying `git push` outright is stronger than policing which branch it
targets**, and costs the agent nothing: its job is to produce commits. With this
off, no argument about refspecs or remotes can reach the network.

### The hole that Bash walked through

The first version of this policy checked only the write tools. A live run walked
straight through it:

```bash
printf 'Test line.' >> CONVENTIONS.md
```

`CONVENTIONS.md` is a protected path. `Write` would have been denied. `Bash` was
not checked.

The fix was structural: **one function judges every write target**, shared by
the write tools and by Bash
([policy.ts:174-207](../../packages/runner/src/policy.ts#L174-L207)):

```ts
function checkPathTarget(raw: string, ctx: PolicyContext, via: string): PolicyDecision | null
```

Bash targets are extracted two ways:

- **`redirectTargets()`** — `> f`, `>> f`, `2> f`; excludes `>&1` descriptor
  duplication and `/dev/null` / `nul`
- **`inPlaceTargets()`** — `tee`, `sed -i`, `mv`, `cp`, `truncate`, `dd of=`

The comment in the source states the principle:

> *Any rule that exists for `Write` and not for `Bash` is not a rule.*

This is also the clearest illustration of why layer 4 is a tripwire.
`redirectTargets` handles the redirect forms someone thought of. It does not
handle a Python one-liner, a heredoc into an unusual path, or a `find -exec`.
Completeness is not achievable here; observation is.

---

## 8.4 Tool scoping — the layer that works

| Role | Allowed | Denied |
|---|---|---|
| `ba-decompose` | Read, Glob, Grep, Write | Bash, Edit, WebFetch, WebSearch |
| `ba-refine` | Read, Glob, Grep, Write | Bash, Edit, WebFetch, WebSearch |
| `dev` | Read, Edit, Write, Glob, Grep, Bash | WebFetch, WebSearch |
| `reviewer` | Read, Glob, Grep, Bash, Write | **Edit, MultiEdit**, WebFetch, WebSearch |
| `qa` | Read, Edit, Write, Glob, Grep, Bash | WebFetch, WebSearch |

**The Reviewer has `Write` but not `Edit`.** It needs `Write` for `review.json`.
Denying `Edit`/`MultiEdit` means it cannot modify the code it is reviewing. *A
reviewer that can change the code under review is not a reviewer.*

**No role has network tools.** An agent that reaches the internet mid-build
makes the run unreproducible — you cannot re-run it and get the same result,
which destroys the value of the whole event log.

**The BAs have no Bash.** They read and they write JSON. Nothing else.

This is the layer that actually holds because there is no bypass: the tool is
not in the list.

---

## 8.5 The worktree boundary

Each run gets `workspaces/<PROJECT>/<runId>/`, a git worktree. The agent's
`cwd` is that directory and nothing above it is in its view.

`isInside()` uses `path.relative` and rejects anything starting with `..` or
absolute ([policy.ts:56-59](../../packages/runner/src/policy.ts#L56-L59)) —
correct for symlink-free paths, which is what a fresh worktree is.

The per-step settings file lives in `runtime/<runId>/`, deliberately outside the
worktree, so the Dev agent cannot see it, edit it, or commit it into the PR
diff.

---

## 8.6 The subscription guarantee

Agents run on a Claude subscription. No Anthropic API key is used anywhere, and
five independent mechanisms enforce it.

### 1. Config never reads it

```ts
// Note what is NOT read here: ANTHROPIC_API_KEY. Agents run on the Claude
// subscription via `claude -p`, and the runner strips that variable from the
// child environment. Nothing in this system should know an API key exists.
```
[config.ts:71-73](../../packages/core/src/config.ts#L71-L73)

### 2. Six variables stripped from every child

```ts
export const STRIPPED_ENV_VARS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS',
] as const;
```
[spawn.ts:61-68](../../packages/runner/src/spawn.ts#L61-L68)

Not just the key — every variable that would route inference to a billable
endpoint. A shell configured for Bedrock cannot leak that configuration into an
agent.

### 3. `--bare` refused before a process exists

```ts
export function assertSafeArgs(args: readonly string[]): void {
  if (args.includes('--bare')) throw new Error('Refusing to spawn `claude --bare`: …');
}
```
[spawn.ts:81-88](../../packages/runner/src/spawn.ts#L81-L88)

`--bare` skips OAuth entirely and demands an API key. It is the single flag that
would silently turn this project into a billed one, so it is refused at
`buildArgs` time — before `spawn` is called.

### 4. A nested `claude --bare` is denied by policy

An agent with Bash could try to spawn its own Claude. `checkNestedBare` catches
it ([policy.ts:161-172](../../packages/runner/src/policy.ts#L161-L172)).

### 5. It is visible in the browser

`/api/health` exposes `anthropicApiKeyPresent`, and the dashboard header shows
`API key: none` in green. If it ever reads `PRESENT`, stop the run.

The daemon also warns at startup if the *shell* has one set, even though it is
stripped from children — because a variable you did not expect to be there is
worth knowing about ([index.ts:36-41](../../packages/orchestrator/src/index.ts#L36-L41)).

### Setup, not code

The remaining guarantee is human: `claude logout` then `claude login` with
Pro/Max credentials only, never Console credentials. If Claude Code has Console
credentials available it can fall back to them. Verify with:

```bash
claude -p "say OK" --output-format json     # expect "result":"OK"
```

---

## 8.7 Rate-limit governance

Running on a subscription changes what governance means. The constraint is a
rolling window, not a bill. There is no dollar cap anywhere in this system.

The [`Governor`](../../packages/core/src/governor.ts) does three things:

**Serialise.** One `claude -p` at a time, process-wide, via a promise chain. Not
just per epic — globally, so a stray manual `npm run cli -- story ASD-11` cannot
run concurrently with the daemon and quietly double the burn rate. The chain is
kept alive on rejection, or one failed step would deadlock everything behind it.

**Back off.** `noteRateLimit(delayMs)` holds the *next* step back, capped at 5
minutes. Claude Code does its own backoff within a step; this exists so the
orchestrator stops feeding it new steps while the window is exhausted, instead
of queueing four more agents behind a wall.

**Cap.** `MAX_STEPS_PER_DAY` (default 120) over a rolling 24h window, counted
from the `steps` table — so it survives a restart.

The `system/api_retry` stream message is the signal:

| `error` | Response |
|---|---|
| `rate_limit` | Pause dispatch. The step is `rate_limited`, not failed — wait, do not rework. |
| `authentication_failed` / `oauth_org_not_allowed` / `billing_error` | **Stop the daemon.** Retrying a broken login only burns the window. |

Model choice is part of this: opus only for decomposition and review, sonnet
elsewhere. Under a subscription that is a rate-limit decision, not a cost one.

---

## 8.8 What is deliberately not defended

- **A determined agent can defeat the Bash denylist.** Stated in the README, and
  stated here. The defences that hold are tool scoping, the worktree, and branch
  protection.
- **No resource limits.** No memory cap, no CPU cap, no network namespace. The
  agent runs as your user with your permissions. Containerisation is the obvious
  next step and is not built.
- **`testsGreen` is never true.** Every `runAgent` call passes `false`, so the
  merge rule is currently absolute. The flag exists so the rule expresses the
  actual principle — *an agent may never merge its own unverified work* — rather
  than a blanket prohibition.
- **No secret scanning of agent output.** An agent that read a `.env` in the
  target repo could echo it into a PR comment. The target repos have no secrets;
  a production system would need this.

---

## See also

- [agent-loop.md](./agent-loop.md#12-one-step-end-to-end) — where the hook server fits in a step
- [github-integration.md](./github-integration.md#35-the-merge-gate) — the merge gate the policy enforces
