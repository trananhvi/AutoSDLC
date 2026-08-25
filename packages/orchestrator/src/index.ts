import { EventBus, Store, createLogger, isConfigured, loadConfig, ROOT_DIR } from '@autosdlc/core';
import { resolve } from 'node:path';
import { startServer } from './server.ts';

const log = createLogger((process.env.LOG_LEVEL as 'info') ?? 'info', 'main');

/**
 * The daemon. M0 brings up storage, the event bus, and the HTTP surface;
 * the poller and state machines land in M2 and M4.
 */
async function main() {
  if (process.env.ANTHROPIC_API_KEY) {
    log.warn(
      'ANTHROPIC_API_KEY is set in this shell. Agents run on your Claude subscription; ' +
        'the runner strips it from child processes, but consider unsetting it here too.',
    );
  }

  const configured = isConfigured();
  if (!configured) {
    log.warn('Jira is not configured (.env missing or incomplete); running in storage-only mode.');
  }

  const dataDir = configured ? loadConfig().paths.data : resolve(ROOT_DIR, 'data');
  const port = configured ? loadConfig().server.port : Number(process.env.PORT ?? 4319);

  const store = new Store(resolve(dataDir, 'autosdlc.db'));
  const bus = new EventBus(store, resolve(dataDir, 'events'));
  log.info('storage ready', { db: resolve(dataDir, 'autosdlc.db') });

  const server = startServer({ store, bus, log: log.child('http'), port });

  const shutdown = (signal: string) => {
    log.info(`${signal} received, shutting down`);
    server.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('fatal', { err: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
