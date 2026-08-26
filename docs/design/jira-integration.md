# 2. The Jira connection

Everything about how AutoSDLC talks to Jira Cloud: credentials, the REST client,
the document format, transitions, and epic→story parenting.

---

## 2.1 Where the configuration lives

Two files, deliberately separate.

### `.env` — the credentials

```ini
JIRA_BASE_URL=https://your-site.atlassian.net
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=<from id.atlassian.com/manage-profile/security/api-tokens>
```

Gitignored. `npm test` includes a scan
([no-secrets.test.ts](../../packages/core/test/no-secrets.test.ts)) that fails
if a credential ever reaches a tracked file — added after a real incident where
a token was pasted into the tracked `.env.example` in a public repo.

Loaded by `loadEnvFile()` using Node's built-in `process.loadEnvFile()`, so
there is no `dotenv` dependency
([config.ts:84-89](../../packages/core/src/config.ts#L84-L89)).

> The loader is shared by `loadConfig()` and `isConfigured()` because they once
> disagreed: `isConfigured()` inspected variables that only existed *after*
> `loadConfig()` had run, so the daemon refused to start with a perfectly good
> `.env` on disk.

**Notably absent from `.env`: which Jira projects to poll.** That comes from the
registry, so onboarding a new customer never means editing credentials
([config.ts:13-15](../../packages/core/src/config.ts#L13-L15)).

### `autosdlc.projects.json` — the routing

```jsonc
{ "projects": [
  { "jiraProject": "ASD", "label": "AutoSDLC demo target",
    "path": "./demo-app", "owner": "trananhvi", "repo": "expense-api",
    "baseBranch": "main", "enabled": true, "demoBaseline": "autosdlc-baseline" }
]}
```

Gitignored (machine-specific paths); `autosdlc.projects.json.example` is
tracked.

**The issue key carries the routing.** `BOOK-3` → the bookstore repo, `LOGIN-14`
→ the login page. The orchestrator is never told which customer it is working
for; it reads the prefix
([projects.ts:94-98](../../packages/core/src/projects.ts#L94-L98)):

```ts
export function resolveProject(registry, issueKey) {
  const key = projectKeyOf(issueKey);        // "BOOK-3" → "BOOK"
  return registry.projects.find((p) => p.jiraProject === key) ?? null;
}
```

Duplicate project keys are rejected at load time — two repos claiming the same
key would make routing ambiguous
([projects.ts:70-79](../../packages/core/src/projects.ts#L70-L79)).

Returns `null` rather than throwing: an unknown key usually means a project
nobody registered, which is a warning in the poller, not a crash.

---

## 2.2 The client

[`JiraClient`](../../packages/connectors/src/jira/client.ts) — a thin, typed
wrapper over Jira Cloud **REST API v3**. Deliberately small: only the calls the
orchestrator makes, each shaped so a caller cannot forget an ADF conversion or a
required header.

**Auth** is HTTP Basic with `email:apiToken` base64-encoded — the standard Jira
Cloud scheme. Built once in the constructor.

**Transport** is `fetch`, injectable for tests
(`options.fetch ?? fetch`). Every response body is read as text first, then
JSON-parsed opportunistically, so a non-JSON error page is reported verbatim
instead of throwing a confusing parse error
([client.ts:104-112](../../packages/connectors/src/jira/client.ts#L104-L112)).

**`JiraError`** carries status, method, path and a summarised body, and knows
whether it is worth retrying:

```ts
get retryable(): boolean {
  return this.status === 429 || this.status >= 500;
}
```

429 and 5xx are worth another attempt; a 4xx means we asked for the wrong thing
and asking again will not help.

### Every call the system makes

| Method | Endpoint | Used by |
|---|---|---|
| `myself()` | `GET /rest/api/3/myself` | `jira:ping` — cheapest possible auth check |
| `project(key)` | `GET /rest/api/3/project/{key}` | `jira:ping` |
| `getIssue(key)` | `GET /rest/api/3/issue/{key}?fields=…` | Both machines, every `moveTo` |
| `search(jql)` | `GET /rest/api/3/search/jql` | The poller, `children()` |
| `createIssues([])` | `POST /rest/api/3/issue/bulk` | Epic machine — creates the backlog |
| `addComment(key, adf)` | `POST /rest/api/3/issue/{key}/comment` | Every phase transition of note |
| `setLabels(key, add, rm)` | `PUT /rest/api/3/issue/{key}` | `reset-demo` |
| `transitions(key)` | `GET /rest/api/3/issue/{key}/transitions` | Every `moveTo` |
| `doTransition(key, id)` | `POST /rest/api/3/issue/{key}/transitions` | Every `moveTo` |
| `deleteIssue(key)` | `DELETE /rest/api/3/issue/{key}` | `reset-demo` only |
| `projectStatuses()` | `GET /rest/api/3/project/{key}/statuses` | Daemon startup, status planning |

Two notes on the search endpoint. It uses **`/search/jql`** with
`nextPageToken`, not the older `startAt` form, which is deprecated on Jira
Cloud. And `DEFAULT_FIELDS` is explicit — requesting all fields on every poll
is a meaningful amount of wasted bandwidth every 30 seconds.

`setDescription()` exists on the client and the `TicketSource` interface but is
currently called by nothing. AutoSDLC comments rather than rewriting the human's
text.

---

## 2.3 ADF — Atlassian Document Format

REST v3 does not take Markdown. Descriptions and comments are a nested JSON
document tree. [`adf.ts`](../../packages/connectors/src/jira/adf.ts) is a small
builder:

```ts
adf.doc(
  adf.panel('success', adf.p(adf.strong('AutoSDLC finished this story. '),
                             adf.link('PR #12', prUrl))),
  adf.bullets([
    `Review: approve (3 findings)`,
    `QA: pass — 43 passed, 0 failed`,
    `Independent verification run: green`,
  ]),
  adf.p('Run ', adf.code('story_m9x2_a1b2')),
)
```

Every builder is **null-guarded** and `doc()` filters nulls, which is what makes
conditional composition read cleanly:

```ts
story.amended && story.amendmentReason ? adf.p(story.amendmentReason) : null,
story.openQuestions.length > 0 ? adf.heading(3, 'Open questions') : null,
```

Without that, every optional section needs a spread-and-conditional and the
comment builders become unreadable.

`toPlainText()` walks the tree in the other direction — Jira gives us ADF
descriptions, and agents need prose. That conversion happens once, in
`toTicket()`, so nothing downstream of the connector ever sees an ADF node
([ticket-source.ts:108-130](../../packages/connectors/src/ticket-source.ts#L108-L130)).

### What AutoSDLC posts, and when

| Moment | Panel | Content |
|---|---|---|
| Epic decomposed | info / warning | Dispatch order with keys and sizes, open questions, out of scope, assumptions |
| Story refined | info / warning | Acceptance criteria, amendment reason if amended, open questions |
| Story done | success / error | PR link, review verdict, QA counts, independent verification result |
| Epic done | success / warning | Per-story outcome list |
| Blocked | warning | The reason, plus the PR link if there is evidence to read |

The panel type shifts to `warning` whenever there are open questions — so a
decomposition that the BA was unsure about looks different at a glance from one
it was confident in.

---

## 2.4 Transitions

Jira has **no "set status" call**. You fetch the transitions legal from the
issue's *current* status and POST one by id — and those ids differ per project
and per workflow, so they can never be configured
([transitions.ts:30-43](../../packages/connectors/src/jira/transitions.ts#L30-L43)):

```ts
export async function moveTo(client, issueKey, target): Promise<boolean> {
  const issue = await client.getIssue(issueKey, ['status']);
  if (norm(issue.fields.status.name) === norm(target)) return false;  // idempotent

  const { transitions } = await client.transitions(issueKey);
  const match = transitions.find((t) => norm(t.to.name) === norm(target));
  if (!match) throw new TransitionError(issueKey, target, transitions.map((t) => t.to.name));

  await client.doTransition(issueKey, match.id);
  return true;
}
```

Two properties matter:

**Matching is on `to.name`, not transition name.** The transition might be
called "Start review"; what we care about is that it lands in `In Review`.

**Returning `false` when already there makes it idempotent** — safe to re-run
on resume after a crash.

`TransitionError` names the distinction that actually confuses people:

> Cannot move ASD-11 to "In Test". Reachable from its current status: In
> Progress, Done. **If the status exists but is not listed, it is not wired into
> the project workflow yet.**

That is the single most common Jira setup failure, and the error says so rather
than making you infer it.

### Status planning and degradation

The logical workflow wants ten statuses. Most boards do not have them, and
Jira's REST API **cannot** wire statuses into a team-managed workflow — that
step is UI-only.

So the status map is data with ordered fallbacks, coarsest last
([transitions.ts:88-99](../../packages/connectors/src/jira/transitions.ts#L88-L99)):

| State | Wants | Falls back to |
|---|---|---|
| INTAKE | `Ready for AI` | `To Do` |
| DECOMPOSE | `Decomposing` | `In Progress` |
| REFINE | `Refining` | `In Progress` |
| REVIEW | `In Review` | `In Progress` |
| TEST | `In Test` | `In Review` → `In Progress` |
| NEEDS_HUMAN | `Blocked` | `To Do` |
| DISPATCH / BUILD | `In Progress` | — |
| DONE / EPIC_DONE | `Done` | — |

Every list ends in a status Jira always has, so `planStatuses()` always produces
a runnable map. It also reports what it had to merge:

```ts
{ map, degraded: [{ state: 'TEST', wanted: 'In Test', using: 'In Progress' }], missing: [...] }
```

The daemon computes this **at startup, per project**, and warns
([index.ts:66-76](../../packages/orchestrator/src/index.ts#L66-L76)) — so a
board that cannot express the workflow fails loudly at boot rather than at the
first transition halfway through a run.

**What degradation costs you:** nothing functional. The system still runs and
still reports what it merged. What you lose is seeing *which agent holds a card*
on the board, which is the demo's best visual.

---

## 2.5 Epic → story parenting

Team-managed Jira projects link a story to its epic through **`fields.parent`**,
not the classic "Epic Link" custom field
([client.ts:63-65](../../packages/connectors/src/jira/client.ts#L63-L65)):

```ts
...(issue.parentKey ? { parent: { key: issue.parentKey } } : {}),
```

Creation uses `POST /issue/bulk` — one request for a whole backlog, so a
decomposition lands atomically rather than leaving half a backlog behind if the
network drops mid-loop. Bulk errors are checked explicitly and thrown
([ticket-source.ts:88-92](../../packages/connectors/src/ticket-source.ts#L88-L92)).

Children are read back with `parent = {key} ORDER BY created ASC` — creation
order, which is dispatch order.

---

## 2.6 The TicketSource seam

The machines never touch `JiraClient`. They depend on the
[`TicketSource`](../../packages/connectors/src/ticket-source.ts) interface —
eleven methods, narrow on purpose:

```ts
interface TicketSource {
  findTriggered(jql): Promise<Ticket[]>;
  get(key): Promise<Ticket>;
  children(parentKey): Promise<Ticket[]>;
  comment(key, adf): Promise<void>;
  setDescription(key, adf): Promise<void>;
  moveTo(key, status): Promise<boolean>;
  createChildren(parentKey, projectKey, stories): Promise<string[]>;
  addLabel / removeLabel / deleteIssue
}
```

`Ticket` is flat and Jira-agnostic: key, summary, plain-text description,
status, issueType, labels, parentKey, updated. No ADF, no custom fields, no
`fields.` nesting.

**`FakeTicketSource`** is an in-memory implementation with just enough JQL to
answer the trigger query — `labels =`, `status =`, `issuetype =`,
`project IN (...)` joined by AND. It exists so the state machines can be
exercised exhaustively without a Jira site, a network, or a rate limit.

One detail worth copying: an unrecognised JQL clause **throws** rather than
being ignored ([ticket-source.ts:261-262](../../packages/connectors/src/ticket-source.ts#L261-L262)).
A fake that silently widens its match when it does not understand a filter is a
fake that passes tests the real system would fail.

> The fake is fully built. The integration tests it was built for are the
> largest untested gap in the system — see [DESIGN.md §10](../DESIGN.md#10-what-is-not-built).

---

## 2.7 Verifying the connection

```bash
npm run cli -- jira:ping
```

Checks auth (`myself`), reads the project, lists its statuses, prints the
`StatusPlan` including anything degraded, and prints the trigger JQL with a live
match count. When the workflow is fully wired it prints **"workflow complete"**.

Common failures:

| Symptom | Cause |
|---|---|
| 401 | Token revoked, or `JIRA_EMAIL` is not the token's owner |
| 404 on project | Wrong project key, or the account cannot see that project |
| `Cannot move X to "In Test"` | Status exists but is not wired into the workflow (Space settings → Work types → Workflow) |
| Trigger matches 0 | See [trigger-and-polling.md](./trigger-and-polling.md) |

---

## See also

- [trigger-and-polling.md](./trigger-and-polling.md) — how the JQL is built and how epics are claimed
- [configuration.md](./configuration.md) — every Jira-related setting
