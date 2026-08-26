# AutoSDLC

A Velox-style agentic SDLC orchestrator. You drop an epic into Jira; four agents
decompose it, build each story, review it, test it, and merge it — unattended.

Agents run on your **Claude subscription** via `claude -p`. No Anthropic API key
is used anywhere, and the runner actively prevents one being used.

**[docs/DESIGN.md](./docs/DESIGN.md)** is the architecture: how the agent loop
works, how Jira and GitHub connect, where every configuration lives, and what
the dashboard is built from. [PLAN.md](./PLAN.md) is the milestone record — what
each step set out to do and what it found.

---

## Prerequisites

| | |
|---|---|
| Node | 22+ (24 recommended — uses built-in `node:sqlite`) |
| Claude Code CLI | logged in with your **subscription**, not an API key |
| Jira Cloud | a team-managed project |
| GitHub | a repo for the agents to work in, plus a token |

Verify Claude Code is on subscription auth:

```bash
claude -p "say OK" --output-format json
```

Look for `"result":"OK"`. If it errors about an API key, run `claude logout`
then `claude login` and sign in with your Pro/Max credentials only — do not add
Console credentials.

---

## One-time setup

### 1. Install

```bash
npm install
npm run web:build      # builds the dashboard
```

### 2. Credentials

```bash
cp .env.example .env
```

Fill in `.env` — **never `.env.example`**, which is tracked and would leak:

```ini
JIRA_BASE_URL=https://your-site.atlassian.net
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=          # id.atlassian.com/manage-profile/security/api-tokens
GITHUB_TOKEN=            # needs repo scope (or fine-grained: Contents + Pull requests)
```

Leave `ANTHROPIC_API_KEY` commented out. `npm test` includes a scan that fails
if a credential ever reaches a tracked file.

### 3. Point at your repos

```bash
cp autosdlc.projects.json.example autosdlc.projects.json
```

One entry per Jira project. The issue key does the routing — `BOOK-3` goes to
the bookstore, `LOGIN-14` to the login page:

```jsonc
{ "projects": [
  { "jiraProject": "ASD", "path": "./demo-app",
    "owner": "you", "repo": "expense-api", "baseBranch": "main",
    "enabled": true, "demoBaseline": "autosdlc-baseline" }
]}
```

Each target repo describes how to build itself, in its own
`autosdlc.target.json` — so one customer's repo can be .NET and another's Node
without the orchestrator knowing:

```jsonc
{ "testCommand": "npm test", "installCommand": "npm install",
  "typecheckCommand": "npm run typecheck", "conventionsFile": "CONVENTIONS.md",
  "branchPrefix": "auto/", "artifactDir": ".autosdlc",
  "protectedPaths": ["CONVENTIONS.md", "autosdlc.target.json"] }
```

### 4. Jira statuses

The workflow reads best with these statuses on **both** the Epic and Story work
types: `Ready for AI`, `Decomposing`, `Refining`, `In Test`, `Blocked`, plus the
built-in `To Do / In Progress / In Review / Done`.

Add them in **Space settings → Work types → (work type) → Workflow**. Jira's
REST API cannot wire statuses into a team-managed workflow, so this step is
manual.

**It is optional.** Without them the system maps states onto the columns you do
have and tells you what it merged — you just lose the ability to see *which
agent* holds a card.

```bash
npm run cli -- jira:ping        # prints "workflow complete" when done
```

### 5. Check everything

```bash
npm run cli -- projects         # each target repo reachable and git-clean
npm run cli -- jira:ping        # auth, statuses, trigger query
npm run cli -- health           # storage; anthropicApiKeyPresent must be false
```

---

## Running it

### The demo path

```bash
npm run dev                     # → http://localhost:4319
```

Then in Jira:

1. Create an **Epic** and describe the feature in prose. Vague is fine — that is
   what the BA agent is for.
2. Add the label **`autosdlc`**.
3. Drag it to **`Ready for AI`**.

Within 30s the daemon claims it and the dashboard lights up.

**Both conditions are required.** A card dragged into the column while you are
still drafting will not fire, and a labelled card left in `To Do` will not
either. Two deliberate acts before anything spends your plan allocation.

Expect roughly **8–9 minutes and ~$1.50 api-equivalent per story** (an estimate
of API-rate cost — nothing is billed; it draws on your plan).

### Driving it by hand

Faster for experimenting, and it prints the same event feed:

```bash
npm run cli -- epic ASD-6                      # decompose + build every story
npm run cli -- epic ASD-6 --decompose-only     # backlog only, ~$1, no code
npm run cli -- story ASD-11                    # one story, all four agents
npm run cli -- story ASD-11 --stop-after BUILD # stop before review
```

**Start with `--decompose-only`.** Decomposition is the highest-leverage step
and the cheapest to inspect. Read its open questions before spending on three
stories built from a backlog you disagree with.

Ctrl-C aborts. The current agent stops and the run is recorded as aborted.

### Watching

The dashboard shows epics with stories nested, per-step agent/model/verdict/
tokens, and a live feed defaulting to narrative events with tool calls behind a
toggle. **Metrics** in the sidebar shows success rate, rework rate, cost by
agent, and policy denials.

The header shows **`API key: none`**. It should always read that. If it ever
reads `PRESENT`, stop the run — something is billing an API key.

---

## Every command

```
health        storage, config, and whether an API key is present
projects      each registered project and whether its repo is usable
jira:ping     Jira auth, statuses, and the trigger query
jira:comment  post an ADF comment:  jira:comment ASD-1 "text"
jira:move     transition an issue:  jira:move ASD-1 "In Review"
jira:child    create a child story: jira:child ASD-1 "title"
runner:demo   stream one live agent run (--prompt, --abort-after <ms>)
story         run one story (--stop-after REFINE|BUILD|REVIEW|TEST)
epic          decompose and dispatch (--decompose-only)
metrics       what the runs so far actually show
replay        re-render a past run from its JSONL alone: replay <runId>
reset-demo    plan a reset (--apply to execute, --git to roll back main)
```

Development:

```bash
npm test              # 196 unit tests
npm run typecheck     # both TS programs
npm run web:dev       # dashboard with hot reload on :5319
```

---

## Resetting between demos

```bash
npm run cli -- reset-demo              # dry run: prints the plan, changes nothing
npm run cli -- reset-demo --git        # dry run, including the main rollback
npm run cli -- reset-demo --apply --git   # actually do it
```

Dry run is the default deliberately: this deletes tickets and rewrites a
protected branch. It only touches issues carrying the trigger label and branches
carrying the configured prefix, so hand-made tickets are safe.

`--git` rolls `main` back to the `autosdlc-baseline` tag, temporarily lifting
branch protection and restoring it afterwards. Tag the pre-agent commit once:

```bash
cd demo-app && git tag autosdlc-baseline <sha> && git push origin autosdlc-baseline
```

---

## When something goes wrong

| Symptom | Cause |
|---|---|
| Daemon logs healthy but nothing runs | The trigger query matches nothing. `jira:ping` prints it and the count. |
| `Cannot move X to "In Test"` | That status exists but is not wired into the workflow. See setup step 4. |
| `a branch named auto/X already exists` | A previous worktree still holds it. Fixed in current code; `reset-demo --apply` clears any leftovers. |
| Story blocked: dependency unmerged | `AUTO_MERGE=false` in `.env`. Sequential dispatch needs merging to mean anything. |
| Agent step hangs | The 15-minute step timeout kills the process tree. If it survives, a 30s backstop abandons it. |
| Rate limited | The governor pauses dispatch and shows it in the header. Nothing is lost. |

Every run is fully recorded. `npm run cli -- replay <runId>` reconstructs one
from its JSONL alone — useful when a run failed overnight and you want to know
where.

---

## Known gaps

Stated plainly, because they matter for what you can trust:

- **The rework loop has never fired.** Across every story so far the reviewer
  approved. The most complex logic in the story machine is therefore untested.
- **No integration tests** for the epic and story machines. The pieces are well
  covered; the orchestration between them is not.
- **Bash cannot be fully constrained by pattern-matching.** The policy denylist
  is a tripwire that tells you what an agent tried, not a sandbox. The defences
  that actually hold are tool scoping, the disposable worktree, and server-side
  branch protection.
