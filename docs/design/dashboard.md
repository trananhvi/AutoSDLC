# 5. The dashboard

Tech stack, entry points, build, the HTTP API it consumes, and how the live feed
works.

---

## 5.1 Tech stack

| | |
|---|---|
| Framework | **React 19** (`react` / `react-dom` ^19.2) |
| Build tool | **Vite 7** with `@vitejs/plugin-react` |
| Language | TypeScript, `.tsx`, strict |
| Styling | One hand-written stylesheet, [styles.css](../../packages/web/src/styles.css) — 234 lines, no framework |
| State | `useState` + two custom hooks. No Redux, no React Query, no router |
| Live data | `EventSource` (SSE) for events; polling for everything else |
| Server | The orchestrator's own `node:http` server serves the built files |

**No dependencies beyond React.** For a dashboard with four components and two
data sources, a state library is more code than the state it manages. The
"router" is a three-variant discriminated union in `App.tsx`:

```ts
type View = { kind: 'run'; runId: string } | { kind: 'metrics' } | { kind: 'none' };
```

### Two TypeScript programs, deliberately

The root `tsconfig.json` **excludes** `packages/web`, which has its own config
(DOM lib, `jsx: react-jsx`). The orchestrator's config has `types: ["node"]` and
no DOM. Keeping them separate is what stops `document` from typechecking inside
the daemon and `node:fs` from typechecking inside the browser.

`npm run typecheck` runs both:

```bash
tsc --noEmit && tsc --noEmit -p packages/web
```

`packages/web/src/types.ts` is a **hand-maintained mirror** of the API shapes,
not an import from `@autosdlc/core`. That is a real trade-off: the two can
drift. It is deliberate — importing core types into the browser bundle would
drag `node:sqlite` and `zod` into the client, and the wire format is a narrower
contract than the internal types anyway.

---

## 5.2 Entry points

There are three, depending on what you mean.

### Browser entry: `packages/web/index.html` → `src/main.tsx`

```html
<div id="root"></div>
<script type="module" src="/src/main.tsx"></script>
```

```tsx
createRoot(document.getElementById('root')!).render(
  <StrictMode><App /></StrictMode>,
);
```

Vite's standard setup. `main.tsx` also imports `styles.css`, which is how the
stylesheet enters the bundle graph.

### Server entry: `packages/orchestrator/src/server.ts`

`startServer()` mounts three things on one port (default **4319**):

- `/api/*` → JSON and SSE
- everything else → static files from `packages/web/dist`
- unknown paths → `index.html` (SPA fallback)

### Development entry: `packages/web/vite.config.ts`

`npm run web:dev` runs Vite's dev server on **5319** with HMR, proxying `/api`
to 4319 — so the client code is byte-identical between dev and production.

```ts
server: { port: 5319, proxy: { '/api': { target: API, changeOrigin: true, ws: false } } }
```

`ws: false` because the event stream is SSE over plain HTTP, not a WebSocket.

---

## 5.3 Running it

```bash
npm run web:build     # vite build → packages/web/dist
npm run dev           # orchestrator on :4319, serves dist
```

Or with hot reload, two terminals:

```bash
npm run dev           # :4319 — API
npm run web:dev       # :5319 — dashboard with HMR
```

If `dist` does not exist, the server does not 404. It serves a small HTML page
saying what to run and links to `/api/health`
([server.ts:169-176](../../packages/orchestrator/src/server.ts#L169-L176)), and
logs a warning at startup. A blank page would be a much worse answer to "I ran
the daemon and got nothing."

---

## 5.4 The HTTP API

| Endpoint | Method | Returns |
|---|---|---|
| `/api/health` | GET | Uptime, **`anthropicApiKeyPresent`**, active runs, quota, rate-limit pause, trigger JQL, registered projects, `dashboardBuilt` |
| `/api/runs?kind=` | GET | Up to 100 runs, each with `live` and a child count |
| `/api/runs/:id` | GET | One run, its steps, its children (with their steps and artifacts), its artifacts |
| `/api/runs/:id/stream` | GET | **SSE** — replay then follow |
| `/api/runs/:id/abort` | POST | 202 if this process owns the run, 404 otherwise |
| `/api/metrics` | GET | The full `Metrics` object |

Two responses are worth reading closely.

**`anthropicApiKeyPresent`** is exposed specifically so it can be shown in the
browser: this process cannot bill an API key, and you can see that without
trusting a log line.

**Abort returns 404 with a reason**, not a fake success
([server.ts:106-117](../../packages/orchestrator/src/server.ts#L106-L117)). A
run started by a *previous* process cannot be stopped — its `AbortController`
died with it. Reporting success for a button that did nothing would be worse
than reporting the truth: `"not running in this process"`.

Static serving is path-contained — a traversal would otherwise serve any file on
disk ([server.ts:179-183](../../packages/orchestrator/src/server.ts#L179-L183)).

---

## 5.5 The live feed

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as /api/runs/:id/stream
  participant DB as SQLite
  participant Bus as EventBus

  B->>S: EventSource(url)
  S->>S: rootRunId = store.rootRunId(runId)
  S->>DB: eventsForRoot(root, after Last-Event-ID)
  DB-->>S: everything so far
  S-->>B: id: N \n data: {...}   (replay)
  S->>Bus: subscribe()
  loop live
    Bus-->>S: event
    S-->>B: id: N+1 \n data: {...}
  end
  Note over S,B: ": keepalive" every 15s
```

Three properties, each solving a specific problem:

**Replay before follow.** The server writes every recorded event for the run's
root before subscribing to live ones
([server.ts:141-151](../../packages/orchestrator/src/server.ts#L141-L151)). A
dashboard opened five minutes into a run sees the whole run, not just the tail.

**`Last-Event-ID` resumes.** Each frame carries `id:`. `EventSource` sends the
last id back automatically on reconnect, and the server continues from there
rather than replaying everything. The client also de-dupes on `event.id` as a
belt-and-braces guard ([api.ts:66-68](../../packages/web/src/api.ts#L66-L68)).

**Events are keyed by `rootRunId`.** Open the *epic* and you see events from
every story under it. That only works because a story is parented to its epic
**at creation** — see [state-and-events.md](./state-and-events.md#the-root-run-bug).

A 15-second `: keepalive` comment stops proxies idling the connection out, and
`X-Accel-Buffering: no` stops nginx-style buffering if one is ever put in front.

### Why SSE and not WebSockets

The traffic is entirely one-directional — server to browser. SSE gives
auto-reconnect and `Last-Event-ID` replay for free; a WebSocket would mean
implementing both by hand for no benefit. Abort is a plain POST.

---

## 5.6 Components

```
App.tsx                    view state, layout
├── Header.tsx             API-key indicator, quota, rate-limit pause, running count
├── RunList.tsx            sidebar — epics with stories nested underneath
└── main
    ├── Metrics.tsx        cards, cost by agent, quality, governance
    └── RunDetail.tsx      run header, abort, stories table, steps table
        └── Feed.tsx       the live activity list
```

### Header — the API-key indicator

```tsx
<Stat label="API key"
      value={health?.anthropicApiKeyPresent ? 'PRESENT' : 'none'}
      tone={health?.anthropicApiKeyPresent ? 'bad' : 'good'}
      title="Agents run on your Claude plan. This should always read 'none'." />
```

It should always read `none`. If it ever reads `PRESENT`, something is billing
an API key and the run should be stopped. Putting it in the header rather than a
settings page is the point.

### RunList — nesting

Top-level rows are runs with `parentRunId === null`; children are rendered
underneath, sorted by `ordinal` — dispatch order, not start time. A CLI-started
story has no parent and appears as a top-level row, which is correct.

### RunDetail — the step table

Per step: agent, model, status, verdict, tokens, duration. This is where "which
agent did what, on which model, for how many tokens" is answered, and it is the
most useful screen in the app for understanding how agents actually work — the
original reason this system was built.

Cost is labelled **`api-equiv`** with the tooltip *"Token estimate at API rates.
Not billed — runs on your Claude plan."* Calling it "cost" was actively
misleading and was fixed after it caused exactly that confusion.

### Feed — narrative by default

The default view filters to `NARRATIVE_EVENTS` plus `agent.text`
([format.ts:46-64](../../packages/web/src/format.ts#L46-L64)) — 17 event types
covering decisions, verdicts, transitions, denials and retries. Tool calls are
behind a checkbox.

A raw stream of every `Read` and `Edit` is where the interesting moments go to
hide. `agent.verdict` and `tool.denied` are the two most informative event types
in the system and they are invisible in an unfiltered firehose.

`summarize()` renders each type as one line; clicking expands the raw payload.
There is a **follow** toggle so the feed can be pinned while you read something
that scrolled past.

### Metrics

Cards for epics, stories, rework rate, human interventions; then cost by agent
with share-of-spend; then quality and governance breakdowns.

`pct()` and `usd()` render `null` as `—`. That is not cosmetic: `computeMetrics`
returns `null` rather than `0` for a rate over an empty denominator
([metrics.ts:86-87](../../packages/core/src/metrics.ts#L86-L87)), because *"0%
success over no runs"* is a different claim from *"no data"* and a dashboard
that renders them identically will mislead someone.

---

## 5.7 Data-fetching hooks

Two, in [api.ts](../../packages/web/src/api.ts):

**`usePoll<T>(path, intervalMs)`** — used for health (3s), runs (3s), run detail
(3s), metrics (8s). Cancellation-safe via a `cancelled` flag in the effect
cleanup, so a fast view switch cannot write a stale response into fresh state.
On error it keeps the last good data and surfaces the message — a transient
network blip should not blank the screen.

**`useEventStream(runId)`** — the SSE subscription. Resets both `events` and the
seen-id set on `runId` change, and `RunDetailView` is keyed by `runId` in
`App.tsx`, so switching runs remounts rather than merging two runs' feeds.

Polling for slow-changing state and SSE for the fast stream is deliberate.
Streaming run *state* would mean inventing a diffing protocol; a 3-second poll
of a small JSON object costs nothing on localhost.

---

## 5.8 Honest limitations

- **The UI has never been opened in a browser during a live run.** It was
  verified with a headless smoke script
  ([scripts/smoke-dashboard.mjs](../../scripts/smoke-dashboard.mjs)) that checks
  the endpoints and the built bundle. Layout under a genuinely long feed is
  unproven.
- **No auth.** It binds to all interfaces and has permissive CORS. Fine for
  localhost; not fine on a shared network.
- **`types.ts` can drift** from the server's actual shapes. Nothing checks the
  mirror.
- **No pagination.** `/api/runs` caps at 100 and the feed renders every event in
  the DOM. A very long-running epic will get heavy.
- **No dark/light toggle** — a single fixed palette.

---

## See also

- [state-and-events.md](./state-and-events.md) — what produces the events the feed renders
- [trigger-and-polling.md](./trigger-and-polling.md) — the JQL shown in the empty state
