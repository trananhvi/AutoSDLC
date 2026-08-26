import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import type { EventBus, Governor, Logger, ProjectRegistry, Store } from '@autosdlc/core';
import { ROOT_DIR, computeMetrics, enabledProjects } from '@autosdlc/core';
import type { RunRegistry } from './run-registry.ts';

export interface ServerDeps {
  store: Store;
  bus: EventBus;
  log: Logger;
  port: number;
  registry?: ProjectRegistry;
  governor?: Governor;
  runs?: RunRegistry;
  /** JQL the poller is watching, shown in the dashboard header. */
  triggerJql?: string;
}

const WEB_DIST = resolve(ROOT_DIR, 'packages', 'web', 'dist');

/**
 * The orchestrator's HTTP surface: state for the dashboard, an SSE stream, the
 * abort control, and the built dashboard itself.
 */
export function startServer(deps: ServerDeps) {
  const { store, bus, log, port } = deps;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    cors(res);
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();

    try {
      if (url.pathname.startsWith('/api/')) return void handleApi(req, res, url, deps);
      return void serveStatic(url.pathname, res, log);
    } catch (err) {
      log.error('request failed', { path: url.pathname, err: String(err) });
      json(res, 500, { error: String(err) });
    }
  });

  server.listen(port, () => {
    log.info(`listening on http://localhost:${port}`);
    if (!existsSync(WEB_DIST)) {
      log.warn('dashboard not built; run `npm run web:build` (or `npm run web:dev` for hot reload)');
    }
  });
  return server;
}

function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, deps: ServerDeps): void {
  const { store, bus, registry, governor, runs } = deps;

  if (url.pathname === '/api/health') {
    return json(res, 200, {
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      // Visible from the browser: this process cannot bill an API key.
      anthropicApiKeyPresent: Boolean(process.env.ANTHROPIC_API_KEY),
      activeRuns: runs?.list() ?? [],
      quota: governor?.usage() ?? null,
      rateLimitPausedMs: governor?.pausedForMs ?? 0,
      trigger: deps.triggerJql ?? null,
      projects: registry ? enabledProjects(registry).map((p) => ({
        key: p.jiraProject, label: p.label ?? null, repo: `${p.owner}/${p.repo}`,
      })) : [],
      dashboardBuilt: existsSync(WEB_DIST),
    });
  }

  if (url.pathname === '/api/metrics') return json(res, 200, computeMetrics(store));

  if (url.pathname === '/api/runs') {
    const kind = url.searchParams.get('kind');
    const all = store.listRuns(kind === 'epic' || kind === 'story' ? kind : undefined, 100);
    return json(res, 200, {
      runs: all.map((run) => ({
        ...run,
        live: runs?.has(run.id) ?? false,
        children: store.childRuns(run.id).length,
      })),
    });
  }

  const runMatch = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
  if (runMatch) {
    const run = store.getRun(runMatch[1]!);
    if (!run) return json(res, 404, { error: 'no such run' });
    return json(res, 200, {
      run: { ...run, live: runs?.has(run.id) ?? false },
      steps: store.stepsForRun(run.id),
      children: store.childRuns(run.id).map((child) => ({
        ...child,
        live: runs?.has(child.id) ?? false,
        steps: store.stepsForRun(child.id),
        artifacts: store.artifactsForRun(child.id),
      })),
      artifacts: store.artifactsForRun(run.id),
    });
  }

  const streamMatch = /^\/api\/runs\/([^/]+)\/stream$/.exec(url.pathname);
  if (streamMatch) return streamEvents(req, res, streamMatch[1]!, store, bus);

  const abortMatch = /^\/api\/runs\/([^/]+)\/abort$/.exec(url.pathname);
  if (abortMatch && req.method === 'POST') {
    const runId = abortMatch[1]!;
    if (!runs) return json(res, 501, { error: 'this process does not own any runs' });
    const aborted = runs.abort(runId);
    return json(res, aborted ? 202 : 404, {
      aborted,
      // A run from a previous process cannot be stopped: its AbortController
      // died with it. Say so rather than reporting a success that did nothing.
      error: aborted ? undefined : 'not running in this process',
    });
  }

  return json(res, 404, { error: 'not found' });
}

/**
 * Replays everything recorded so far, then follows live, so a dashboard that
 * connects mid-run sees the whole run rather than only the tail.
 */
function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  runId: string,
  store: Store,
  bus: EventBus,
) {
  const rootRunId = store.rootRunId(runId);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let lastId = Number(req.headers['last-event-id'] ?? 0);
  for (const event of store.eventsForRoot(rootRunId, lastId)) {
    res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
    lastId = event.id;
  }

  const unsubscribe = bus.subscribe((event) => {
    if (event.rootRunId !== rootRunId || event.id <= lastId) return;
    lastId = event.id;
    res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
  });

  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15_000);
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

function serveStatic(pathname: string, res: ServerResponse, log: Logger): void {
  if (!existsSync(WEB_DIST)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return void res.end(
      '<h1>AutoSDLC</h1><p>The dashboard is not built yet.</p>' +
        '<p>Run <code>npm run web:build</code>, or <code>npm run web:dev</code> for hot reload.</p>' +
        '<p>The API is live at <a href="/api/health">/api/health</a>.</p>',
    );
  }

  // Contain the path inside dist: a traversal here would serve any file on disk.
  const requested = normalize(join(WEB_DIST, pathname === '/' ? 'index.html' : pathname));
  const target =
    requested.startsWith(WEB_DIST) && existsSync(requested) && statSync(requested).isFile()
      ? requested
      : join(WEB_DIST, 'index.html'); // SPA fallback

  res.writeHead(200, { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream' });
  createReadStream(target)
    .on('error', (err) => {
      log.warn('static read failed', { target, err: String(err) });
      res.end();
    })
    .pipe(res);
}

function cors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type,last-event-id');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}
