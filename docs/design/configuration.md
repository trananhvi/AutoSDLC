# 6. Configuration reference

Every setting, which file it lives in, its default, and what breaks without it.

---

## 6.1 The four files, and why they are separate

```mermaid
flowchart TB
  subgraph AutoSDLC repo
    env[".env<br/><i>who am I?</i><br/>gitignored"]
    reg["autosdlc.projects.json<br/><i>where does work go?</i><br/>gitignored"]
    prompts["packages/agents/prompts/*.md<br/><i>who are the agents?</i><br/>tracked"]
  end
  subgraph "Target repo (customer's)"
    tgt["autosdlc.target.json<br/><i>how is this built?</i><br/>tracked THERE"]
    conv["CONVENTIONS.md<br/><i>house style</i>"]
  end

  env --> D[Daemon]
  reg --> D
  prompts --> D
  D -->|reads at run time| tgt
  D -->|into the context pack| conv
```

The separation is not tidiness. Each file changes for a different reason and has
a different owner:

- `.env` changes when **credentials rotate**. Never checked in.
- `autosdlc.projects.json` changes when you **onboard a customer**. Machine-specific
  paths, so gitignored; `.example` is tracked.
- `autosdlc.target.json` changes when the **target repo's build changes** — and it
  lives *in that repo*, so customer 1's .NET login page and customer 2's Node
  bookstore each describe themselves and the orchestrator never learns the
  difference.
- Prompts change when **agent behaviour needs to change**. Tracked and reviewed
  like code, because they are.

Note what is deliberately **not** in `.env`: which Jira projects to poll. That
lives in the registry, so onboarding a customer never means touching credentials
([config.ts:13-15](../../packages/core/src/config.ts#L13-L15)).

---

## 6.2 `.env`

Copy from `.env.example`. **Never fill in `.env.example`** — it is tracked, and
in a public repo that leaks. `npm test` includes
[no-secrets.test.ts](../../packages/core/test/no-secrets.test.ts), which fails
if a credential reaches a tracked file. It exists because this happened.

Loaded once via Node's built-in `process.loadEnvFile()` — no `dotenv`
dependency. Validated with Zod
([config.ts:9-64](../../packages/core/src/config.ts#L9-L64)); a bad value fails
at startup with the field path, not at first use.

### Jira

| Variable | Required | Default | Notes |
|---|---|---|---|
| `JIRA_BASE_URL` | ✅ | — | Must parse as a URL. Trailing slashes stripped. |
| `JIRA_EMAIL` | ✅ | — | Must be the token owner, or you get a confusing 401 |
| `JIRA_API_TOKEN` | ✅ | — | id.atlassian.com → Security → API tokens |

### Trigger

| Variable | Default | Notes |
|---|---|---|
| `TRIGGER_LABEL` | `autosdlc` | |
| `TRIGGER_STATUS` | `Ready for AI` | **Fallback only.** The per-project `StatusPlan` computed at startup wins. |
| `TRIGGER_MODE` | `and` | `and` requires label **and** status |
| `POLL_INTERVAL_MS` | `30000` | Minimum 5000, enforced by the schema |

### GitHub and git

| Variable | Required | Default | Notes |
|---|---|---|---|
| `GITHUB_TOKEN` | For PRs | — | Optional in the schema: the daemon boots without it for `--decompose-only` |
| `GIT_REMOTE` | | `origin` | |

Owner and repo are **not** here — they are per-project in the registry, so one
token serves several repositories.

### Server

| Variable | Default |
|---|---|
| `PORT` | `4319` |
| `LOG_LEVEL` | `info` (`debug` \| `info` \| `warn` \| `error`) |

### Governance

Rate limits, not dollars. Running on a subscription rather than an API key
changes what governance means: the constraint is a rolling window, not a bill.
There is no cost cap anywhere in this system.

| Variable | Default | Range | What it does |
|---|---|---|---|
| `MAX_STORIES_PER_EPIC` | `8` | 1–20 | A backlog above this **blocks the epic** — "this epic is probably too large" |
| `MAX_REWORK_ATTEMPTS` | `2` | 0–5 | Review→build cycles before blocking |
| `MAX_STEPS_PER_DAY` | `120` | ≥1 | Rolling 24h quota, counted from the `steps` table |
| `STEP_TIMEOUT_MS` | `900000` | ≥30000 | 15 min wall clock per agent step |
| `BACKLOG_REVIEW_WINDOW_MS` | `0` | ≥0 | >0 pauses after decomposition so a human can inspect |
| `AUTO_MERGE` | `true` | | Accepts `0/false/no/off` as false |

Three of these deserve explanation.

**`MAX_STORIES_PER_EPIC` blocks rather than truncates**
([epic-machine.ts:238-243](../../packages/orchestrator/src/epic-machine.ts#L238-L243)).
Silently dropping stories 9–12 would produce an epic that reports success while
having built two thirds of the feature.

**`BACKLOG_REVIEW_WINDOW_MS` is the cheapest intervention point in the system.**
An epic decomposed wrong wastes every downstream turn, and at that moment
nothing has been built yet. Set it to `600000` and you get ten minutes to read
the backlog comment in Jira before any code is written. The abort signal
interrupts the wait.

**`AUTO_MERGE=false` is supported and has a real consequence**: the next story
branches from a `main` that never received the previous story's work. Sequential
dispatch stops meaning anything. Documented rather than prevented.

### Not set, deliberately

```ini
# ANTHROPIC_API_KEY=
```

Agents run on your Claude subscription. Config never reads it, the runner strips
it from child processes, `--bare` is refused, and the dashboard shows whether
one is present. See [policy-and-safety.md](./policy-and-safety.md#the-subscription-guarantee).

### Not in `.env` at all

| Setting | Where it actually lives |
|---|---|
| Which projects to poll | `autosdlc.projects.json` |
| Agent models (opus/sonnet) | [roles.ts](../../packages/agents/src/roles.ts) — code |
| Per-role tool scoping | `roles.ts` — code |
| Per-role turn caps | `roles.ts` — code |
| Test / install commands | The target repo's `autosdlc.target.json` |
| `CLAUDE_BIN` | Optional env override, read directly by [claude-bin.ts](../../packages/runner/src/claude-bin.ts) |

Role configuration is code rather than config on purpose. Changing which model
reviews code, or giving the Reviewer an `Edit` tool, is a change to the system's
safety properties. It should go through a diff and a test run, not an env var.

---

## 6.3 `autosdlc.projects.json`

```jsonc
{ "projects": [
  { "jiraProject": "ASD",              // uppercase; matched against the issue-key prefix
    "label": "AutoSDLC demo target",   // shown in the dashboard
    "path": "./demo-app",              // local clone, absolute or relative to the repo root
    "owner": "trananhvi",              // GitHub
    "repo": "expense-api",
    "baseBranch": "main",
    "enabled": true,                   // false = documented but never polled
    "demoBaseline": "autosdlc-baseline" // tag reset-demo --git rolls main back to
  }
]}
```

Validation at load ([projects.ts:50-82](../../packages/core/src/projects.ts#L50-L82)):

- `jiraProject` must match `/^[A-Z][A-Z0-9_]*$/`
- At least one project
- **Duplicate project keys are rejected** — two repos claiming one key would make
  routing ambiguous

Health-checked by `npm run cli -- projects`: path exists, is a directory,
contains `.git`. Exits non-zero if an enabled project is unusable.

### Multi-project routing

The issue key is the router. `BOOK-3` → bookstore, `LOGIN-14` → login page. No
per-run configuration, no "current project" state:

```ts
resolveProject(registry, 'BOOK-3')   // → the BOOK entry, or null
```

One poll covers every enabled project via `project IN (ASD, BOOK, LOGIN)`.

---

## 6.4 `autosdlc.target.json` — in the target repo

The contract a repository must satisfy to be an AutoSDLC target. **Every field
has a Node-shaped default**, so a repo following common conventions needs no
file at all ([target.ts](../../packages/core/src/target.ts)).

| Field | Default | Purpose |
|---|---|---|
| `testCommand` | `npm test` | **The QA agent's only ground truth, and the merge gate.** Must exit non-zero on failure. |
| `installCommand` | `npm install` | Run once per fresh worktree. `null` for repos needing none. |
| `typecheckCommand` | `null` | Shown to agents in the context pack. **Not run as a gate.** |
| `conventionsFile` | `CONVENTIONS.md` | Inlined into the context pack, truncated at 8000 chars |
| `branchPrefix` | `auto/` | `auto/ASD-11`. Also what `reset-demo` uses to find its own branches. |
| `artifactDir` | `.autosdlc` | Where agents write structured JSON. **Must be gitignored.** |
| `entryPoints` | `[]` | "Start here" hints in the context pack |
| `protectedPaths` | `[]` | Enforced by PreToolUse policy, for both write tools and Bash |

The demo target:

```json
{ "testCommand": "npm test", "installCommand": "npm install",
  "typecheckCommand": "npm run typecheck", "conventionsFile": "CONVENTIONS.md",
  "branchPrefix": "auto/", "artifactDir": ".autosdlc",
  "entryPoints": ["src/app.ts", "src/routes/expenses.ts", "src/store.ts"],
  "protectedPaths": ["autosdlc.target.json", "CONVENTIONS.md", ".gitattributes"] }
```

`loadTargetContract()` reports `explicit: false` when it fell back to defaults.
Worth surfacing: a repo that never declared its test command is one `npm test`
away from silently reporting green on a suite that never ran.

Two gaps worth knowing:

- **`typecheckCommand` is advisory.** Declared, shown to agents, never enforced.
  Only `testCommand` gates the merge.
- **`protectedPaths` self-protects.** `autosdlc.target.json` lists itself, so an
  agent cannot edit the file that declares what it may not edit.

---

## 6.5 Prompts

`packages/agents/prompts/{ba-decompose,ba-refine,dev,reviewer,qa}.md`, passed as
`--append-system-prompt-file`. Tracked and reviewed like code.

Two are worth quoting because both were written in response to observed
behaviour:

**`dev.md`** — *"Do not push — the orchestrator publishes your branch."* Without
this the Dev agent tries to push, gets denied, and burns turns arguing with the
policy.

**`qa.md`** — the commit instruction. On the M5 run, QA left uncommitted work on
**all four stories**; its prompt had never told it to commit. The orchestrator's
sweep caught it, but a prompt fix is cheaper than a sweep.

Every agent also reads `CLAUDE.md` — the context pack written into the worktree,
which Claude Code loads automatically. That is generated per run, not
configured.

---

## 6.6 Runtime paths

Derived, not configured ([config.ts:122-128](../../packages/core/src/config.ts#L122-L128)):

| Path | Contents | Gitignored |
|---|---|---|
| `data/autosdlc.db` | SQLite: runs, steps, events, artifacts, cursors | ✅ |
| `data/events/<rootRunId>.jsonl` | Append-only event log — the replay source of truth | ✅ |
| `data/backlogs/<runId>.json` | Preserved backlogs, saved before the worktree dies | ✅ |
| `workspaces/<PROJECT>/<runId>/` | Per-run git worktrees | ✅ |
| `runtime/<runId>/<stepId>.settings.json` | Per-step hook settings — **outside the worktree** | ✅ |

`runtime/` being outside `workspaces/` is a safety property, not a layout
preference: a settings file inside the worktree would be visible to the Dev
agent, editable by it, and would land in the PR diff.

---

## 6.7 Verifying it all

```bash
npm run cli -- health      # storage, config, anthropicApiKeyPresent must be false
npm run cli -- projects    # each target repo reachable and git-clean
npm run cli -- jira:ping   # auth, statuses, the trigger query and its match count
```

Common configuration failures:

| Symptom | Cause |
|---|---|
| `Invalid configuration` at startup | A required `.env` field is missing — the message names the field path |
| Daemon refuses to start with a valid `.env` | Fixed: `isConfigured()` now loads `.env` first |
| `No registry entry for X` | Project missing from `autosdlc.projects.json`, or `enabled: false` |
| `not a git repository` | `path` points at the wrong directory |
| Poller matches nothing | See [trigger-and-polling.md §4.7](./trigger-and-polling.md#47-when-nothing-happens) |
| Tests pass but nothing was tested | Target repo has no `autosdlc.target.json` and `npm test` is a no-op |

---

## See also

- [jira-integration.md](./jira-integration.md#21-where-the-configuration-lives)
- [github-integration.md](./github-integration.md#31-where-the-configuration-lives)
