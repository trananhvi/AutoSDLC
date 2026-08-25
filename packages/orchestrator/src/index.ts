import { resolve } from 'node:path';
import {
  EventBus,
  Store,
  createLogger,
  enabledProjects,
  isConfigured,
  loadConfig,
  loadRegistry,
  resolveProject,
  ROOT_DIR,
} from '@autosdlc/core';
import {
  JiraClient,
  JiraTicketSource,
  Poller,
  adf,
  planStatuses,
  projectStatuses,
} from '@autosdlc/connectors';
import { startServer } from './server.ts';

const log = createLogger((process.env.LOG_LEVEL as 'info') ?? 'info', 'main');

/**
 * The daemon.
 *
 * M0 brought up storage and the HTTP surface; M2 adds the poller and the claim
 * step. The epic and story machines land in M4 and M5 — for now a triggered
 * epic is claimed, recorded, and announced, which is exactly enough to prove
 * the trigger loop and its locking.
 */
async function main() {
  if (process.env.ANTHROPIC_API_KEY) {
    log.warn(
      'ANTHROPIC_API_KEY is set in this shell. Agents run on your Claude subscription; ' +
        'the runner strips it from child processes, but consider unsetting it here too.',
    );
  }

  if (!isConfigured()) {
    log.error('Jira is not configured. Copy .env.example to .env and fill it in.');
    process.exit(1);
  }

  const config = loadConfig();
  const registry = loadRegistry();

  const store = new Store(config.paths.db);
  const bus = new EventBus(store, config.paths.events);
  log.info('storage ready', { db: config.paths.db });

  const client = new JiraClient(config.jira, { log: log.child('jira') });
  const source = new JiraTicketSource(client);

  // Fail loudly at startup if a board cannot express the workflow, rather than
  // at the first transition halfway through a run.
  const plans = new Map<string, ReturnType<typeof planStatuses>>();
  for (const project of enabledProjects(registry)) {
    const plan = planStatuses(await projectStatuses(client, project.jiraProject));
    plans.set(project.jiraProject, plan);
    if (plan.missing.length > 0) {
      log.warn('board is missing statuses; states will share columns', {
        project: project.jiraProject,
        missing: plan.missing,
      });
    }
  }

  const poller = new Poller({
    source,
    registry,
    trigger: config.trigger,
    // The trigger status must be the one this board actually has, or the query
    // matches nothing and the daemon looks healthy while doing no work.
    statusFor: (projectKey) => plans.get(projectKey)?.map.INTAKE ?? config.trigger.status,
    intervalMs: config.trigger.pollIntervalMs,
    log: log.child('poll'),
    // A run already exists for this epic, so it is not fresh work.
    isClaimed: (key) => store.latestRunForIssue(key) !== null,
    onTriggered: async (ticket) => {
      const project = resolveProject(registry, ticket.key);
      if (!project) {
        log.warn('no registry entry for this project; ignoring', { key: ticket.key });
        return;
      }

      const run = store.createRun({
        kind: 'epic',
        issueKey: ticket.key,
        title: ticket.summary,
        state: 'INTAKE',
      });
      bus.emit({
        runId: run.id,
        type: 'run.started',
        payload: { issueKey: ticket.key, summary: ticket.summary, project: project.jiraProject },
      });

      // Claiming by transition: the epic stops matching the trigger query, so
      // the next tick cannot start it twice. The lock is visible in Jira.
      const claimStatus = plans.get(project.jiraProject)!.map.DECOMPOSE;
      await source.moveTo(ticket.key, claimStatus);
      store.setRunState(run.id, 'DECOMPOSE');
      bus.emit({
        runId: run.id,
        type: 'jira.transition',
        payload: { key: ticket.key, to: claimStatus, reason: 'claimed' },
      });

      await source.comment(
        ticket.key,
        adf.doc(
          adf.panel(
            'info',
            adf.p(adf.strong('AutoSDLC'), ' picked up this epic.'),
            adf.p('Run ', adf.code(run.id)),
          ),
          adf.p('Decomposition into stories arrives in M5.'),
        ),
      );
      bus.emit({ runId: run.id, type: 'jira.comment', payload: { key: ticket.key } });

      log.info('epic claimed', { key: ticket.key, run: run.id, status: claimStatus });
    },
  });

  const server = startServer({ store, bus, log: log.child('http'), port: config.server.port });
  poller.start();

  const shutdown = (signal: string) => {
    log.info(`${signal} received, shutting down`);
    poller.stop();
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
