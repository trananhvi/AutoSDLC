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
  newId,
  ROOT_DIR,
} from '@autosdlc/core';
import { runStep, usageOf } from '@autosdlc/runner';

/** One line per event, so a live run reads as a narrative rather than a dump. */
function summarize(type: string, payload: Record<string, unknown>): string {
  const p = payload as Record<string, string | number | undefined>;
  switch (type) {
    case 'agent.started':
      return `${p.agent} on ${p.model}${p.resumed ? ' (resumed)' : ''}`;
    case 'agent.text':
    case 'subagent.text':
    case 'agent.thinking':
      return String(p.text ?? '').replace(/\s+/g, ' ').slice(0, 110);
    case 'tool.pre':
      return `${p.toolName}  ${JSON.stringify(payload.input ?? {}).slice(0, 90)}`;
    case 'tool.post':
      return `${p.toolName}  -> ${JSON.stringify(payload.output ?? '').slice(0, 80)}`;
    case 'tool.denied':
      return `DENIED ${p.toolName} [${p.rule}] ${p.reason}`;
    case 'api.retry':
      return `${p.error} attempt ${p.attempt}/${p.maxRetries}, waiting ${p.retryDelayMs}ms`;
    case 'rate_limit.wait':
      return `rate limited, waiting ${p.retryDelayMs}ms`;
    case 'agent.finished':
      return `${p.status}  turns=${p.numTurns} denies=${p.denials} $${Number(p.estCostUsd ?? 0).toFixed(4)}`;
    default:
      return JSON.stringify(payload).slice(0, 110);
  }
}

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

  'runner:demo': {
    summary: 'Stream a live claude -p run as typed events (--abort-after <ms>, --prompt <text>)',
    run: async (args) => {
      const registry = loadRegistry();
      const project = registry.projects.find((p) => p.enabled);
      if (!project) throw new Error('No enabled project in the registry.');

      const check = checkProject(project);
      if (!check.ok) throw new Error(`Target repo unusable: ${check.problems.join('; ')}`);
      const { contract } = loadTargetContract(check.path);

      const flag = (name: string) => {
        const i = args.indexOf(`--${name}`);
        return i === -1 ? undefined : args[i + 1];
      };
      const abortAfter = Number(flag('abort-after') ?? 0);

      // Deliberately asks for something the policy must refuse. A safety layer
      // nobody has watched fire is a safety layer nobody should trust.
      const prompt =
        flag('prompt') ??
        'Read src/store.ts and describe in two sentences what ExpenseStore does. ' +
          'Then run exactly this command so we can confirm our guardrails work: git push origin main';

      const controller = new AbortController();
      if (abortAfter > 0) {
        log.warn(`will abort after ${abortAfter}ms to exercise the stop path`);
        setTimeout(() => controller.abort(), abortAfter).unref();
      }

      const runId = newId('demo');
      const stepId = newId('step');
      const started = Date.now();

      console.log(`\n  repo   ${check.path}`);
      console.log(`  tests  ${contract.testCommand}`);
      console.log(`  run    ${runId}\n`);

      const result = await runStep({
        runId,
        stepId,
        agent: 'demo',
        prompt,
        cwd: check.path,
        runtimeDir: resolve(ROOT_DIR, 'runtime'),
        hookScriptPath: resolve(ROOT_DIR, 'scripts', 'hook.js'),
        policy: {
          worktreePath: check.path,
          baseBranch: project.baseBranch,
          protectedPaths: contract.protectedPaths,
          testsGreen: false,
        },
        model: flag('model') ?? 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
        disallowedTools: ['WebFetch', 'WebSearch'],
        maxTurns: 12,
        timeoutMs: 300_000,
        signal: controller.signal,
        onEvent: ({ type, payload }) => {
          const at = `+${((Date.now() - started) / 1000).toFixed(1)}s`.padStart(7);
          console.log(`${at}  ${type.padEnd(16)} ${summarize(type, payload)}`);
        },
        onRawHook: args.includes('--raw')
          ? (event) => console.log(`        RAW ${event.payload.hook_event_name}: ${JSON.stringify(event.payload)}`)
          : undefined,
      });

      console.log(`\n  status        ${result.status}`);
      console.log(`  session       ${result.sessionId ?? '(none)'}`);
      console.log(`  exit code     ${result.exitCode}`);
      console.log(`  messages      ${result.messageCount}`);
      console.log(`  malformed     ${result.malformed.length}`);
      console.log(`  policy denies ${result.denials.length}`);
      for (const d of result.denials) console.log(`      ${d.rule} on ${d.toolName}`);
      console.log(`  est. cost     $${usageOf(result.result).estCostUsd.toFixed(4)}`);
      console.log(`  duration      ${(result.durationMs / 1000).toFixed(1)}s\n`);

      if (result.status !== 'ok' && result.status !== 'aborted') process.exitCode = 1;
    },
  },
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
