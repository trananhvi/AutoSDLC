import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { ROOT_DIR } from './config.ts';
import { PROJECT_KEY_RE, projectKeyOf } from './ids.ts';

export { PROJECT_KEY_RE, projectKeyOf };

/**
 * Which Jira project maps to which repository.
 *
 * The issue key already carries the routing information — `BOOK-3` belongs to
 * the bookstore, `LOGIN-14` to the login page — so the orchestrator never needs
 * to be told which customer it is working for. It reads the prefix.
 *
 * This file answers *where* work goes. How to build and test what's there is
 * the target repo's own business: see `autosdlc.target.json` in `target.ts`.
 */

export const ProjectSchema = z.object({
  /** Jira project key, e.g. "BOOK". Matched against the issue key prefix. */
  jiraProject: z.string().regex(PROJECT_KEY_RE, 'must be an uppercase Jira project key'),
  /** Path to the working clone, absolute or relative to the AutoSDLC root. */
  path: z.string().min(1),
  /** GitHub owner and repo, for pull requests. */
  owner: z.string().min(1),
  repo: z.string().min(1),
  baseBranch: z.string().min(1).default('main'),
  /** A disabled project is still documented but never polled. */
  enabled: z.boolean().default(true),
  /** Shown in the dashboard; the customer or team this repo belongs to. */
  label: z.string().optional(),
  /**
   * The commit `reset-demo --git` rolls `main` back to: the pre-agent state.
   * Falls back to a tag named `autosdlc-baseline`.
   */
  demoBaseline: z.string().optional(),
});

export type Project = z.infer<typeof ProjectSchema>;

export const ProjectRegistrySchema = z.object({
  projects: z.array(ProjectSchema).min(1),
});

export type ProjectRegistry = z.infer<typeof ProjectRegistrySchema>;

export const REGISTRY_FILENAME = 'autosdlc.projects.json';

export function loadRegistry(path = resolve(ROOT_DIR, REGISTRY_FILENAME)): ProjectRegistry {
  if (!existsSync(path)) {
    throw new Error(
      `No project registry at ${path}. Copy ${REGISTRY_FILENAME}.example and list your projects.`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${REGISTRY_FILENAME} is not valid JSON: ${String(err)}`);
  }

  const parsed = ProjectRegistrySchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid ${REGISTRY_FILENAME}:\n${issues}`);
  }

  const seen = new Set<string>();
  for (const project of parsed.data.projects) {
    if (seen.has(project.jiraProject)) {
      throw new Error(
        `Duplicate Jira project "${project.jiraProject}" in ${REGISTRY_FILENAME}. ` +
          'Two repos cannot claim the same project key — routing would be ambiguous.',
      );
    }
    seen.add(project.jiraProject);
  }

  return parsed.data;
}

/** Absolute path to a project's working clone. */
export function projectPath(project: Project): string {
  return isAbsolute(project.path) ? project.path : resolve(ROOT_DIR, project.path);
}

/**
 * Routes an issue to its repository. Returns null rather than throwing: an
 * unknown key usually means a project nobody registered, which is a warning in
 * the poller, not a crash.
 */
export function resolveProject(registry: ProjectRegistry, issueKey: string): Project | null {
  const key = projectKeyOf(issueKey);
  if (!key) return null;
  return registry.projects.find((p) => p.jiraProject === key) ?? null;
}

export function enabledProjects(registry: ProjectRegistry): Project[] {
  return registry.projects.filter((p) => p.enabled);
}

/** `project IN (AUTO, BOOK)` — one poll covers every registered project. */
export function jqlProjectClause(registry: ProjectRegistry): string {
  const keys = enabledProjects(registry).map((p) => p.jiraProject);
  if (keys.length === 0) throw new Error('No enabled projects in the registry.');
  return `project IN (${keys.join(', ')})`;
}

export interface ProjectCheck {
  project: Project;
  path: string;
  ok: boolean;
  problems: string[];
}

/**
 * Answers "is this repo actually usable?" before a run starts, so a
 * misconfigured path fails at startup rather than halfway through a Dev step.
 */
export function checkProject(project: Project): ProjectCheck {
  const path = projectPath(project);
  const problems: string[] = [];

  if (!existsSync(path)) {
    problems.push(`path does not exist: ${path}`);
  } else if (!statSync(path).isDirectory()) {
    problems.push(`path is not a directory: ${path}`);
  } else if (!existsSync(resolve(path, '.git'))) {
    problems.push(`not a git repository (no .git): ${path}`);
  }

  return { project, path, ok: problems.length === 0, problems };
}
