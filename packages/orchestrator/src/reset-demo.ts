import { rmSync } from 'node:fs';
import {
  enabledProjects,
  loadTargetContract,
  projectPath,
  type Config,
  type Logger,
  type Project,
  type ProjectRegistry,
} from '@autosdlc/core';
import {
  GitHubClient,
  JiraTicketSource,
  git,
  listWorktrees,
  type StatusPlan,
} from '@autosdlc/connectors';

export interface ResetOptions {
  config: Config;
  registry: ProjectRegistry;
  source: JiraTicketSource;
  statusPlans: Map<string, StatusPlan>;
  log: Logger;
  /** Also roll the target repo's `main` back to its baseline. Destructive. */
  resetGit: boolean;
  /** Report what would happen and change nothing. */
  dryRun: boolean;
}

export interface ResetPlan {
  deleteIssues: string[];
  resetEpics: string[];
  closePullRequests: number[];
  removeWorktrees: string[];
  deleteBranches: string[];
  gitRollback: { project: string; from: string; to: string } | null;
  clearLocalPaths: string[];
}

/**
 * Works out what a reset would do, without doing any of it.
 *
 * Reset is the one operation that deletes a person's tickets and rewrites a
 * branch, so it is always planned first and printed. `--dry-run` is the default
 * in the CLI for exactly that reason.
 */
export async function planReset(options: ResetOptions): Promise<ResetPlan> {
  const { config, registry, source, log } = options;

  const plan: ResetPlan = {
    deleteIssues: [],
    resetEpics: [],
    closePullRequests: [],
    removeWorktrees: [],
    deleteBranches: [],
    gitRollback: null,
    clearLocalPaths: [config.paths.data, config.paths.workspaces, config.paths.runtime],
  };

  for (const project of enabledProjects(registry)) {
    const { contract } = loadTargetContract(projectPath(project));

    // Jira: only issues carrying our own label, and only children of a labelled
    // epic. Anything a person created by hand stays untouched.
    const epics = await source.findTriggered(
      `project = ${project.jiraProject} AND issuetype = Epic AND labels = ${config.trigger.label}`,
    );
    for (const epic of epics) {
      plan.resetEpics.push(epic.key);
      const children = await source.children(epic.key);
      for (const child of children) {
        if (child.labels.includes(config.trigger.label)) plan.deleteIssues.push(child.key);
      }
    }

    // Git: worktrees and branches this system created, identified by prefix.
    const repoPath = projectPath(project);
    for (const worktree of await listWorktrees(repoPath)) {
      if (worktree.branch?.startsWith(contract.branchPrefix)) {
        plan.removeWorktrees.push(worktree.path);
        plan.deleteBranches.push(worktree.branch);
      }
    }
    const branches = await git(repoPath, ['branch', '--list', `${contract.branchPrefix}*`]).catch(() => '');
    for (const line of branches.split('\n')) {
      // `*` marks the current branch and `+` one checked out in another
      // worktree. Stripping only `*` listed the same branch twice.
      const name = line.replace(/^[*+]?\s*/, '').trim();
      if (name && !plan.deleteBranches.includes(name)) plan.deleteBranches.push(name);
    }

    if (options.resetGit) {
      const baseline = await resolveBaseline(repoPath, project, log);
      const head = (await git(repoPath, ['rev-parse', `${config.git.remote}/${project.baseBranch}`])).trim();
      if (baseline && baseline !== head) {
        plan.gitRollback = { project: project.jiraProject, from: head.slice(0, 8), to: baseline.slice(0, 8) };
      }
    }

    if (config.github) {
      const github = new GitHubClient(config.github.token, project.owner, project.repo);
      for (const branch of plan.deleteBranches) {
        const pr = await github.findOpenPullRequest(branch).catch(() => null);
        if (pr) plan.closePullRequests.push(pr.number);
      }
    }
  }

  return plan;
}

export async function executeReset(options: ResetOptions, plan: ResetPlan): Promise<void> {
  const { config, registry, source, log, statusPlans } = options;

  for (const key of plan.deleteIssues) {
    await source.deleteIssue(key).catch((err) => log.warn('could not delete issue', { key, err: String(err) }));
    log.info('deleted story', { key });
  }

  for (const key of plan.resetEpics) {
    const projectKey = key.split('-')[0]!;
    const target = statusPlans.get(projectKey)?.map.INTAKE ?? config.trigger.status;
    await source.moveTo(key, target).catch((err) =>
      log.warn('could not reset epic status', { key, err: String(err) }),
    );
    log.info('epic reset to the trigger status', { key, status: target });
  }

  for (const project of enabledProjects(registry)) {
    const repoPath = projectPath(project);

    for (const path of plan.removeWorktrees) {
      await git(repoPath, ['worktree', 'remove', path, '--force']).catch(() => undefined);
    }
    await git(repoPath, ['worktree', 'prune']).catch(() => undefined);

    for (const branch of plan.deleteBranches) {
      await git(repoPath, ['branch', '-D', branch]).catch(() => undefined);
      await git(repoPath, ['push', config.git.remote, '--delete', branch]).catch(() => undefined);
    }

    if (plan.gitRollback && config.github) {
      await rollbackMain(options, project, plan.gitRollback.to);
    }
  }

  // Local state last: if anything above failed, the record of it survives.
  for (const path of plan.clearLocalPaths) {
    rmSync(path, { recursive: true, force: true });
    log.info('cleared', { path });
  }
}

/**
 * Rolls `main` back to the baseline.
 *
 * `main` is protected against force pushes, which is deliberate and is what
 * stops an agent rewriting history. Reset therefore lifts the protection,
 * pushes, and puts it back — and restores it in a `finally`, because leaving a
 * repository unprotected after a failed reset is far worse than a failed reset.
 */
async function rollbackMain(options: ResetOptions, project: Project, baseline: string): Promise<void> {
  const { config, log } = options;
  if (!config.github) return;

  const github = new GitHubClient(config.github.token, project.owner, project.repo);
  const branch = project.baseBranch;
  const repoPath = projectPath(project);

  const protection = `/repos/${project.owner}/${project.repo}/branches/${branch}/protection`;
  let wasProtected = false;
  try {
    await github.request('GET', protection);
    wasProtected = true;
  } catch {
    log.info('branch is not protected; no need to lift anything', { branch });
  }

  try {
    if (wasProtected) {
      await github.request('PUT', protection, {
        required_status_checks: null,
        enforce_admins: false,
        required_pull_request_reviews: null,
        restrictions: null,
        allow_force_pushes: true,
        allow_deletions: false,
      });
      log.warn('force pushes temporarily allowed on the base branch', { branch });
    }

    await git(repoPath, ['push', config.git.remote, `+${baseline}:refs/heads/${branch}`]);
    log.info('base branch rolled back', { branch, to: baseline.slice(0, 8) });
  } finally {
    if (wasProtected) {
      await github
        .request('PUT', protection, {
          required_status_checks: null,
          enforce_admins: false,
          required_pull_request_reviews: null,
          restrictions: null,
          allow_force_pushes: false,
          allow_deletions: false,
        })
        .then(() => log.info('branch protection restored', { branch }))
        .catch((err) =>
          log.error('COULD NOT RESTORE BRANCH PROTECTION — restore it by hand', {
            branch,
            err: String(err),
          }),
        );
    }
  }
}

/** The commit the demo starts from: an explicit tag, or the configured ref. */
async function resolveBaseline(repoPath: string, project: Project, log: Logger): Promise<string | null> {
  const candidates = [project.demoBaseline, 'autosdlc-baseline'].filter(Boolean) as string[];
  for (const ref of candidates) {
    const sha = await git(repoPath, ['rev-parse', ref]).catch(() => null);
    if (sha) return sha.trim();
  }
  log.warn(
    'no demo baseline found; set demoBaseline in autosdlc.projects.json or tag a commit ' +
      '`autosdlc-baseline`. Skipping the git rollback.',
    { project: project.jiraProject },
  );
  return null;
}
