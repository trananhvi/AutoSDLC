import { resolve } from 'node:path';
import {
  ROOT_DIR,
  branchNameFor,
  loadTargetContract,
  projectPath,
  resolveProject,
  type Config,
  type EventBus,
  type Logger,
  type ProjectRegistry,
  type Run,
  type Store,
} from '@autosdlc/core';
import {
  GitHubClient,
  adf,
  commitAll,
  commitsSince,
  createWorkspace,
  diffStat,
  changedFiles,
  pushBranch,
  runCommand,
  type TicketSource,
} from '@autosdlc/connectors';
import { ROLES, buildContextPack, buildStoryPrompt, writeContextPack } from '@autosdlc/agents';
import { runStep, usageOf } from '@autosdlc/runner';
import type { StatusPlan } from '@autosdlc/connectors';

export interface DevStoryDeps {
  config: Config;
  registry: ProjectRegistry;
  store: Store;
  bus: EventBus;
  source: TicketSource;
  log: Logger;
  statusPlan: StatusPlan;
  signal?: AbortSignal;
  /** Streams events to a terminal when run from the CLI. */
  onEvent?(type: string, payload: Record<string, unknown>): void;
}

export interface DevStoryResult {
  run: Run;
  prUrl: string | null;
  status: 'done' | 'blocked';
  reason?: string;
}

/**
 * One story, Developer agent only: worktree → agent → commit → push → PR.
 *
 * This is M3's whole point. Review and QA join in M4; keeping the sequence
 * separate first makes it possible to watch the Developer's behaviour without
 * three other agents' output interleaved.
 */
export async function runDevStory(issueKey: string, deps: DevStoryDeps): Promise<DevStoryResult> {
  const { config, registry, store, bus, source, log, statusPlan } = deps;

  const project = resolveProject(registry, issueKey);
  if (!project) throw new Error(`No registry entry for ${issueKey}. Check autosdlc.projects.json.`);
  if (!config.github) throw new Error('GITHUB_TOKEN is not set; a pull request cannot be opened.');

  const repoPath = projectPath(project);
  const { contract } = loadTargetContract(repoPath);
  const ticket = await source.get(issueKey);

  const run = store.createRun({
    kind: 'story',
    issueKey,
    title: ticket.summary,
    state: 'BUILD',
  });

  const emit = (type: Parameters<EventBus['emit']>[0]['type'], payload: Record<string, unknown> = {}) => {
    bus.emit({ runId: run.id, type, payload });
    deps.onEvent?.(type, payload);
  };

  emit('run.started', { issueKey, summary: ticket.summary, project: project.jiraProject });

  const branch = branchNameFor(contract, issueKey);
  let workspace: Awaited<ReturnType<typeof createWorkspace>> | undefined;

  const blocked = async (reason: string): Promise<DevStoryResult> => {
    log.warn('story blocked', { issueKey, reason });
    emit('run.failed', { reason });
    store.finishRun(run.id, 'blocked', 'NEEDS_HUMAN', reason);
    await safely(log, () => source.moveTo(issueKey, statusPlan.map.NEEDS_HUMAN));
    await safely(log, () =>
      source.comment(
        issueKey,
        adf.doc(
          adf.panel('warning', adf.p(adf.strong('AutoSDLC needs a human.'))),
          adf.p(reason),
          adf.p('Run ', adf.code(run.id)),
        ),
      ),
    );
    return { run: store.getRun(run.id)!, prUrl: null, status: 'blocked', reason };
  };

  try {
    await source.moveTo(issueKey, statusPlan.map.BUILD);
    emit('jira.transition', { key: issueKey, to: statusPlan.map.BUILD });

    // ── worktree ────────────────────────────────────────────────────────────
    workspace = await createWorkspace({
      repoPath,
      worktreeRoot: config.paths.workspaces,
      projectKey: project.jiraProject,
      runId: run.id,
      branch,
      baseBranch: project.baseBranch,
      remote: config.git.remote,
    });
    log.info('worktree ready', { path: workspace.path, branch, base: workspace.baseSha.slice(0, 8) });
    emit('git.commit', { event: 'worktree.created', branch, baseSha: workspace.baseSha });

    // A fresh worktree has no node_modules; the agent cannot install from the
    // network, so the orchestrator does it first.
    if (contract.installCommand) {
      const install = await runCommand(workspace.path, contract.installCommand, { timeoutMs: 600_000 });
      if (install.code !== 0) {
        return await blocked(`Dependency install failed: ${install.stderr.trim().slice(0, 400)}`);
      }
      log.info('dependencies installed', { seconds: Math.round(install.durationMs / 1000) });
    }

    writeContextPack(
      workspace.path,
      buildContextPack({ project, contract, worktreePath: workspace.path, ticket }),
    );

    // ── the agent ───────────────────────────────────────────────────────────
    const role = ROLES.dev;
    const step = store.createStep(run.id, role.role, 'BUILD', role.model);

    const result = await runStep({
      runId: run.id,
      stepId: step.id,
      agent: role.role,
      prompt: buildStoryPrompt(ticket),
      cwd: workspace.path,
      runtimeDir: config.paths.runtime,
      hookScriptPath: resolve(ROOT_DIR, 'scripts', 'hook.js'),
      policy: {
        worktreePath: workspace.path,
        baseBranch: project.baseBranch,
        protectedPaths: contract.protectedPaths,
        testsGreen: false,
        allowPush: role.allowPush,
      },
      model: role.model,
      permissionMode: role.permissionMode,
      allowedTools: role.allowedTools,
      disallowedTools: role.disallowedTools,
      appendSystemPromptFile: role.promptFile,
      maxTurns: role.maxTurns,
      timeoutMs: config.governance.stepTimeoutMs,
      signal: deps.signal,
      onEvent: ({ type, payload }) => {
        bus.emit({ runId: run.id, stepId: step.id, type, payload });
        deps.onEvent?.(type, payload);
      },
    });

    const usage = usageOf(result.result);
    store.finishStep(step.id, {
      status: result.status,
      exitCode: result.exitCode,
      sessionId: result.sessionId,
      model: role.model,
      verdict: `${result.denials.length} denial(s)`,
      ...usage,
    });

    if (result.status === 'auth_failed') {
      throw new Error('Claude authentication failed. Run `claude login` with your subscription.');
    }
    if (result.status !== 'ok') {
      return await blocked(`Developer agent ended as "${result.status}".`);
    }

    // ── what did it actually produce? ───────────────────────────────────────
    const swept = await commitAll(workspace.path, `chore: sweep uncommitted work for ${issueKey}`);
    if (swept) {
      // Worth seeing: an agent that never commits is a prompt problem.
      log.warn('agent left uncommitted work; swept into a commit', { issueKey, sha: swept.slice(0, 8) });
      emit('git.commit', { event: 'swept', sha: swept });
    }

    const commits = await commitsSince(workspace.path, workspace.baseSha);
    if (commits.length === 0) {
      return await blocked('The Developer agent finished without committing anything.');
    }

    const files = await changedFiles(workspace.path, workspace.baseSha);
    const stat = await diffStat(workspace.path, workspace.baseSha);
    emit('git.commit', { event: 'commits', count: commits.length, files, stat });

    // Independent verification: the orchestrator runs the tests itself rather
    // than believing the agent's report of them.
    const tests = await runCommand(workspace.path, contract.testCommand, { timeoutMs: 600_000 });
    const testsGreen = tests.code === 0;
    emit('tool.post', {
      toolName: 'orchestrator:test',
      output: (tests.stdout + tests.stderr).trim().slice(-1500),
      green: testsGreen,
    });
    log.info(testsGreen ? 'tests pass' : 'TESTS FAIL', { code: tests.code });

    // ── publish ─────────────────────────────────────────────────────────────
    await pushBranch(workspace.path, config.git.remote, branch);
    emit('git.commit', { event: 'pushed', branch });

    const github = new GitHubClient(config.github.token, project.owner, project.repo);
    const existing = await github.findOpenPullRequest(branch);
    const pr =
      existing ??
      (await github.createPullRequest({
        title: `${issueKey}: ${ticket.summary}`,
        head: branch,
        base: project.baseBranch,
        body: pullRequestBody({ issueKey, ticket: ticket.summary, run: run.id, commits, stat, testsGreen, denials: result.denials.length, jiraBase: config.jira.baseUrl }),
      }));
    emit('pr.opened', { number: pr.number, url: pr.url, reused: Boolean(existing) });
    store.addArtifact(run.id, 'pr', null, pr.url);

    // ── report back to Jira ─────────────────────────────────────────────────
    await source.comment(
      issueKey,
      adf.doc(
        adf.panel(
          testsGreen ? 'success' : 'warning',
          adf.p(adf.strong('AutoSDLC'), ' opened ', adf.link(`PR #${pr.number}`, pr.url)),
        ),
        adf.p(`${commits.length} commit(s), ${files.length} file(s) changed. Tests: ${testsGreen ? 'passing' : 'FAILING'}.`),
        adf.bullets(files.slice(0, 15).map((f) => f)),
        adf.p('Run ', adf.code(run.id)),
      ),
    );
    await source.moveTo(issueKey, statusPlan.map.REVIEW);
    emit('jira.transition', { key: issueKey, to: statusPlan.map.REVIEW });

    store.finishRun(run.id, 'done', 'REVIEW');
    emit('run.finished', { prUrl: pr.url, testsGreen, commits: commits.length });

    return { run: store.getRun(run.id)!, prUrl: pr.url, status: 'done' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return await blocked(message);
  } finally {
    // The worktree is kept on purpose: it is the evidence. `reset-demo` clears
    // them, and M4's rework loop reuses them.
    if (workspace) log.info('worktree retained for inspection', { path: workspace.path });
  }
}

function pullRequestBody(input: {
  issueKey: string;
  ticket: string;
  run: string;
  commits: Array<{ sha: string; subject: string }>;
  stat: string;
  testsGreen: boolean;
  denials: number;
  jiraBase: string;
}): string {
  return [
    `## ${input.issueKey}: ${input.ticket}`,
    '',
    `[View in Jira](${input.jiraBase}/browse/${input.issueKey})`,
    '',
    '### Commits',
    ...input.commits.map((c) => `- \`${c.sha.slice(0, 8)}\` ${c.subject}`),
    '',
    '### Changes',
    '```',
    input.stat || '(no diff)',
    '```',
    '',
    '### Verification',
    `- Test suite (run by the orchestrator, not self-reported): **${input.testsGreen ? 'passing' : 'FAILING'}**`,
    `- Policy denials during the run: **${input.denials}**`,
    '',
    '---',
    `Generated by AutoSDLC, run \`${input.run}\`. Written by an agent; review accordingly.`,
  ].join('\n');
}

async function safely(log: Logger, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    log.warn('cleanup step failed', { err: err instanceof Error ? err.message : String(err) });
  }
}
