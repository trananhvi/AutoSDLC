import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  Governor,
  ROOT_DIR,
  loadTargetContract,
  projectPath,
  resolveProject,
  type Config,
  type EventBus,
  type EventType,
  type Logger,
  type ProjectRegistry,
  type Run,
  type Store,
} from '@autosdlc/core';
import {
  adf,
  createWorkspace,
  runCommand,
  type StatusPlan,
  type Ticket,
  type TicketSource,
  type Workspace,
} from '@autosdlc/connectors';
import {
  ARTIFACTS,
  ROLES,
  buildContextPack,
  ensureArtifactDir,
  orderStories,
  readArtifact,
  repairPrompt,
  writeContextPack,
  type Backlog,
  type BacklogStory,
} from '@autosdlc/agents';
import { runStep, usageOf } from '@autosdlc/runner';
import { runStory, type StoryResult } from './story-machine.ts';

export interface EpicDeps {
  config: Config;
  registry: ProjectRegistry;
  store: Store;
  bus: EventBus;
  source: TicketSource;
  governor: Governor;
  log: Logger;
  statusPlan: StatusPlan;
  signal?: AbortSignal;
  /** Stop after decomposition, before any code is written. */
  decomposeOnly?: boolean;
  /** Fired once the run row exists, so callers can make it abortable. */
  onRunStarted?(runId: string): void;
  onEvent?(type: string, payload: Record<string, unknown>): void;
}

export interface EpicResult {
  run: Run;
  status: 'done' | 'blocked';
  reason?: string;
  backlog?: Backlog;
  stories: Array<{
    key: string;
    title: string;
    result: StoryResult | null;
    skipped?: string;
    /** Finished on an earlier run; counts as complete, not as skipped work. */
    alreadyDone?: boolean;
  }>;
}

/**
 * One epic: decompose, create the child stories in Jira, then dispatch them one
 * at a time in dependency order.
 *
 * Sequential rather than parallel, and not only because rate limits are
 * per-account: each story starts from the merged result of the ones before it,
 * so story N sees the code stories 1..N-1 added. Parallel worktrees would each
 * build against a stale base and collide on merge.
 */
export async function runEpic(issueKey: string, deps: EpicDeps): Promise<EpicResult> {
  const { config, registry, store, bus, source, governor, log, statusPlan } = deps;

  const project = resolveProject(registry, issueKey);
  if (!project) throw new Error(`No registry entry for ${issueKey}. Check autosdlc.projects.json.`);

  const repoPath = projectPath(project);
  const { contract } = loadTargetContract(repoPath);
  const ticket = await source.get(issueKey);

  const run = store.createRun({ kind: 'epic', issueKey, title: ticket.summary, state: 'INTAKE' });
  const emit = (type: EventType, payload: Record<string, unknown> = {}, stepId?: string) => {
    bus.emit({ runId: run.id, stepId, type, payload });
    deps.onEvent?.(type, payload);
  };

  deps.onRunStarted?.(run.id);
  emit('run.started', { issueKey, summary: ticket.summary, project: project.jiraProject });
  const stories: EpicResult['stories'] = [];
  let workspace: Workspace | undefined;

  const blocked = async (reason: string): Promise<EpicResult> => {
    log.warn('epic blocked', { issueKey, reason });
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
    return { run: store.getRun(run.id)!, status: 'blocked', reason, stories };
  };

  try {
    // ── resume, if this epic was already decomposed ─────────────────────────
    //
    // Re-decomposing would create a second set of child stories and pay for the
    // most expensive step twice. This is the same path that recovers a daemon
    // that died mid-dispatch.
    const resumed = await findExistingBacklog(store, source, issueKey, run.id);
    if (resumed) {
      log.info('resuming from an existing backlog', {
        stories: resumed.keys.length,
        from: resumed.fromRunId,
      });
      emit('epic.decomposed', {
        stories: resumed.ordered.length,
        order: resumed.ordered.map((s) => s.ordinal),
        openQuestions: resumed.backlog.openQuestions.length,
        outOfScope: resumed.backlog.outOfScope.length,
        resumedFrom: resumed.fromRunId,
      });
      store.addArtifact(run.id, 'backlog', resumed.path, null);
      return await dispatch(resumed.backlog, resumed.ordered, resumed.keys);
    }

    // ── DECOMPOSE ───────────────────────────────────────────────────────────
    store.setRunState(run.id, 'DECOMPOSE');
    await source.moveTo(issueKey, statusPlan.map.DECOMPOSE);
    emit('jira.transition', { key: issueKey, to: statusPlan.map.DECOMPOSE });

    // Detached: decomposition only reads, so it should leave no branch behind.
    workspace = await createWorkspace({
      repoPath,
      worktreeRoot: config.paths.workspaces,
      projectKey: project.jiraProject,
      runId: run.id,
      branch: `autosdlc/decompose-${issueKey}`,
      baseBranch: project.baseBranch,
      remote: config.git.remote,
      detached: true,
    });
    ensureArtifactDir(workspace.path, contract.artifactDir);
    if (contract.installCommand) {
      await runCommand(workspace.path, contract.installCommand, { timeoutMs: 600_000 });
    }
    writeContextPack(
      workspace.path,
      buildContextPack({ project, contract, worktreePath: workspace.path, ticket }),
    );

    const role = ROLES['ba-decompose'];
    const step = store.createStep(run.id, role.role, 'DECOMPOSE', role.model);

    const invoke = (prompt: string, resume?: string) =>
      governor.run(`${issueKey}:decompose`, () =>
        runStep({
          runId: run.id,
          stepId: step.id,
          agent: role.role,
          prompt,
          cwd: workspace!.path,
          runtimeDir: config.paths.runtime,
          hookScriptPath: resolve(ROOT_DIR, 'scripts', 'hook.js'),
          policy: {
            worktreePath: workspace!.path,
            baseBranch: project.baseBranch,
            protectedPaths: contract.protectedPaths,
            allowPush: false,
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

    let result = await invoke(decomposePrompt(ticket, contract, config.governance.maxStoriesPerEpic));
    for (const retry of result.retries) {
      if (retry.error === 'rate_limit') governor.noteRateLimit(retry.retry_delay_ms);
    }
    if (result.status === 'auth_failed') throw new Error('Claude authentication failed.');

    let read = readArtifact(workspace.path, contract.artifactDir, ARTIFACTS.backlog.file, ARTIFACTS.backlog.schema);
    if (!read.ok && result.status === 'ok') {
      emit('output.invalid', { agent: role.role, error: read.error }, step.id);
      log.warn('backlog rejected; asking for a repair', { error: read.error.slice(0, 200) });
      result = await invoke(
        repairPrompt(contract.artifactDir, ARTIFACTS.backlog.file, read.error),
        result.sessionId ?? undefined,
      );
      read = readArtifact(workspace.path, contract.artifactDir, ARTIFACTS.backlog.file, ARTIFACTS.backlog.schema);
    }

    store.finishStep(step.id, {
      status: read.ok ? result.status : 'invalid_output',
      exitCode: result.exitCode,
      sessionId: result.sessionId,
      model: role.model,
      verdict: read.ok ? `${read.data.stories.length} stories` : 'invalid output',
      ...usageOf(result.result),
    });

    if (!read.ok) return await blocked(`BA could not produce a valid backlog: ${read.error}`);
    const backlog = read.data;

    // Preserve the backlog before the throwaway worktree is removed. It is the
    // highest-value artifact of the whole run and the one a human most wants to
    // inspect afterwards.
    const backlogPath = resolve(config.paths.data, 'backlogs', `${run.id}.json`);
    mkdirSync(dirname(backlogPath), { recursive: true });
    writeFileSync(backlogPath, JSON.stringify(backlog, null, 2), 'utf8');
    store.addArtifact(run.id, 'backlog', backlogPath, null);

    if (backlog.stories.length > config.governance.maxStoriesPerEpic) {
      return await blocked(
        `Decomposition produced ${backlog.stories.length} stories, above the cap of ` +
          `${config.governance.maxStoriesPerEpic}. This epic is probably too large.`,
      );
    }

    const ordered = orderStories(backlog.stories);
    emit('epic.decomposed', {
      stories: ordered.length,
      order: ordered.map((s) => s.ordinal),
      openQuestions: backlog.openQuestions.length,
      outOfScope: backlog.outOfScope.length,
    });
    log.info('decomposed', { stories: ordered.length, openQuestions: backlog.openQuestions.length });

    // ── create the child stories in Jira ────────────────────────────────────
    const keysByOrdinal = new Map<number, string>();
    const created = await source.createChildren(
      issueKey,
      project.jiraProject,
      ordered.map((story) => ({
        summary: story.title,
        description: storyDescription(story, ordered, keysByOrdinal),
        labels: ['autosdlc'],
      })),
    );
    ordered.forEach((story, index) => keysByOrdinal.set(story.ordinal, created[index]!));
    for (const [index, key] of created.entries()) {
      emit('story.created', { key, ordinal: ordered[index]!.ordinal, title: ordered[index]!.title });
    }

    await safely(log, () => source.comment(issueKey, backlogComment(backlog, ordered, created, run.id)));

    store.setRunState(run.id, 'BACKLOG_READY');
    if (deps.decomposeOnly) {
      store.finishRun(run.id, 'done', 'BACKLOG_READY');
      return { run: store.getRun(run.id)!, status: 'done', backlog, stories: created.map((key, i) => ({ key, title: ordered[i]!.title, result: null })) };
    }

    // The cheapest intervention point in the whole system: an epic decomposed
    // wrong wastes every downstream turn, and nothing has been built yet.
    if (config.governance.backlogReviewWindowMs > 0) {
      log.info('holding for backlog review', { ms: config.governance.backlogReviewWindowMs });
      emit('story.dispatched', { phase: 'review-window', ms: config.governance.backlogReviewWindowMs });
      await sleep(config.governance.backlogReviewWindowMs, deps.signal);
    }

    return await dispatch(backlog, ordered, created);
  } catch (err) {
    return await blocked(err instanceof Error ? err.message : String(err));
  } finally {
    // The decomposition worktree is throwaway; story worktrees are kept.
    if (workspace) await safely(log, () => workspace!.remove());
  }

  /** Runs the backlog, one story at a time, in dependency order. */
  async function dispatch(
    backlog: Backlog,
    ordered: BacklogStory[],
    keys: string[],
  ): Promise<EpicResult> {
    const keysByOrdinal = new Map(ordered.map((s, i) => [s.ordinal, keys[i]!]));

    store.setRunState(run.id, 'DISPATCH');
    await safely(log, () => source.moveTo(issueKey, statusPlan.map.DISPATCH));
    emit('jira.transition', { key: issueKey, to: statusPlan.map.DISPATCH });

    const blockedOrdinals = new Set<number>();

    for (const [index, story] of ordered.entries()) {
      const key = keys[index]!;

      // Already finished on a previous run. Re-dispatching would redo four
      // agent steps for work that is merged, and is the obvious way for a
      // resume to cost more than the original run.
      const current = await source.get(key).catch(() => null);
      if (current && current.status === statusPlan.map.DONE) {
        log.info('story already complete; skipping', { key });
        stories.push({
          key,
          title: story.title,
          result: null,
          alreadyDone: true,
          skipped: 'Already completed on an earlier run.',
        });
        continue;
      }

      // A blocked dependency means this story would build on code that does not
      // exist. Skip it rather than let an agent invent the missing half.
      const failedDeps = story.dependsOn.filter((d) => blockedOrdinals.has(d));
      if (failedDeps.length > 0) {
        const reason = `Skipped: depends on ${failedDeps
          .map((d) => keysByOrdinal.get(d) ?? `#${d}`)
          .join(', ')}, which did not complete.`;
        blockedOrdinals.add(story.ordinal);
        stories.push({ key, title: story.title, result: null, skipped: reason });
        emit('story.skipped', { key, reason });
        await safely(log, () => source.moveTo(key, statusPlan.map.NEEDS_HUMAN));
        await safely(log, () => source.comment(key, adf.doc(adf.panel('warning', adf.p(reason)))));
        continue;
      }

      emit('story.dispatched', { key, ordinal: story.ordinal, index: index + 1, of: ordered.length });
      log.info(`dispatching story ${index + 1}/${ordered.length}`, { key, title: story.title });

      const result = await runStory(key, {
        config, registry, store, bus, source, governor, log: log.child(key), statusPlan,
        signal: deps.signal,
        onEvent: deps.onEvent,
      });

      // Parent the story run to this epic so one JSONL replays the feature.
      store.db
        .prepare('UPDATE runs SET parent_run_id = ?, ordinal = ? WHERE id = ?')
        .run(run.id, story.ordinal, result.run.id);

      stories.push({ key, title: story.title, result });
      if (result.status !== 'done') blockedOrdinals.add(story.ordinal);

      if (deps.signal?.aborted) {
        log.warn('abort requested; stopping dispatch', { completedStories: stories.length });
        break;
      }
    }

    const completed = stories.filter((s) => s.alreadyDone || s.result?.status === 'done').length;
    const allDone = completed === ordered.length;

    await safely(log, () => source.comment(issueKey, epicDoneComment(stories, run.id)));
    await safely(log, () =>
      source.moveTo(issueKey, allDone ? statusPlan.map.EPIC_DONE : statusPlan.map.NEEDS_HUMAN),
    );
    emit('jira.transition', {
      key: issueKey,
      to: allDone ? statusPlan.map.EPIC_DONE : statusPlan.map.NEEDS_HUMAN,
    });

    store.finishRun(
      run.id,
      allDone ? 'done' : 'blocked',
      allDone ? 'EPIC_DONE' : 'NEEDS_HUMAN',
      allDone ? null : `${ordered.length - completed} of ${ordered.length} stories did not complete`,
    );
    emit('run.finished', { stories: ordered.length, completed, allDone });

    return {
      run: store.getRun(run.id)!,
      status: allDone ? 'done' : 'blocked',
      reason: allDone ? undefined : `${ordered.length - completed} story/stories did not complete`,
      backlog,
      stories,
    };
  }
}

/**
 * Finds a backlog a previous run already produced for this epic.
 *
 * Without this, re-running an epic decomposes it again — creating a duplicate
 * set of child stories and paying twice for the most expensive step. It is also
 * the path that recovers a daemon killed mid-dispatch.
 *
 * Requires the child count to match the backlog exactly. A mismatch means
 * somebody edited the board, and guessing which story maps to which ordinal
 * would dispatch work against the wrong ticket.
 */
async function findExistingBacklog(
  store: Store,
  source: TicketSource,
  issueKey: string,
  currentRunId: string,
): Promise<{ backlog: Backlog; ordered: BacklogStory[]; keys: string[]; path: string; fromRunId: string } | null> {
  for (const prior of store.runsForIssue(issueKey)) {
    if (prior.id === currentRunId || prior.kind !== 'epic') continue;

    const artifact = store.artifactsForRun(prior.id).find((a) => a.kind === 'backlog' && a.path);
    if (!artifact?.path || !existsSync(artifact.path)) continue;

    const parsed = ARTIFACTS.backlog.schema.safeParse(
      JSON.parse(readFileSync(artifact.path, 'utf8')),
    );
    if (!parsed.success) continue;

    const ordered = orderStories(parsed.data.stories);
    // `children` returns creation order, which is the order they were created in.
    const children = await source.children(issueKey);
    if (children.length !== ordered.length) continue;

    return {
      backlog: parsed.data,
      ordered,
      keys: children.map((c) => c.key),
      path: artifact.path,
      fromRunId: prior.id,
    };
  }
  return null;
}

// ── prompt & comments ────────────────────────────────────────────────────────

function decomposePrompt(ticket: Ticket, contract: { artifactDir: string }, maxStories: number): string {
  return [
    `Decompose epic ${ticket.key}: ${ticket.summary}`,
    '',
    '## Epic as written',
    '',
    ticket.description.trim() || '(no description)',
    '',
    `Read the repository first. Produce at most ${maxStories} stories.`,
    `Write the backlog to \`${contract.artifactDir}/${ARTIFACTS.backlog.file}\` as JSON:`,
    '',
    '```json',
    JSON.stringify(
      {
        stories: [
          {
            ordinal: 0,
            title: 'short imperative title',
            description: 'what and why, in a sentence or two',
            acceptanceCriteria: ['checkable by running something'],
            testScenarios: ['scenario a test should cover'],
            dependsOn: [],
            size: 'S | M | L',
            filesLikelyTouched: ['src/x.ts'],
          },
        ],
        outOfScope: ['what a reader might expect but this backlog excludes'],
        assumptions: ['what you decided where the epic was silent'],
        openQuestions: ['what you genuinely could not resolve'],
      },
      null,
      2,
    ),
    '```',
  ].join('\n');
}

function storyDescription(
  story: BacklogStory,
  all: BacklogStory[],
  keysByOrdinal: Map<number, string>,
) {
  const deps = story.dependsOn
    .map((d) => keysByOrdinal.get(d) ?? all.find((s) => s.ordinal === d)?.title ?? `#${d}`)
    .filter(Boolean);

  return adf.doc(
    adf.p(story.description),
    adf.heading(3, 'Acceptance criteria'),
    adf.bullets(story.acceptanceCriteria),
    story.testScenarios.length > 0 ? adf.heading(3, 'Test scenarios') : null,
    story.testScenarios.length > 0 ? adf.bullets(story.testScenarios) : null,
    deps.length > 0 ? adf.p(adf.strong('Depends on: '), deps.join(', ')) : null,
    adf.p(adf.code(`size ${story.size}`), '  ', adf.code(`ordinal ${story.ordinal}`)),
  );
}

function backlogComment(backlog: Backlog, ordered: BacklogStory[], keys: string[], runId: string) {
  return adf.doc(
    adf.panel(
      backlog.openQuestions.length > 0 ? 'warning' : 'info',
      adf.p(adf.strong('AutoSDLC decomposed this epic'), ` into ${ordered.length} stories.`),
    ),
    adf.heading(3, 'Dispatch order'),
    adf.bullets(
      ordered.map((s, i) => {
        const deps = s.dependsOn.length > 0 ? ` (after ${s.dependsOn.map((d) => keys[ordered.findIndex((o) => o.ordinal === d)] ?? `#${d}`).join(', ')})` : '';
        return `${i + 1}. ${keys[i]} — ${s.title} [${s.size}]${deps}`;
      }),
    ),
    backlog.openQuestions.length > 0 ? adf.heading(3, 'Open questions for a human') : null,
    backlog.openQuestions.length > 0 ? adf.bullets(backlog.openQuestions) : null,
    backlog.outOfScope.length > 0 ? adf.heading(3, 'Deliberately out of scope') : null,
    backlog.outOfScope.length > 0 ? adf.bullets(backlog.outOfScope) : null,
    backlog.assumptions.length > 0 ? adf.heading(3, 'Assumptions') : null,
    backlog.assumptions.length > 0 ? adf.bullets(backlog.assumptions) : null,
    adf.p('Run ', adf.code(runId)),
  );
}

function epicDoneComment(stories: EpicResult['stories'], runId: string) {
  const done = stories.filter((s) => s.result?.status === 'done');
  return adf.doc(
    adf.panel(
      done.length === stories.length ? 'success' : 'warning',
      adf.p(adf.strong('AutoSDLC finished this epic. '), `${done.length}/${stories.length} stories completed.`),
    ),
    adf.bullets(
      stories.map((s) => {
        if (s.alreadyDone) return `${s.key} — ${s.title} — already complete`;
        if (s.skipped) return `${s.key} — skipped: ${s.skipped}`;
        const status = s.result?.status === 'done' ? 'done' : `blocked: ${s.result?.reason ?? '?'}`;
        return `${s.key} — ${s.title} — ${status}`;
      }),
    ),
    adf.p('Run ', adf.code(runId)),
  );
}

// ── helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

async function safely(log: Logger, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    log.warn('non-fatal step failed', { err: err instanceof Error ? err.message : String(err) });
  }
}
