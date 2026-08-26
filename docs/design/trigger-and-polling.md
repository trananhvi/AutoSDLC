# 4. The trigger — how the app learns there is a new epic

The "ping" between AutoSDLC and Jira. This document covers the whole path: why
polling, how the JQL is built, how an epic is claimed, and every way this
silently does nothing.

---

## 4.1 Polling, not webhooks

Every 30 seconds the daemon runs one JQL search. That is the entire mechanism.

**Why not webhooks:**

| | Webhook | Poll |
|---|---|---|
| Public URL / tunnel | required | none |
| Works offline / on a laptop | no | yes |
| Replayable | no — a missed delivery is gone | yes — next tick sees the same state |
| Testable | needs a fake HTTP callback | call `pollOnce()` |
| Latency | seconds | ≤30s |

The latency difference does not matter. Nobody drags a card and then stares at a
dashboard expecting sub-second response. What does matter is that a laptop that
went to sleep, or a daemon restarted mid-epic, comes back and simply sees the
board's current state — there is no missed-delivery concept to reason about.

The trade-off is honest: this is one Jira API call every 30 seconds forever.
`DEFAULT_FIELDS` is explicit rather than requesting everything, for exactly that
reason.

---

## 4.2 The two conditions

An epic fires when it is **both**:

1. labelled **`autosdlc`**, and
2. in the trigger status — **`Ready for AI`**, or whatever the board degrades to

ANDed by default (`TRIGGER_MODE=and`). Either alone is easy to hit by accident:
a card dragged into the column while you are still drafting it, or a label left
over from a run last week. Two deliberate acts before plan allocation is spent.

`TRIGGER_MODE=or` exists and is supported, but changes the character of the
system — it will pick up anything carrying a stale label.

Only `issuetype = Epic` matches. Stories are dispatched by the epic machine,
never by the poller.

---

## 4.3 How the JQL is built

[`buildTriggerJql()`](../../packages/connectors/src/poller.ts#L29) constructs
the query from the registry, so adding a customer never means editing a query
string.

When every enabled board agrees on a trigger status:

```sql
project IN (ASD) AND status = "Ready for AI" AND issuetype = Epic AND labels = autosdlc
```

When boards disagree — one has a real `Ready for AI` column, another falls back
to `To Do` — it expands into a disjunction so each project is matched against
its own status:

```sql
((project = ASD AND status = "Ready for AI") OR (project = BOOK AND status = "To Do"))
  AND issuetype = Epic AND labels = autosdlc
```

### The `StatusResolver` — and the bug that created it

```ts
export type StatusResolver = (projectKey: string) => string;
```

The daemon supplies it from the per-project `StatusPlan` computed at startup
([index.ts:78-79](../../packages/orchestrator/src/index.ts#L78-L79)):

```ts
const statusFor = (projectKey) => plans.get(projectKey)?.map.INTAKE ?? config.trigger.status;
```

Before this existed, the poller queried the *configured* `TRIGGER_STATUS`
(`Ready for AI`) while every other part of the system fell back to `To Do`
because the board did not have that status.

The failure mode was the worst kind: **the daemon logged healthy, polled
successfully, and matched nothing.** No error anywhere. The query was valid; it
simply described a column that did not exist.

The lesson generalises beyond this project: when a poll query and the rest of a
system derive the same value independently, they will eventually disagree, and
the disagreement will be silent. Derive it once.

---

## 4.4 The poll tick

[`Poller.pollOnce()`](../../packages/connectors/src/poller.ts#L112):

```mermaid
flowchart TB
  T[tick] --> R{already<br/>running?}
  R -->|yes| SKIP[return — no overlap]
  R -->|no| Q[source.findTriggered jql]
  Q --> F[filter: isClaimed key]
  F --> L[for each fresh ticket]
  L --> H[onTriggered ticket]
  H --> E{threw?}
  E -->|yes| LOG[log error, continue<br/>to the next epic]
  E -->|no| L
```

Four properties:

**No overlapping ticks.** A `#running` flag, not a queue. If a poll is slow, the
next tick is skipped rather than stacking.

**Claimed epics are filtered before dispatch.** `isClaimed` is
`store.latestRunForIssue(key) !== null` — if this issue has *any* run recorded,
the poller leaves it alone.

**One bad epic never stops the daemon.** `onTriggered` errors are logged per
ticket and the loop continues. Poll-level errors are logged and the tick returns
empty.

**The timer is `unref`'d**, so it never keeps the process alive on its own.

---

## 4.5 Claiming

There is no lock, no lease, and no claims table. **The status change is the
lock.**

```
Poller matches ASD-6 (labelled + Ready for AI)
  → runEpic() transitions it to `Decomposing`
    → ASD-6 no longer satisfies `status = "Ready for AI"`
      → the next tick does not see it
```

Two independent mechanisms reinforce this:

1. **The DB check** (`isClaimed`) — survives a restart, because runs are
   persisted. A daemon that dies mid-decomposition and restarts will not pick
   the epic up again from the poller.
2. **The `busy` flag** — one epic at a time in this process
   ([index.ts:81, 97-102](../../packages/orchestrator/src/index.ts#L81)). A
   second triggered epic is logged and left for a later tick, not queued.

Why one epic at a time, when the Governor already serialises individual steps?
Because running two epics concurrently would interleave their steps into a
single queue and make both crawl, with no throughput gain — the rate limit is
per-account.

### Resume, not re-run

If an epic *is* re-run — manually via the CLI, or after a crash —
`findExistingBacklog()` looks for a backlog a previous run already produced
([epic-machine.ts:405](../../packages/orchestrator/src/epic-machine.ts#L405)):

- finds a prior epic run for this issue with a `backlog` artifact on disk
- re-validates it against the schema
- **requires the Jira child count to match the backlog exactly**

That last condition is a refusal to guess. A mismatch means somebody edited the
board, and mapping the wrong story to the wrong ordinal would dispatch work
against the wrong ticket.

Without this, re-running an epic decomposes it again — creating a duplicate set
of child stories and paying twice for the most expensive step.

And during dispatch, a story already in `Done` is skipped as `alreadyDone`
([epic-machine.ts:313-325](../../packages/orchestrator/src/epic-machine.ts#L313-L325))
— counted as complete, not as skipped work. Re-dispatching it would redo four
agent steps for work that is already merged, which is the obvious way for a
resume to cost more than the original run.

---

## 4.6 Configuration

| Variable | Default | Effect |
|---|---|---|
| `TRIGGER_LABEL` | `autosdlc` | The label half of the condition |
| `TRIGGER_STATUS` | `Ready for AI` | Fallback only — the per-project `StatusPlan` wins |
| `TRIGGER_MODE` | `and` | `and` \| `or` |
| `POLL_INTERVAL_MS` | `30000` | Minimum enforced: 5000 |

The 5-second floor is a schema constraint
([config.ts:22](../../packages/core/src/config.ts#L22)) — a tighter loop would
be rude to Jira and buys nothing.

Which projects are polled comes from `autosdlc.projects.json`, filtered to
`enabled: true`. A disabled project stays documented but is never polled.

---

## 4.7 When nothing happens

This is the failure mode the system is most prone to, because everything looks
healthy. Diagnose in this order:

```bash
npm run cli -- jira:ping
```

It prints the exact JQL the poller uses **and how many issues it currently
matches**. That one number resolves most cases immediately.

| Match count | Meaning |
|---|---|
| 0 | The board state does not satisfy the query — check both conditions on the card |
| ≥1, nothing runs | The epic is claimed: a run already exists for it |

Then, in order of frequency:

1. **Only one condition is met.** The label is set but the card is in `To Do`,
   or it is in the right column with no label. The dashboard's empty state
   prints the live JQL for exactly this reason
   ([App.tsx:76](../../packages/web/src/App.tsx#L76)).
2. **The issue type is not Epic.** Sub-tasks and stories never match.
3. **The project is not in the registry**, or is `enabled: false`. The poller
   logs `no registry entry for this project; ignoring`.
4. **The epic already has a run.** Any run, including a failed one. To re-run it
   deliberately, use the CLI: `npm run cli -- epic ASD-6`.
5. **The trigger status does not exist on the board** and the resolver picked a
   different one than you expect. `jira:ping` prints the resolved plan.
6. **The daemon is busy** with another epic. The log says so.

The daemon also prints the JQL once at startup
([poller.ts:96-99](../../packages/connectors/src/poller.ts#L96-L99)), and the
dashboard header exposes it via `/api/health`.

---

## See also

- [jira-integration.md](./jira-integration.md#24-transitions) — status planning and degradation
- [dashboard.md](./dashboard.md) — where the live JQL and match state are surfaced
