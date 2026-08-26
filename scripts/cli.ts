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
  Governor,
  computeMetrics,
  jqlProjectClause,
  loadConfig,
  loadRegistry,
  loadTargetContract,
  newId,
  ROOT_DIR,
} from '@autosdlc/core';
import {
  enabledProjects,
  projectKeyOf,
} from '@autosdlc/core';
import { runStep, usageOf } from '@autosdlc/runner';
import {
  JiraClient,
  JiraTicketSource,
  adf,
  buildTriggerJql,
  moveTo,
  planStatuses,
  projectStatuses,
  type StatusPlan,
} from '@autosdlc/connectors';
import { runStory } from '@autosdlc/orchestrator/story-machine.ts';
import { runEpic } from '@autosdlc/orchestrator/epic-machine.ts';
import { executeReset, planReset } from '@autosdlc/orchestrator/reset-demo.ts';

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
    case 'run.started':
      return `${p.issueKey} ${p.summary ?? ''}`;
    case 'agent.verdict':
      return `${p.agent}: ${p.verdict ?? (p.amended ? 'criteria amended' : 'criteria confirmed')}` +
        `${p.blocking !== undefined ? `  blocking=${p.blocking}/${p.findings}` : ''}` +
        `${p.passed !== undefined ? `  ${p.passed} passed, ${p.failed} failed, ${p.unverified} unverified` : ''}` +
        `${p.openQuestions ? `  openQuestions=${p.openQuestions}` : ''}`;
    case 'run.finished':
      // Epic and story runs finish with different payloads; rendering an epic
      // with the story shape printed "tests=FAILING" on a successful epic.
      return p.stories !== undefined
        ? `epic complete: ${p.completed}/${p.stories} stories`
        : `PR ${p.prUrl}  tests=${p.testsGreen ? 'green' : 'FAILING'}  review=${p.review}  qa=${p.qa}  commits=${p.commits}  rework=${p.reworkAttempts}`;
    case 'output.invalid':
      return `${p.agent} produced invalid output; asking for a repair`;
    case 'epic.decomposed':
      return `${p.stories} stories, order [${p.order}], openQuestions=${p.openQuestions}, outOfScope=${p.outOfScope}`;
    case 'story.created':
      return `${p.key} (ordinal ${p.ordinal}) ${p.title}`;
    case 'story.dispatched':
      return p.key ? `${p.key} — story ${p.index} of ${p.of}` : `${p.phase} ${p.attempt ?? ''}`;
    case 'story.skipped':
      return `${p.key} ${p.reason}`;
    case 'run.failed':
      return `BLOCKED ${p.reason}`;
    case 'jira.transition':
      return `${p.key ?? ''} -> ${p.to}`;
    case 'git.commit':
      return `${p.event} ${p.branch ?? p.sha ?? ''} ${p.count ? `(${p.count} commits, ${p.stat ?? ''})` : ''}`.trim();
    case 'pr.opened':
      return `#${p.number} ${p.url}${p.reused ? ' (reused)' : ''}`;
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
      console.log(`  api-equiv     $${usageOf(result.result).estCostUsd.toFixed(4)} (not billed; plan allocation)`);
      console.log(`  duration      ${(result.durationMs / 1000).toFixed(1)}s\n`);

      if (result.status !== 'ok' && result.status !== 'aborted') process.exitCode = 1;
    },
  },
  'jira:ping': {
    summary: 'Verify Jira auth, project reachability, and the status workflow',
    run: async () => {
      const config = loadConfig();
      const registry = loadRegistry();
      const client = new JiraClient(config.jira, { log });

      const me = await client.myself();
      console.log(`\n  account   ${me.displayName} <${me.emailAddress ?? '?'}>`);
      console.log(`  site      ${config.jira.baseUrl}`);

      for (const entry of enabledProjects(registry)) {
        const project = await client.project(entry.jiraProject);
        const statuses = await projectStatuses(client, entry.jiraProject);
        const plan = planStatuses(statuses);

        console.log(`\n  ${project.key}  ${project.name}  [${project.style ?? '?'}]`);
        console.log(`    statuses   ${statuses.join(', ')}`);

        if (plan.missing.length === 0) {
          console.log(`    workflow   complete`);
        } else {
          console.log(`    MISSING    ${plan.missing.join(', ')}`);
          for (const d of plan.degraded) {
            console.log(`      ${d.state.padEnd(12)} wants "${d.wanted}", falling back to "${d.using}"`);
          }
        }
      }

      const jql = buildTriggerJql(registry, config.trigger);
      console.log(`\n  trigger   ${jql}`);
      const source = new JiraTicketSource(client);
      const hits = await source.findTriggered(jql);
      console.log(`  matching  ${hits.length} epic(s)${hits.length ? ': ' + hits.map((h) => h.key).join(', ') : ''}\n`);
    },
  },

  'jira:comment': {
    summary: 'Post an ADF comment: jira:comment <KEY> <text>',
    run: async ([key, ...rest]) => {
      if (!key || rest.length === 0) throw new Error('usage: npm run cli -- jira:comment <KEY> <text>');
      const client = new JiraClient(loadConfig().jira, { log });
      const body = adf.doc(
        adf.panel('info', adf.p(adf.strong('AutoSDLC'), ' ', rest.join(' '))),
        adf.p('Posted by ', adf.code('npm run cli -- jira:comment')),
      );
      await client.addComment(key, body);
      log.info('comment posted', { key });
    },
  },

  'jira:move': {
    summary: 'Transition an issue: jira:move <KEY> <status>',
    run: async ([key, ...rest]) => {
      const target = rest.join(' ');
      if (!key || !target) throw new Error('usage: npm run cli -- jira:move <KEY> <status>');
      const client = new JiraClient(loadConfig().jira, { log });
      const moved = await moveTo(client, key, target);
      log.info(moved ? 'transitioned' : 'already in that status', { key, status: target });
    },
  },

  'jira:child': {
    summary: 'Create a child story: jira:child <EPIC-KEY> <title>',
    run: async ([parentKey, ...rest]) => {
      const title = rest.join(' ');
      if (!parentKey || !title) throw new Error('usage: npm run cli -- jira:child <EPIC-KEY> <title>');

      const projectKey = projectKeyOf(parentKey);
      if (!projectKey) throw new Error(`Not an issue key: ${parentKey}`);

      const source = new JiraTicketSource(new JiraClient(loadConfig().jira, { log }));
      const [key] = await source.createChildren(parentKey, projectKey, [
        {
          summary: title,
          description: adf.doc(
            adf.p('Created by AutoSDLC as a connector smoke test.'),
            adf.heading(3, 'Acceptance criteria'),
            adf.bullets(['This story is linked to its parent epic', 'It can be deleted safely']),
          ),
          labels: ['autosdlc'],
        },
      ]);
      log.info('child story created', { key, parent: parentKey });
    },
  },

  'seed-jira': { summary: 'Create project statuses and a sample epic', milestone: 'M2' },
  story: {
    summary: 'Run one story: story <KEY> [--stop-after REFINE|BUILD|REVIEW|TEST]',
    run: async (args) => {
      const issueKey = args[0];
      if (!issueKey) throw new Error('usage: npm run cli -- story <KEY> [--stop-after PHASE]');
      const stopIndex = args.indexOf('--stop-after');
      const stopAfter = stopIndex === -1 ? undefined : (args[stopIndex + 1] as 'BUILD');

      const config = loadConfig();
      const registry = loadRegistry();
      const store = new Store(config.paths.db);
      const bus = new EventBus(store, config.paths.events);
      const client = new JiraClient(config.jira, { log: log.child('jira') });
      const source = new JiraTicketSource(client);

      const projectKey = projectKeyOf(issueKey)!;
      const statusPlan = planStatuses(await projectStatuses(client, projectKey));
      if (statusPlan.missing.length > 0) {
        log.warn('board is missing statuses; states share columns', { missing: statusPlan.missing });
      }

      const controller = new AbortController();
      const onSigint = () => {
        log.warn('abort requested; stopping the agent');
        controller.abort();
      };
      process.once('SIGINT', onSigint);

      const started = Date.now();
      try {
        const governor = new Governor({
          store,
          log: log.child('gov'),
          maxStepsPerDay: config.governance.maxStepsPerDay,
        });
        const usage = governor.usage();
        log.info('step quota', usage);

        const result = await runStory(issueKey, {
          config, registry, store, bus, source, governor, log: log.child('story'), statusPlan,
          stopAfter,
          signal: controller.signal,
          onEvent: (type: string, payload: Record<string, unknown>) => {
            const at = `+${((Date.now() - started) / 1000).toFixed(1)}s`.padStart(8);
            console.log(`${at}  ${type.padEnd(16)} ${summarize(type, payload)}`);
          },
        });

        console.log(`\n  status  ${result.status}`);
        if (result.prUrl) console.log(`  PR      ${result.prUrl}`);
        if (result.reason) console.log(`  reason  ${result.reason}`);
        console.log(`  run     ${result.run.id}`);
        console.log(`  api-equiv  $${result.run.estCostUsd.toFixed(4)}  (NOT billed — runs on your Claude plan)`);
        console.log(`  time    ${((Date.now() - started) / 1000).toFixed(0)}s\n`);

        if (result.status !== 'done') process.exitCode = 1;
      } finally {
        process.off('SIGINT', onSigint);
        store.close();
      }
    },
  },
  epic: {
    summary: 'Decompose and dispatch an epic: epic <KEY> [--decompose-only]',
    run: async (args) => {
      const issueKey = args[0];
      if (!issueKey) throw new Error('usage: npm run cli -- epic <KEY> [--decompose-only]');

      const config = loadConfig();
      const registry = loadRegistry();
      const store = new Store(config.paths.db);
      const bus = new EventBus(store, config.paths.events);
      const client = new JiraClient(config.jira, { log: log.child('jira') });
      const source = new JiraTicketSource(client);
      const statusPlan = planStatuses(await projectStatuses(client, projectKeyOf(issueKey)!));

      const governor = new Governor({
        store, log: log.child('gov'), maxStepsPerDay: config.governance.maxStepsPerDay,
      });
      log.info('step quota', governor.usage());

      const controller = new AbortController();
      const onSigint = () => {
        log.warn('abort requested; stopping after the current agent');
        controller.abort();
      };
      process.once('SIGINT', onSigint);

      const started = Date.now();
      try {
        const result = await runEpic(issueKey, {
          config, registry, store, bus, source, governor, log: log.child('epic'), statusPlan,
          decomposeOnly: args.includes('--decompose-only'),
          signal: controller.signal,
          onEvent: (type: string, payload: Record<string, unknown>) => {
            const at = `+${((Date.now() - started) / 1000).toFixed(0)}s`.padStart(7);
            console.log(`${at}  ${type.padEnd(16)} ${summarize(type, payload)}`);
          },
        });

        console.log(`\n  epic     ${issueKey}  ${result.status}`);
        if (result.reason) console.log(`  reason   ${result.reason}`);
        for (const story of result.stories) {
          const state = story.alreadyDone
            ? 'was done'
            : story.skipped
              ? 'skipped'
              : (story.result?.status ?? 'not run');
          console.log(`    ${story.key.padEnd(8)} ${state.padEnd(8)} ${story.title}`);
          if (story.result?.prUrl) console.log(`             ${story.result.prUrl}`);
        }
        const total = result.stories.reduce((sum, s) => sum + (s.result?.run.estCostUsd ?? 0), 0);
        console.log(`\n  run      ${result.run.id}`);
        console.log(`  api-equiv $${(result.run.estCostUsd + total).toFixed(4)}  (NOT billed — runs on your Claude plan)`);
        console.log(`  time     ${((Date.now() - started) / 60000).toFixed(1)} min\n`);

        if (result.status !== 'done') process.exitCode = 1;
      } finally {
        process.off('SIGINT', onSigint);
        store.close();
      }
    },
  },
  metrics: {
    summary: 'What the runs so far actually show',
    run: () => {
      const config = loadConfig();
      const store = new Store(config.paths.db);
      try {
        const m = computeMetrics(store);
        const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(0)}%`);
        const usd = (v: number | null) => (v === null ? '—' : `$${v.toFixed(2)}`);
        const mins = (v: number | null) => (v === null ? '—' : `${(v / 60000).toFixed(1)} min`);

        console.log(`\n  EPICS      ${m.epics.done}/${m.epics.total} done  ·  success ${pct(m.epics.successRate)}`);
        console.log(`             avg ${m.epics.avgStoriesPerEpic?.toFixed(1) ?? '—'} stories  ·  ${usd(m.epics.avgApiEquivUsd)}  ·  ${mins(m.epics.avgDurationMs)}`);

        console.log(`\n  STORIES    ${m.stories.done}/${m.stories.total} done  ·  success ${pct(m.stories.successRate)}`);
        console.log(`             avg ${usd(m.stories.avgApiEquivUsd)}  ·  ${mins(m.stories.avgDurationMs)}`);
        console.log(`             rework ${m.stories.reworked} of ${m.stories.total} (${pct(m.stories.reworkRate)})`);

        console.log(`\n  AGENTS`);
        console.log(`    ${'role'.padEnd(14)}${'steps'.padStart(6)}${'ok'.padStart(5)}${'avg time'.padStart(11)}${'avg tokens'.padStart(12)}${'spend'.padStart(9)}${'share'.padStart(8)}`);
        for (const a of m.agents) {
          console.log(
            `    ${a.agent.padEnd(14)}${String(a.steps).padStart(6)}${String(a.ok).padStart(5)}` +
            `${(`${(a.avgDurationMs / 1000).toFixed(0)}s`).padStart(11)}${Math.round(a.avgTokens).toLocaleString().padStart(12)}` +
            `${usd(a.totalApiEquivUsd).padStart(9)}${pct(a.shareOfSpend).padStart(8)}`,
          );
        }

        console.log(`\n  QUALITY`);
        console.log(`    BA amended criteria      ${m.quality.amendedRefinements}/${m.quality.refinements}  (${pct(m.quality.amendmentRate)})`);
        console.log(`    Reviews approved         ${m.quality.reviewsApproved}  ·  changes requested ${m.quality.reviewsRequestingChanges}`);
        console.log(`    Blocking findings        ${m.quality.blockingFindings}`);
        console.log(`    QA pass / fail           ${m.quality.qaPassed} / ${m.quality.qaFailed}`);
        console.log(`    QA unverified findings   ${m.quality.unverifiedFindings}`);

        console.log(`\n  GOVERNANCE`);
        console.log(`    Human interventions      ${m.governance.humanInterventions}`);
        console.log(`    Policy denials           ${m.governance.totalDenials}`);
        for (const [rule, count] of Object.entries(m.governance.denialsByRule)) {
          console.log(`      ${rule.padEnd(30)} ${count}`);
        }
        console.log(`    Invalid-output repairs   ${m.governance.invalidOutputRepairs}`);
        console.log(`    Rate-limit waits         ${m.governance.rateLimitWaits}`);

        console.log(`\n  SPEND      ${usd(m.spend.totalApiEquivUsd)} api-equivalent  ·  ${m.spend.stepsLast24h} steps in 24h`);
        console.log(`             ${m.spend.note}\n`);
      } finally {
        store.close();
      }
    },
  },

  'reset-demo': {
    summary: 'Reset Jira, branches, and local state. --apply to execute, --git to roll back main',
    run: async (args) => {
      const apply = args.includes('--apply');
      const resetGit = args.includes('--git');

      const config = loadConfig();
      const registry = loadRegistry();
      const client = new JiraClient(config.jira, { log: log.child('jira') });
      const source = new JiraTicketSource(client);

      const statusPlans = new Map<string, StatusPlan>();
      for (const project of enabledProjects(registry)) {
        statusPlans.set(project.jiraProject, planStatuses(await projectStatuses(client, project.jiraProject)));
      }

      const options = { config, registry, source, statusPlans, log: log.child('reset'), resetGit, dryRun: !apply };
      const plan = await planReset(options);

      console.log(`\n  ${apply ? 'RESETTING' : 'DRY RUN — nothing will change'}\n`);
      console.log(`  Delete stories        ${plan.deleteIssues.join(', ') || '(none)'}`);
      console.log(`  Reset epics           ${plan.resetEpics.join(', ') || '(none)'}`);
      console.log(`  Close pull requests   ${plan.closePullRequests.map((n) => `#${n}`).join(', ') || '(none)'}`);
      console.log(`  Delete branches       ${plan.deleteBranches.join(', ') || '(none)'}`);
      console.log(`  Remove worktrees      ${plan.removeWorktrees.length}`);
      console.log(`  Roll back main        ${plan.gitRollback ? `${plan.gitRollback.from} -> ${plan.gitRollback.to}` : resetGit ? '(no baseline found)' : '(not requested; pass --git)'}`);
      console.log(`  Clear local state     ${plan.clearLocalPaths.length} directories\n`);

      if (!apply) {
        console.log('  Re-run with --apply to execute.\n');
        return;
      }

      await executeReset(options, plan);
      log.info('reset complete');
    },
  },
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
