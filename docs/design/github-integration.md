# 3. The GitHub connection

Credentials, the REST client, git worktrees, and the branch → PR → merge
lifecycle.

The design principle for this whole area: **agents produce commits; the
orchestrator publishes them.** Every network operation against GitHub happens
in the orchestrator process. No agent has a token, a network tool, or the
ability to push.

---

## 3.1 Where the configuration lives

Split across three places, each answering a different question.

### `.env` — the token, and only the token

```ini
GITHUB_TOKEN=
GIT_REMOTE=origin
```

**Only the token is global.** Owner and repo are per-project, so one token can
serve several customers' repositories
([config.ts:24-31](../../packages/core/src/config.ts#L24-L31)).

The token is `optional` in the config schema — the daemon boots for Jira-only
work (`--decompose-only`) without a GitHub token on disk. The story machine
checks explicitly and fails with a clear message
([story-machine.ts:102](../../packages/orchestrator/src/story-machine.ts#L102)):

```ts
if (!config.github) throw new Error('GITHUB_TOKEN is not set; a pull request cannot be opened.');
```

**Scope.** The documented recommendation is a fine-grained token scoped to the
*target* repos with `Contents: Read and write` and `Pull requests: Read and
write` (plus `Administration` once, only if you want AutoSDLC to create the
repo). The current POC setup uses a classic PAT with full `repo` scope — a
deliberate, stated shortcut, not an oversight.

### `autosdlc.projects.json` — which repo

```jsonc
{ "jiraProject": "ASD", "path": "./demo-app",
  "owner": "trananhvi", "repo": "expense-api", "baseBranch": "main" }
```

`path` is the local working clone; `owner`/`repo` are the GitHub coordinates.
They are separate because the local clone is where git operations happen and the
remote is where the API operations happen, and on a developer machine those are
not interchangeable.

### `<target repo>/autosdlc.target.json` — how to branch

```jsonc
{ "branchPrefix": "auto/", "protectedPaths": ["CONVENTIONS.md", "autosdlc.target.json"] }
```

Branch names are `auto/ASD-11`
([target.ts:77-79](../../packages/core/src/target.ts#L77-L79)). The prefix is
also what `reset-demo` uses to decide which branches are safe to delete, so
hand-made branches survive a reset.

---

## 3.2 The client

[`GitHubClient`](../../packages/connectors/src/git/github.ts) — REST v3 over
`fetch`, with `X-GitHub-Api-Version: 2022-11-28` pinned.

**Why REST and not the `gh` CLI.** A deliberate choice: the same code path works
unchanged in a container later, there is no dependency on a CLI being installed
and authenticated, and errors arrive as structured JSON rather than parsed
stdout.

| Method | Endpoint | Called from |
|---|---|---|
| `createPullRequest` | `POST /repos/{o}/{r}/pulls` | `publish()`, after BUILD |
| `findOpenPullRequest` | `GET /pulls?state=open&head={o}:{branch}` | `publish()`, before creating |
| `commentOnPullRequest` | `POST /issues/{n}/comments` | After REVIEW, after TEST |
| `mergePullRequest` | `PUT /pulls/{n}/merge` | VERIFY, if green |
| `deleteBranch` | `DELETE /git/refs/heads/{branch}` | `reset-demo` |
| `verify` | `GET /user` + `GET /repos/{o}/{r}` | Startup / CLI checks |

Note that review and QA comments go to the **issues** comments endpoint, not the
pulls review endpoint. Every PR is an issue in GitHub's model; issue comments
are the plain conversational thread, which is what these are.

`findOpenPullRequest` exists so a retried run reuses its PR rather than failing
on "a pull request already exists for this branch."

---

## 3.3 Worktrees

Each run gets an isolated git worktree, not a clone
([workspace.ts:64](../../packages/connectors/src/git/workspace.ts#L64)):

```
workspaces/<PROJECT_KEY>/<runId>/
```

**A worktree rather than a clone** because it shares the object store — setup is
fast — while the working directory is genuinely separate. The agent cannot see
or touch the main checkout, and a run that goes wrong is discarded by deleting a
directory.

### The branch always starts from the remote

```ts
await git(repoPath, ['fetch', remote, baseBranch, '--quiet']);
// ...
const startPoint = `${remote}/${baseBranch}`;   // origin/main, never local main
await git(repoPath, ['worktree', 'add', '-b', branch, path, startPoint]);
```

Never from whatever happens to be checked out locally — otherwise story N would
silently build on an uncommitted local edit on your machine, and the PR diff
would contain work nobody meant to ship.

### Cleanup order matters

Three cleanup calls before creating the worktree, and their order is the fix for
a real failure ([workspace.ts:72-77](../../packages/connectors/src/git/workspace.ts#L72-L77)):

```ts
await removeWorktreeIfPresent(repoPath, path);   // this run's path
await removeWorktreeForBranch(repoPath, branch); // ANY worktree holding the branch
await deleteBranchIfPresent(repoPath, branch);
```

The failure: a retried run gets a fresh run id and therefore a fresh path, so
clearing only *this* path leaves the previous attempt's worktree still holding
the branch. Git refuses to delete a branch checked out anywhere, so the retry
died with:

```
fatal: a branch named 'auto/ASD-11' already exists
```

`removeWorktreeForBranch` parses `git worktree list --porcelain` to find which
worktree holds it, and removes that one.

### Detached for decomposition

Decomposition only *reads* the repository, so it checks out detached
([epic-machine.ts:150-159](../../packages/orchestrator/src/epic-machine.ts#L150-L159)).
Leaving a branch behind for every epic would litter the repo with refs nothing
ever pushes. That worktree is also removed in a `finally` block; story worktrees
are kept, so you can inspect what an agent actually did.

---

## 3.4 The publish lifecycle

```mermaid
sequenceDiagram
  participant SM as Story machine
  participant W as Worktree
  participant GH as GitHub API

  Note over SM: after BUILD
  SM->>W: commitAll() — sweep anything uncommitted
  SM->>W: commitsSince(baseSha)
  alt no commits
    SM->>SM: BLOCKED — "the agent produced no work"
  end
  SM->>W: git push --set-upstream origin auto/ASD-11
  SM->>GH: findOpenPullRequest(branch)
  alt none exists
    SM->>GH: createPullRequest(...)
  end
  Note over SM: REVIEW
  SM->>GH: commentOnPullRequest(n, review markdown)
  Note over SM: TEST
  SM->>GH: commentOnPullRequest(n, QA markdown)
  Note over SM: VERIFY — orchestrator runs the suite itself
  alt green and QA passed
    SM->>GH: mergePullRequest(n, 'squash')
  else
    SM->>SM: BLOCKED — PR left open as evidence
  end
```

### The PR opens after BUILD, not at the end

So that review findings and test reports land as comments on a pull request a
human can already read, and rework pushes further commits onto it. That mirrors
how a team actually works, and it means a run that later blocks still leaves
reviewable evidence rather than a deleted branch.

### The PR body

Links back to Jira, states what will arrive as comments, and — importantly —
says who wrote the code
([story-machine.ts:695-706](../../packages/orchestrator/src/story-machine.ts#L695-L706)):

```
Generated by AutoSDLC, run `story_...`. Written by an agent; review accordingly.
```

### Push is the orchestrator's job

```ts
await git(path, ['push', '--set-upstream', remote, `${branch}:${branch}`]);
```

Agents have no network tools at all, so they cannot push anywhere, to any
branch, by any means. The policy also denies `git push` outright for every role
— belt and braces, and the denial event tells you when an agent tried
([policy.ts:70-82](../../packages/runner/src/policy.ts#L70-L82)).

Denying push outright is stronger than policing *which branch* it targets, and
it costs the agent nothing: its job is to produce commits.

---

## 3.5 The merge gate

Auto-merge is on by default, and everything below must be true
([story-machine.ts:394-425](../../packages/orchestrator/src/story-machine.ts#L394-L425)):

1. The reviewer reported **zero blocking findings**
2. QA's verdict is `pass`
3. **The orchestrator ran the test suite itself and it was green**

Condition 3 is the one that matters. QA's report is an agent's claim about a
command it ran; the merge gate is a command the *orchestrator* ran. They are
different kinds of evidence.

Squash merge, so one story is one commit on `main`.

A merge conflict is treated as a real outcome, not a crash: the story is built
and reviewed, it just cannot land unattended, so the run is blocked with the
conflict message and the PR is left open.

### Why auto-merge exists at all

Because sequential dispatch is built on the promise that story N starts from the
merged result of stories 1..N-1. Without merging, that promise is a fiction —
the next story branches from a `main` that never received this work.

**A live run proved it.** With auto-merge absent, the Dev agent on story 2 found
its dependency sitting unmerged on another branch, tried to `git merge` it (the
policy denied that with `pr.merge.unverified`), and then **cherry-picked it**.
The agent worked around a structural gap rather than reporting it — which is
exactly the behaviour you want to design out, not prompt away.

Setting `AUTO_MERGE=false` is supported and honest about its consequence: the
README states that sequential dispatch then produces stories that cannot see
each other.

---

## 3.6 The policy layer around merges

`checkMerge` in [policy.ts:139-155](../../packages/runner/src/policy.ts#L139-L155)
denies `gh pr merge`, `git merge`, and any URL matching `pulls/\d+/merge` unless
`ctx.testsGreen` is true. In practice **no role ever gets `testsGreen: true`** —
every `runAgent` call passes `false`. The flag exists to make the rule express
the actual principle ("an agent may never merge its own unverified work") rather
than a blanket prohibition, and it leaves room for a future step that could
legitimately merge.

---

## 3.7 Branch protection

`main` on the target repo is protected server-side. That is layer 3 of the trust
model and the only one that holds without any code of ours running correctly.

This is why the demo repo `expense-api` was made **public** — branch protection
rules require a paid plan on private repositories.

`reset-demo --apply --git` temporarily lifts protection to roll `main` back to
the `autosdlc-baseline` tag, then restores it. That is the only code path that
touches protection settings, it is dry-run by default, and it only touches
branches carrying the configured prefix.

---

## 3.8 Verifying the connection

```bash
npm run cli -- projects      # each repo path exists, is a git repo, is clean
```

Prints per project: the resolved path, base branch, test command from the target
contract, the branch pattern, and any problems. Exits non-zero if an enabled
project is unusable — so a misconfigured path fails at startup rather than
halfway through a Dev step.

| Symptom | Cause |
|---|---|
| `not a git repository (no .git)` | `path` points at the wrong directory |
| 401 from the API | Token expired or revoked |
| 403 on merge | Token lacks `Pull requests: write`, or branch protection blocks it |
| `a branch named auto/X already exists` | Old worktree still holds it — fixed in current code; `reset-demo --apply` clears leftovers |

---

## See also

- [policy-and-safety.md](./policy-and-safety.md) — why agents cannot push or merge
- [agent-loop.md](./agent-loop.md#14-the-publish-step) — the publish step in the story machine
