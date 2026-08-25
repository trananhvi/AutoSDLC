import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { EventBus, Logger, Store } from '@autosdlc/core';

export interface ServerDeps {
  store: Store;
  bus: EventBus;
  log: Logger;
  port: number;
}

/**
 * The orchestrator's HTTP surface. Three jobs, and only three:
 *   - report state to the dashboard,
 *   - stream events to it over SSE,
 *   - receive hook callbacks from `scripts/hook.js` (wired in M1).
 */
export function startServer({ store, bus, log, port }: ServerDeps) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    cors(res);

    if (req.method === 'OPTIONS') return end(res, 204, '');

    try {
      if (url.pathname === '/api/health') {
        return json(res, 200, {
          ok: true,
          uptimeSec: Math.round(process.uptime()),
          activeRuns: store.activeRuns().length,
          // Proof the process cannot bill an API key, visible from the browser.
          anthropicApiKeyPresent: Boolean(process.env.ANTHROPIC_API_KEY),
        });
      }

      if (url.pathname === '/api/runs') {
        const kind = url.searchParams.get('kind');
        return json(res, 200, {
          runs: store.listRuns(kind === 'epic' || kind === 'story' ? kind : undefined),
        });
      }

      const runMatch = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
      if (runMatch) {
        const run = store.getRun(runMatch[1]!);
        if (!run) return json(res, 404, { error: 'no such run' });
        return json(res, 200, {
          run,
          steps: store.stepsForRun(run.id),
          children: store.childRuns(run.id),
          artifacts: store.artifactsForRun(run.id),
        });
      }

      const streamMatch = /^\/api\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (streamMatch) return streamEvents(req, res, streamMatch[1]!, store, bus);

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      log.error('request failed', { path: url.pathname, err: String(err) });
      return json(res, 500, { error: String(err) });
    }
  });

  server.listen(port, () => log.info(`listening on http://localhost:${port}`));
  return server;
}

/**
 * Replays everything recorded so far, then follows live. A dashboard that
 * connects mid-run sees the whole run, not just the tail.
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
  });

  let lastId = 0;
  for (const event of store.eventsForRoot(rootRunId)) {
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

function cors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

function end(res: ServerResponse, status: number, body: string) {
  res.writeHead(status);
  res.end(body);
}
