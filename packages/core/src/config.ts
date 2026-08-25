import { existsSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { z } from 'zod';
import { LOG_LEVELS } from './logger.ts';

/** Repo root — this file lives at packages/core/src/config.ts. */
export const ROOT_DIR = resolve(import.meta.dirname, '..', '..', '..');

const ConfigSchema = z.object({
  jira: z.object({
    baseUrl: z.string().url(),
    email: z.string().email(),
    apiToken: z.string().min(1),
    projectKey: z.string().min(1),
  }),
  trigger: z.object({
    label: z.string().min(1).default('autosdlc'),
    status: z.string().min(1).default('Ready for AI'),
    /** 'and' requires BOTH label and status — two deliberate acts before we spend allocation. */
    mode: z.enum(['and', 'or']).default('and'),
    pollIntervalMs: z.coerce.number().int().min(5_000).default(30_000),
  }),
  target: z.object({
    repoPath: z.string().min(1),
    remote: z.string().min(1).default('origin'),
    baseBranch: z.string().min(1).default('main'),
  }),
  /**
   * Absent until M3 needs to open a pull request, so the daemon boots for
   * Jira-only work without a GitHub token on disk.
   */
  github: z
    .object({
      token: z.string().min(1),
      owner: z.string().min(1),
      repo: z.string().min(1),
    })
    .optional(),
  server: z.object({
    port: z.coerce.number().int().min(1).max(65535).default(4319),
    logLevel: z.enum(LOG_LEVELS).default('info'),
  }),
  governance: z.object({
    maxStoriesPerEpic: z.coerce.number().int().min(1).max(20).default(8),
    maxReworkAttempts: z.coerce.number().int().min(0).max(5).default(2),
    maxStepsPerDay: z.coerce.number().int().min(1).default(120),
    stepTimeoutMs: z.coerce.number().int().min(30_000).default(900_000),
    backlogReviewWindowMs: z.coerce.number().int().min(0).default(0),
  }),
  paths: z.object({
    data: z.string(),
    events: z.string(),
    workspaces: z.string(),
    runtime: z.string(),
    db: z.string(),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

/**
 * Loads `.env` (Node's built-in loader — no dotenv dependency) then validates.
 *
 * Note what is NOT read here: ANTHROPIC_API_KEY. Agents run on the Claude
 * subscription via `claude -p`, and the runner strips that variable from the
 * child environment. Nothing in this system should know an API key exists.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const envFile = resolve(ROOT_DIR, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const dataDir = resolve(ROOT_DIR, 'data');
  const targetPath = env.TARGET_REPO_PATH ?? './demo-app';

  const parsed = ConfigSchema.safeParse({
    jira: {
      baseUrl: env.JIRA_BASE_URL,
      email: env.JIRA_EMAIL,
      apiToken: env.JIRA_API_TOKEN,
      projectKey: env.JIRA_PROJECT_KEY,
    },
    trigger: {
      label: env.TRIGGER_LABEL,
      status: env.TRIGGER_STATUS,
      mode: env.TRIGGER_MODE,
      pollIntervalMs: env.POLL_INTERVAL_MS,
    },
    target: {
      repoPath: isAbsolute(targetPath) ? targetPath : resolve(ROOT_DIR, targetPath),
      remote: env.TARGET_REPO_REMOTE,
      baseBranch: env.TARGET_REPO_BASE_BRANCH,
    },
    github: env.GITHUB_TOKEN
      ? { token: env.GITHUB_TOKEN, owner: env.GITHUB_OWNER, repo: env.GITHUB_REPO }
      : undefined,
    server: {
      port: env.PORT,
      logLevel: env.LOG_LEVEL,
    },
    governance: {
      maxStoriesPerEpic: env.MAX_STORIES_PER_EPIC,
      maxReworkAttempts: env.MAX_REWORK_ATTEMPTS,
      maxStepsPerDay: env.MAX_STEPS_PER_DAY,
      stepTimeoutMs: env.STEP_TIMEOUT_MS,
      backlogReviewWindowMs: env.BACKLOG_REVIEW_WINDOW_MS,
    },
    paths: {
      data: dataDir,
      events: resolve(dataDir, 'events'),
      workspaces: resolve(ROOT_DIR, 'workspaces'),
      runtime: resolve(ROOT_DIR, 'runtime'),
      db: resolve(dataDir, 'autosdlc.db'),
    },
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(
      `Invalid configuration. Copy .env.example to .env and fill it in.\n${issues}`,
    );
  }
  return parsed.data;
}

/** Strips the unset-but-inherited case so `undefined` never becomes the string "undefined". */
export function isConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.JIRA_BASE_URL && env.JIRA_EMAIL && env.JIRA_API_TOKEN);
}
