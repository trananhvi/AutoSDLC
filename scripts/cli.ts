#!/usr/bin/env tsx
/**
 * One entrypoint for every out-of-band operation.
 *
 *   npm run cli -- <command> [args]
 *
 * Commands land here as their milestone completes; anything not yet built says
 * so and names the milestone, rather than failing with a stack trace.
 */
import { resolve } from 'node:path';
import {
  EventBus,
  Store,
  TARGET_FILENAME,
  checkProject,
  createLogger,
  isConfigured,
  jqlProjectClause,
  loadConfig,
  loadRegistry,
  loadTargetContract,
  ROOT_DIR,
} from '@autosdlc/core';

const log = createLogger('info', 'cli');

interface Command {
  readonly summary: string;
  readonly milestone?: string;
  run?(args: string[]): Promise<void> | void;
}

const COMMANDS: Record<string, Command> = {
  health: {
    summary: 'Show local state: storage, config, and whether an API key is present',
    run: () => {
      const configured = isConfigured();
      const dataDir = configured ? loadConfig().paths.data : resolve(ROOT_DIR, 'data');
      const store = new Store(resolve(dataDir, 'autosdlc.db'));
      try {
        const runs = store.listRuns(undefined, 5);
        console.log(
          JSON.stringify(
            {
              jiraConfigured: configured,
              anthropicApiKeyPresent: Boolean(process.env.ANTHROPIC_API_KEY),
              db: resolve(dataDir, 'autosdlc.db'),
              activeRuns: store.activeRuns().length,
              recentRuns: runs.map((r) => ({
                id: r.id, kind: r.kind, issueKey: r.issueKey, state: r.state, status: r.status,
              })),
            },
            null,
            2,
          ),
        );
      } finally {
        store.close();
      }
    },
  },

  projects: {
    summary: 'List registered projects and check each target repo is usable',
    run: () => {
      const registry = loadRegistry();
      let allOk = true;

      for (const project of registry.projects) {
        const check = checkProject(project);
        const target = check.ok ? loadTargetContract(check.path) : null;
        const flag = !project.enabled ? 'disabled' : check.ok ? 'ok' : 'PROBLEM';

        console.log(`\n  ${project.jiraProject}-*  ->  ${project.owner}/${project.repo}  [${flag}]`);
        if (project.label) console.log(`    ${project.label}`);
        console.log(`    path         ${check.path}`);
        console.log(`    base branch  ${project.baseBranch}`);

        if (target) {
          console.log(`    test         ${target.contract.testCommand}`);
          console.log(`    branch       ${target.contract.branchPrefix}${project.jiraProject}-<n>`);
          if (!target.explicit) {
            console.log(`    note         no ${TARGET_FILENAME}; assuming Node defaults`);
          }
        }
        for (const problem of check.problems) console.log(`    problem      ${problem}`);
        if (project.enabled && !check.ok) allOk = false;
      }

      console.log(`\n  poll clause  ${jqlProjectClause(registry)}\n`);
      if (!allOk) process.exitCode = 1;
    },
  },

  replay: {
    summary: 'Re-render a past epic run from its JSONL alone: replay <epicRunId>',
    run: (args) => {
      const runId = args[0];
      if (!runId) throw new Error('usage: npm run cli -- replay <epicRunId>');

      const dataDir = isConfigured() ? loadConfig().paths.data : resolve(ROOT_DIR, 'data');
      const store = new Store(resolve(dataDir, 'autosdlc.db'));
      try {
        const bus = new EventBus(store, resolve(dataDir, 'events'));
        const events = bus.replay(store.rootRunId(runId));
        if (events.length === 0) {
          log.warn('no events recorded for that run', { runId });
          return;
        }
        const start = events[0]!.ts;
        for (const e of events) {
          const offset = `+${((e.ts - start) / 1000).toFixed(1)}s`.padStart(8);
          console.log(`${offset}  ${e.type.padEnd(20)} ${JSON.stringify(e.payload)}`);
        }
        log.info('replayed from JSONL', { runId, events: events.length });
      } finally {
        store.close();
      }
    },
  },

  'runner:demo': { summary: 'Stream a live claude -p run as typed events', milestone: 'M1' },
  'jira:ping': { summary: 'Verify Jira auth and project reachability', milestone: 'M2' },
  'jira:comment': { summary: 'Post an ADF comment: jira:comment <KEY> <text>', milestone: 'M2' },
  'jira:move': { summary: 'Transition an issue: jira:move <KEY> <status>', milestone: 'M2' },
  'jira:child': { summary: 'Create a child story: jira:child <EPIC-KEY> <title>', milestone: 'M2' },
  'seed-jira': { summary: 'Create project statuses and a sample epic', milestone: 'M2' },
  story: { summary: 'Run one story through the pipeline: story <KEY>', milestone: 'M3' },
  epic: { summary: 'Decompose and dispatch an epic: epic <KEY>', milestone: 'M5' },
  'reset-demo': { summary: 'Reset demo-app, branches, and Jira to a clean slate', milestone: 'M7' },
};

function usage(): void {
  console.log('\nAutoSDLC — usage: npm run cli -- <command> [args]\n');
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  for (const [name, cmd] of Object.entries(COMMANDS)) {
    const status = cmd.run ? '' : `  (not built yet — ${cmd.milestone})`;
    console.log(`  ${name.padEnd(width)}  ${cmd.summary}${status}`);
  }
  console.log('');
}

async function main(): Promise<void> {
  const [name, ...args] = process.argv.slice(2);
  if (!name || name === '--help' || name === '-h') return usage();

  const command = COMMANDS[name];
  if (!command) {
    log.error(`unknown command: ${name}`);
    usage();
    process.exitCode = 1;
    return;
  }
  if (!command.run) {
    log.warn(`'${name}' arrives in ${command.milestone}`, { summary: command.summary });
    process.exitCode = 1;
    return;
  }
  await command.run(args);
}

main().catch((err) => {
  log.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
