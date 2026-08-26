import { resolve } from 'node:path';
import {
  Governor,
  ROOT_DIR,
  branchNameFor,
  loadTargetContract,
  projectPath,
  resolveProject,
  type AgentRole,
  type Config,
  type EventBus,
  type EventType,
  type Logger,
  type ProjectRegistry,
  type Run,
  type Store,
  type TargetContract,
} from '@autosdlc/core';
import {
  GitHubClient,
  adf,
  changedFiles,
  commitAll,
  commitsSince,
  createWorkspace,
  diffStat,
  pushBranch,
  runCommand,
  type StatusPlan,
  type Ticket,
  type TicketSource,
  type Workspace,
} from '@autosdlc/connectors';
import {
  ARTIFACTS,
  ROLES,
  blockingFindings,
  buildContextPack,
  buildStoryPrompt,
  ensureArtifactDir,
  readArtifact,
  repairPrompt,
  unverifiedFindings,
  verifiedFindings,
  writeContextPack,
  type Review,
  type RoleConfig,
  type Story,
  type TestReport,
} from '@autosdlc/agents';
import { runStep, usageOf, type StepResult } from '@autosdlc/runner';
import type { z } from 'zod';

export interface StoryDeps {
  config: Config;
  registry: ProjectRegistry;
  store: Store;
  bus: EventBus;
  source: TicketSource;
  governor: Governor;
  log: Logger;
  statusPlan: StatusPlan;
  signal?: AbortSignal;
  /**
   * The epic this story belongs to, set at creation rather than afterwards.
   *
   * `EventBus` resolves a run's root once, on its first event. Parenting the
   * story later meant every story event was filed under the story instead of
   * the epic — so "one JSONL replays the whole feature" was not true, and
   * epic-level metrics counted nothing.
   */
  parentRunId?: string;
  ordinal?: number;
  /** Stop after this phase. `dev` reproduces the M3 behaviour. */
  stopAfter?: 'REFINE' | 'BUILD' | 'REVIEW' | 'TEST';
  onEvent?(type: string, payload: Record<string, unknown>): void;
}

export interface StoryResult {
  run: Run;
  prUrl: string | null;
  status: 'done' | 'blocked';
  reason?: string;
  story?: Story;
  review?: Review;
  testReport?: TestReport;
}

/**
 * One story, all the way through: REFINE → BUILD → REVIEW → TEST → VERIFY.
 *
 * The pull request opens after BUILD rather than at the end, so review findings
 * and test reports land as comments on a PR a human can already read, and
 * rework pushes further commits onto it. That mirrors how a team actually
 * works, and it means a run that later blocks still leaves reviewable evidence.
 */
export async function runStory(issueKey: string, deps: StoryDeps): Promise<StoryResult> {
  const { config, registry, store, bus, source, governor, log, statusPlan } = deps;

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
    state: 'REFINE',
    parentRunId: deps.parentRunId ?? null,
    ordinal: deps.ordinal ?? null,
  });
  const emit = (type: EventType, payload: Record<string, unknown> = {}, stepId?: string) => {
    bus.emit({ runId: run.id, stepId, type, payload });
    deps.onEvent?.(type, payload);
  };

  emit('run.started', { issueKey, summary: ticket.summary, project: project.jiraProject });

  const branch = branchNameFor(contract, issueKey);
  const github = new GitHubClient(config.github.token, project.owner, project.repo);
  let workspace: Workspace | undefined;
  let prUrl: string | null = null;
  let prNumber: number | null = null;

  const blocked = async (reason: string): Promise<StoryResult> => {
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
          prUrl ? adf.p('Evidence so far: ', adf.link(`PR #${prNumber}`, prUrl)) : null,
          adf.p('Run ', adf.code(run.id)),
        ),
      ),
    );
    return { run: store.getRun(run.id)!, prUrl, status: 'blocked', reason };
  };

  /** Runs one agent, validates its artifact, and allows exactly one repair turn. */
  const runAgent = async <S extends z.ZodType>(
    role: RoleConfig,
    prompt: string,
    artifact: { file: string; schema: S } | null,
    testsGreen: boolean,
    resumeSessionId?: string,
  ): Promise<{ result: StepResult; data?: z.infer<S>; error?: string }> => {
    const phase = phaseOf(role.role);
    const step = store.createStep(run.id, role.role, phase, role.model);

    const invoke = (p: string, resume?: string) =>
      governor.run(`${issueKey}:${role.role}`, () =>
        runStep({
          runId: run.id,
          stepId: step.id,
          agent: role.role,
          prompt: p,
          cwd: workspace!.path,
          runtimeDir: config.paths.runtime,
          hookScriptPath: resolve(ROOT_DIR, 'scripts', 'hook.js'),
          policy: {
            worktreePath: workspace!.path,
            baseBranch: project.baseBranch,
            protectedPaths: contract.protectedPaths,
            testsGreen,
            allowPush: role.allowPush,
          },
          model: role.model,
          permissionMode: role.permissionMode,
          allowedTools: role.allowedTools,
          disallowedTools: role.disallowedTools,
          appendSystemPromptFile: role.promptFile,
          maxTurns: role.maxTurns,
          timeoutMs: config.governance.stepTimeoutMs,
          resumeSessionId: resume,
          signal: deps.signal,
          onEvent: ({ type, payload }) => emit(type, payload, step.id),
        }),
      );

    let result = await invoke(prompt, resumeSessionId);
    for (const retry of result.retries) {
      if (retry.error === 'rate_limit') governor.noteRateLimit(retry.retry_delay_ms);
    }

    let data: z.infer<S> | undefined;
    let error: string | undefined;

    if (artifact && result.status === 'ok') {
      const read = readArtifact(workspace!.path, contract.artifactDir, artifact.file, artifact.schema);
      if (read.ok) {
        data = read.data;
      } else {
        // One repair turn, resumed so the agent keeps its context of the work.
        emit('output.invalid', { agent: role.role, error: read.error }, step.id);
        log.warn('artifact rejected; asking for a repair', { agent: role.role });
        result = await invoke(
          repairPrompt(contract.artifactDir, artifact.file, read.error),
          result.sessionId ?? undefined,
        );
        const second = readArtifact(workspace!.path, contract.artifactDir, artifact.file, artifact.schema);
        if (second.ok) data = second.data;
        else error = second.error;
      }
    }

    store.finishStep(step.id, {
      status: error ? 'invalid_output' : result.status,
      exitCode: result.exitCode,
      sessionId: result.sessionId,
      model: role.model,
      verdict: error ? 'invalid output' : `${result.denials.length} denial(s)`,
      ...usageOf(result.result),
    });

    return { result, data, error };
  };

  try {
    // ── worktree ────────────────────────────────────────────────────────────
    await source.moveTo(issueKey, statusPlan.map.REFINE);
    emit('jira.transition', { key: issueKey, to: statusPlan.map.REFINE });

    workspace = await createWorkspace({
      repoPath,
      worktreeRoot: config.paths.workspaces,
      projectKey: project.jiraProject,
      runId: run.id,
      branch,
      baseBranch: project.baseBranch,
      remote: config.git.remote,
    });
    ensureArtifactDir(workspace.path, contract.artifactDir);
    log.info('worktree ready', { path: workspace.path, branch });

    if (contract.installCommand) {
      const install = await runCommand(workspace.path, contract.installCommand, { timeoutMs: 600_000 });
      if (install.code !== 0) return await blocked(`Dependency install failed: ${trim(install.stderr)}`);
    }

    writeContextPack(
      workspace.path,
      buildContextPack({ project, contract, worktreePath: workspace.path, ticket }),
    );

    // ── REFINE ──────────────────────────────────────────────────────────────
    store.setRunState(run.id, 'REFINE');
    const refine = await runAgent(
      ROLES['ba-refine'],
      refinePrompt(ticket, contract),
      ARTIFACTS.story,
      false,
    );
    if (refine.error) return await blocked(`BA could not produce valid output: ${refine.error}`);
    if (refine.result.status === 'auth_failed') throw new Error('Claude authentication failed.');
    const story = refine.data as Story | undefined;

    if (story) {
      emit('agent.verdict', {
        agent: 'ba-refine',
        amended: story.amended,
        criteria: story.acceptanceCriteria.length,
        openQuestions: story.openQuestions.length,
      });
      await safely(log, () => source.comment(issueKey, refineComment(story, run.id)));
    }
    if (deps.stopAfter === 'REFINE') {
      store.finishRun(run.id, 'done', 'REFINE');
      return { run: store.getRun(run.id)!, prUrl: null, status: 'done', story };
    }

    // ── BUILD ───────────────────────────────────────────────────────────────
    store.setRunState(run.id, 'BUILD');
    await source.moveTo(issueKey, statusPlan.map.BUILD);
    emit('jira.transition', { key: issueKey, to: statusPlan.map.BUILD });

    const dev = await runAgent(
      ROLES.dev,
      buildStoryPrompt(ticket, story?.acceptanceCriteria ?? []),
      null,
      false,
    );
    if (dev.result.status === 'auth_failed') throw new Error('Claude authentication failed.');
    if (dev.result.status !== 'ok') return await blocked(`Developer agent ended as "${dev.result.status}".`);
    let devSessionId = dev.result.sessionId;

    const published = await publish('BUILD');
    if (!published.ok) return await blocked(published.reason);
    if (deps.stopAfter === 'BUILD') {
      store.finishRun(run.id, 'done', 'REVIEW');
      return { run: store.getRun(run.id)!, prUrl, status: 'done', story };
    }

    // ── REVIEW, with rework ─────────────────────────────────────────────────
    let review: Review | undefined;
    for (let attempt = 0; ; attempt++) {
      store.setRunState(run.id, 'REVIEW');
      await source.moveTo(issueKey, statusPlan.map.REVIEW);
      emit('jira.transition', { key: issueKey, to: statusPlan.map.REVIEW });

      const reviewed = await runAgent(
        ROLES.reviewer,
        reviewPrompt(ticket, story, workspace.baseSha, contract),
        ARTIFACTS.review,
        false,
      );
      if (reviewed.error) return await blocked(`Reviewer could not produce valid output: ${reviewed.error}`);
      review = reviewed.data as Review;

      const blockers = blockingFindings(review);
      emit('agent.verdict', {
        agent: 'reviewer',
        verdict: review.verdict,
        findings: review.findings.length,
        blocking: blockers.length,
      });
      await safely(log, () => github.commentOnPullRequest(prNumber!, reviewComment(review!, run.id)));

      if (blockers.length === 0) break;

      if (attempt >= config.governance.maxReworkAttempts) {
        return await blocked(
          `Reviewer still reports ${blockers.length} blocking finding(s) after ` +
            `${config.governance.maxReworkAttempts} rework attempt(s).`,
        );
      }

      // Resume the Developer's own session: it still knows why it wrote the
      // code that way, which is both cheaper and better than starting cold.
      store.bumpAttempt(run.id);
      store.setRunState(run.id, 'BUILD');
      emit('story.dispatched', { phase: 'rework', attempt: attempt + 1, blocking: blockers.length });

      const rework = await runAgent(
        ROLES.dev,
        reworkPrompt(blockers),
        null,
        false,
        devSessionId ?? undefined,
      );
      if (rework.result.status !== 'ok') return await blocked(`Rework ended as "${rework.result.status}".`);
      devSessionId = rework.result.sessionId ?? devSessionId;

      const republished = await publish('REWORK');
      if (!republished.ok) return await blocked(republished.reason);
    }

    if (deps.stopAfter === 'REVIEW') {
      store.finishRun(run.id, 'done', 'REVIEW');
      return { run: store.getRun(run.id)!, prUrl, status: 'done', story, review };
    }

    // ── TEST ────────────────────────────────────────────────────────────────
    store.setRunState(run.id, 'TEST');
    await source.moveTo(issueKey, statusPlan.map.TEST);
    emit('jira.transition', { key: issueKey, to: statusPlan.map.TEST });

    const qa = await runAgent(ROLES.qa, qaPrompt(ticket, story, contract), ARTIFACTS.testReport, false);
    if (qa.error) return await blocked(`QA could not produce valid output: ${qa.error}`);
    const testReport = qa.data as TestReport;
    emit('agent.verdict', {
      agent: 'qa',
      verdict: testReport.verdict,
      passed: testReport.passed,
      failed: testReport.failed,
      verified: verifiedFindings(testReport).length,
      unverified: unverifiedFindings(testReport).length,
    });

    const afterQa = await publish('TEST');
    if (!afterQa.ok) return await blocked(afterQa.reason);

    // ── VERIFY ──────────────────────────────────────────────────────────────
    store.setRunState(run.id, 'VERIFY');
    const finalTests = await runCommand(workspace.path, contract.testCommand, { timeoutMs: 600_000 });
    const green = finalTests.code === 0;
    emit('tool.post', {
      toolName: 'orchestrator:test',
      green,
      output: trim(finalTests.stdout + finalTests.stderr, 1500),
    });

    await safely(log, () => github.commentOnPullRequest(prNumber!, qaComment(testReport, green, run.id)));
    await safely(log, () => source.comment(issueKey, storyDoneComment({ prUrl, prNumber, review, testReport, green, runId: run.id })));

    if (!green) {
      return await blocked('The test suite fails on the final verification run.');
    }
    if (testReport.verdict === 'fail') {
      return await blocked(`QA verdict is "fail": ${testReport.findings[0]?.description ?? 'see report'}`);
    }

    // ── MERGE ───────────────────────────────────────────────────────────────
    //
    // Sequential dispatch is built on the promise that story N starts from the
    // merged result of stories 1..N-1. Without this step that promise is a
    // fiction: the next story branches from a `main` that never received this
    // work. A live run proved it — the Developer on the next story found its
    // dependency sitting unmerged on another branch and cherry-picked it.
    //
    // Everything the policy demands before a merge is now true: the review
    // approved, QA passed, and the orchestrator ran the suite itself.
    if (config.governance.autoMerge) {
      try {
        await github.mergePullRequest(prNumber!, 'squash');
        emit('pr.merged', { number: prNumber, url: prUrl });
        log.info('merged', { pr: prNumber, issueKey });
      } catch (err) {
        // A merge conflict is a real outcome, not a crash: the story is built
        // and reviewed, it just cannot land unattended.
        return await blocked(
          `Could not merge PR #${prNumber}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      log.info('auto-merge disabled; leaving the PR open', { pr: prNumber });
    }

    await source.moveTo(issueKey, statusPlan.map.DONE);
    emit('jira.transition', { key: issueKey, to: statusPlan.map.DONE });
    store.finishRun(run.id, 'done', 'DONE');
    emit('run.finished', {
      prUrl,
      testsGreen: green,
      review: review?.verdict,
      blocking: review ? blockingFindings(review).length : 0,
      qa: testReport.verdict,
      commits: (await commitsSince(workspace.path, workspace.baseSha)).length,
      reworkAttempts: store.getRun(run.id)?.attempt ?? 0,
    });

    return { run: store.getRun(run.id)!, prUrl, status: 'done', story, review, testReport };
  } catch (err) {
    return await blocked(err instanceof Error ? err.message : String(err));
  }

  /** Sweeps, commits, pushes, and opens or reuses the pull request. */
  async function publish(phase: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const swept = await commitAll(workspace!.path, `chore: sweep uncommitted work (${phase})`);
    if (swept) {
      log.warn('agent left uncommitted work; swept', { phase, sha: swept.slice(0, 8) });
      emit('git.commit', { event: 'swept', phase, sha: swept });
    }

    const commits = await commitsSince(workspace!.path, workspace!.baseSha);
    if (commits.length === 0) {
      return { ok: false, reason: `No commits after ${phase}. The agent produced no work.` };
    }

    const files = await changedFiles(workspace!.path, workspace!.baseSha);
    const stat = await diffStat(workspace!.path, workspace!.baseSha);
    emit('git.commit', { event: 'commits', phase, count: commits.length, files: files.length, stat });

    await pushBranch(workspace!.path, config.git.remote, branch);
    emit('git.commit', { event: 'pushed', phase, branch });

    if (prNumber === null) {
      const existing = await github.findOpenPullRequest(branch);
      const pr =
        existing ??
        (await github.createPullRequest({
          title: `${issueKey}: ${ticket.summary}`,
          head: branch,
          base: project!.baseBranch,
          body: prBody(issueKey, ticket, run.id, config.jira.baseUrl),
        }));
      prNumber = pr.number;
      prUrl = pr.url;
      store.addArtifact(run.id, 'pr', null, pr.url);
      emit('pr.opened', { number: pr.number, url: pr.url, reused: Boolean(existing) });
    }
    return { ok: true };
  }
}

// ── prompts ──────────────────────────────────────────────────────────────────

function artifactRef(contract: TargetContract, file: string): string {
  return `${contract.artifactDir}/${file}`;
}

function refinePrompt(ticket: Ticket, contract: TargetContract): string {
  return [
    `Refine story ${ticket.key}: ${ticket.summary}`,
    '',
    '## Story as written',
    '',
    ticket.description.trim() || '(no description)',
    '',
    `Check it against the code as it is now, then write your result to ` +
      `\`${artifactRef(contract, ARTIFACTS.story.file)}\` as JSON with these fields:`,
    '',
    '```json',
    JSON.stringify(
      {
        acceptanceCriteria: ['each one checkable by running something'],
        testScenarios: ['scenario a test should cover'],
        amended: false,
        amendmentReason: 'why the substance changed, or empty',
        openQuestions: ['only what you could not resolve from the code'],
        outOfScope: ['what a reader might expect but this story excludes'],
      },
      null,
      2,
    ),
    '```',
  ].join('\n');
}

function reviewPrompt(ticket: Ticket, story: Story | undefined, baseSha: string, contract: TargetContract): string {
  return [
    `Review the implementation of ${ticket.key}: ${ticket.summary}`,
    '',
    `Inspect the diff with: \`git diff ${baseSha}..HEAD\``,
    '',
    '## Acceptance criteria',
    '',
    ...(story?.acceptanceCriteria ?? ['(none recorded — judge against the story text)']).map((c) => `- ${c}`),
    ...(story?.outOfScope.length
      ? ['', '## Declared out of scope (do not report these as gaps)', '', ...story.outOfScope.map((s) => `- ${s}`)]
      : []),
    '',
    `Write your verdict to \`${artifactRef(contract, ARTIFACTS.review.file)}\` as JSON:`,
    '',
    '```json',
    JSON.stringify(
      {
        verdict: 'approve | request_changes',
        summary: 'one paragraph',
        findings: [
          { severity: 'blocking | major | minor | nit', file: 'src/x.ts', line: 42, issue: '...', suggestion: '...' },
        ],
      },
      null,
      2,
    ),
    '```',
    '',
    'Only `blocking` sends the story back. Use it when you can name the input that breaks it.',
  ].join('\n');
}

function reworkPrompt(blockers: Array<{ file: string; line: number | null; issue: string; suggestion: string }>): string {
  return [
    'The reviewer found blocking problems in your implementation. Fix them.',
    '',
    ...blockers.flatMap((f) => [
      `### ${f.file}${f.line ? `:${f.line}` : ''}`,
      f.issue,
      f.suggestion ? `Suggested: ${f.suggestion}` : '',
      '',
    ]),
    'Fix only these. Re-run the full test suite, then commit.',
    'If you believe a finding is wrong, say so in your final message and explain why,',
    'rather than making a change you think is incorrect.',
  ].join('\n');
}

function qaPrompt(ticket: Ticket, story: Story | undefined, contract: TargetContract): string {
  return [
    `Test the implementation of ${ticket.key}: ${ticket.summary}`,
    '',
    '## Acceptance criteria',
    '',
    ...(story?.acceptanceCriteria ?? ['(none recorded)']).map((c) => `- ${c}`),
    ...(story?.testScenarios.length
      ? ['', '## Scenarios the BA expected to be covered', '', ...story.testScenarios.map((s) => `- ${s}`)]
      : []),
    '',
    `Run \`${contract.testCommand}\`. Add tests for gaps you find, then run it again.`,
    `Write your report to \`${artifactRef(contract, ARTIFACTS.testReport.file)}\` as JSON:`,
    '',
    '```json',
    JSON.stringify(
      {
        command: contract.testCommand,
        passed: 0,
        failed: 0,
        addedTests: ['test name you added'],
        coverageGaps: [{ area: '...', why: '...', confidence: 'high | medium | low' }],
        findings: [{ description: '...', evidence: 'the command and its actual output', confidence: 'high | medium | low' }],
        verdict: 'pass | fail',
      },
      null,
      2,
    ),
    '```',
  ].join('\n');
}

// ── comments ─────────────────────────────────────────────────────────────────

function refineComment(story: Story, runId: string) {
  return adf.doc(
    adf.panel(
      story.openQuestions.length > 0 ? 'warning' : 'info',
      adf.p(adf.strong('BA refinement'), story.amended ? ' — acceptance criteria amended' : ' — criteria confirmed'),
    ),
    story.amended && story.amendmentReason ? adf.p(story.amendmentReason) : null,
    adf.heading(3, 'Acceptance criteria'),
    adf.bullets(story.acceptanceCriteria),
    story.openQuestions.length > 0 ? adf.heading(3, 'Open questions for a human') : null,
    story.openQuestions.length > 0 ? adf.bullets(story.openQuestions) : null,
    story.outOfScope.length > 0 ? adf.heading(3, 'Deliberately out of scope') : null,
    story.outOfScope.length > 0 ? adf.bullets(story.outOfScope) : null,
    adf.p('Run ', adf.code(runId)),
  );
}

function reviewComment(review: Review, runId: string): string {
  const blockers = blockingFindings(review);
  const bySeverity = (s: string) => review.findings.filter((f) => f.severity === s);
  return [
    `## Review: ${review.verdict === 'approve' ? '✅ approve' : '🔴 changes requested'}`,
    '',
    review.summary,
    '',
    ...(review.findings.length === 0 ? ['No findings.'] : []),
    ...(['blocking', 'major', 'minor', 'nit'] as const).flatMap((severity) => {
      const found = bySeverity(severity);
      if (found.length === 0) return [];
      return [
        `### ${severity} (${found.length})`,
        ...found.map((f) => `- **${f.file}${f.line ? `:${f.line}` : ''}** — ${f.issue}${f.suggestion ? `\n  _Suggested:_ ${f.suggestion}` : ''}`),
        '',
      ];
    }),
    '---',
    `Reviewed by an Opus agent that cannot edit files. ${blockers.length} blocking. Run \`${runId}\`.`,
  ].join('\n');
}

function qaComment(report: TestReport, orchestratorGreen: boolean, runId: string): string {
  const verified = verifiedFindings(report);
  const unverified = unverifiedFindings(report);
  return [
    `## QA: ${report.verdict === 'pass' ? '✅ pass' : '🔴 fail'}`,
    '',
    `\`${report.command}\` — ${report.passed} passed, ${report.failed} failed.`,
    `Orchestrator's own verification run: **${orchestratorGreen ? 'green' : 'FAILING'}**.`,
    '',
    ...(report.addedTests.length ? ['### Tests added', ...report.addedTests.map((t) => `- ${t}`), ''] : []),
    ...(verified.length
      ? ['### Findings (reproduced)', ...verified.map((f) => `- ${f.description}\n  \`\`\`\n  ${f.evidence.slice(0, 400)}\n  \`\`\``), '']
      : []),
    ...(unverified.length
      ? [
          '### Unverified observations',
          '_Below `high` confidence: not reproduced, treat as leads rather than facts._',
          ...unverified.map((f) => `- (${f.confidence}) ${f.description}`),
          '',
        ]
      : []),
    ...(report.coverageGaps.length
      ? ['### Coverage gaps', ...report.coverageGaps.map((g) => `- (${g.confidence}) **${g.area}** — ${g.why}`), '']
      : []),
    '---',
    `Run \`${runId}\`.`,
  ].join('\n');
}

function storyDoneComment(input: {
  prUrl: string | null;
  prNumber: number | null;
  review: Review | undefined;
  testReport: TestReport | undefined;
  green: boolean;
  runId: string;
}) {
  return adf.doc(
    adf.panel(
      input.green ? 'success' : 'error',
      adf.p(
        adf.strong('AutoSDLC finished this story. '),
        input.prUrl ? adf.link(`PR #${input.prNumber}`, input.prUrl) : null,
      ),
    ),
    adf.bullets([
      `Review: ${input.review?.verdict ?? 'n/a'} (${input.review?.findings.length ?? 0} findings)`,
      `QA: ${input.testReport?.verdict ?? 'n/a'} — ${input.testReport?.passed ?? 0} passed, ${input.testReport?.failed ?? 0} failed`,
      `Independent verification run: ${input.green ? 'green' : 'FAILING'}`,
    ]),
    adf.p('Run ', adf.code(input.runId)),
  );
}

function prBody(issueKey: string, ticket: Ticket, runId: string, jiraBase: string): string {
  return [
    `## ${issueKey}: ${ticket.summary}`,
    '',
    `[View in Jira](${jiraBase}/browse/${issueKey})`,
    '',
    'Review and QA results are posted as comments on this pull request as each agent finishes.',
    '',
    '---',
    `Generated by AutoSDLC, run \`${runId}\`. Written by an agent; review accordingly.`,
  ].join('\n');
}

// ── helpers ──────────────────────────────────────────────────────────────────

function phaseOf(role: AgentRole) {
  switch (role) {
    case 'ba-refine':
      return 'REFINE' as const;
    case 'dev':
      return 'BUILD' as const;
    case 'reviewer':
      return 'REVIEW' as const;
    case 'qa':
      return 'TEST' as const;
    default:
      return 'BUILD' as const;
  }
}

function trim(value: string, max = 400): string {
  return value.trim().slice(0, max);
}

async function safely(log: Logger, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    log.warn('non-fatal step failed', { err: err instanceof Error ? err.message : String(err) });
  }
}
