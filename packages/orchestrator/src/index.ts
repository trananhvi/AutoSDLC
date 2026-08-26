import {
  EventBus,
  Governor,
  Store,
  createLogger,
  enabledProjects,
  isConfigured,
  loadConfig,
  loadRegistry,
  resolveProject,
} from '@autosdlc/core';
import {
  JiraClient,
  JiraTicketSource,
  Poller,
  buildTriggerJql,
  planStatuses,
  projectStatuses,
  type StatusPlan,
} from '@autosdlc/connectors';
import { runEpic } from './epic-machine.ts';
import { RunRegistry } from './run-registry.ts';
import { startServer } from './server.ts';

const log = createLogger((process.env.LOG_LEVEL as 'info') ?? 'info', 'main');

/**
 * The daemon: poll Jira, claim a triggered epic, and run it to completion.
 *
 * One epic at a time. The Governor already serialises individual agent steps,
 * but running two epics concurrently would interleave their steps into a single
 * queue and make both crawl — with no throughput gain, since the rate limit is
 * per-account.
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
  const runs = new RunRegistry(log.child('runs'));
  const governor = new Governor({
    store,
    log: log.child('gov'),
    maxStepsPerDay: config.governance.maxStepsPerDay,
  });
  log.info('storage ready', { db: config.paths.db, quota: governor.usage() });

  const client = new JiraClient(config.jira, { log: log.child('jira') });
  const source = new JiraTicketSource(client);

  // Fail loudly at startup if a board cannot express the workflow, rather than
  // at the first transition halfway through a run.
  const plans = new Map<string, StatusPlan>();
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

  const statusFor = (projectKey: string) =>
    plans.get(projectKey)?.map.INTAKE ?? config.trigger.status;

  let busy = false;

  const poller = new Poller({
    source,
    registry,
    trigger: config.trigger,
    statusFor,
    intervalMs: config.trigger.pollIntervalMs,
    log: log.child('poll'),
    isClaimed: (key) => store.latestRunForIssue(key) !== null,
    onTriggered: async (ticket) => {
      const project = resolveProject(registry, ticket.key);
      if (!project) {
        log.warn('no registry entry for this project; ignoring', { key: ticket.key });
        return;
      }
      if (busy) {
        log.info('already running an epic; leaving this one for the next tick', { key: ticket.key });
        return;
      }

      busy = true;
      let runId: string | undefined;
      const controller = new AbortController();
      try {
        const result = await runEpic(ticket.key, {
          config,
          registry,
          store,
          bus,
          source,
          governor,
          log: log.child(ticket.key),
          statusPlan: plans.get(project.jiraProject)!,
          signal: controller.signal,
          // Registered as soon as the run exists so the dashboard can abort it.
          onRunStarted: (id) => {
            runId = id;
            runs.register(id, ticket.key, 'epic', controller);
          },
        });
        log.info('epic finished', { key: ticket.key, status: result.status });
      } catch (err) {
        log.error('epic threw', { key: ticket.key, err: err instanceof Error ? err.message : String(err) });
      } finally {
        if (runId) runs.finish(runId);
        busy = false;
      }
    },
  });

  const server = startServer({
    store,
    bus,
    log: log.child('http'),
    port: config.server.port,
    registry,
    governor,
    runs,
    triggerJql: buildTriggerJql(registry, config.trigger, statusFor),
  });

  poller.start();
  log.info('ready', { dashboard: `http://localhost:${config.server.port}` });

  const shutdown = (signal: string) => {
    log.info(`${signal} received, shutting down`);
    poller.stop();
    for (const run of runs.list()) runs.abort(run.runId);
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
