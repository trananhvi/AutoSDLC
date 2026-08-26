import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { LOG_LEVELS } from './logger.ts';

/** Repo root — this file lives at packages/core/src/config.ts. */
export const ROOT_DIR = resolve(import.meta.dirname, '..', '..', '..');

const ConfigSchema = z.object({
  jira: z.object({
    baseUrl: z.string().url(),
    email: z.string().email(),
    apiToken: z.string().min(1),
    // No projectKey: which projects to poll comes from autosdlc.projects.json,
    // so adding a customer never means editing .env.
  }),
  trigger: z.object({
    label: z.string().min(1).default('autosdlc'),
    status: z.string().min(1).default('Ready for AI'),
    /** 'and' requires BOTH label and status — two deliberate acts before we spend allocation. */
    mode: z.enum(['and', 'or']).default('and'),
    pollIntervalMs: z.coerce.number().int().min(5_000).default(30_000),
  }),
  /**
   * Only the token is global. Owner and repo are per-project and live in the
   * registry, so one token can serve several customers' repositories.
   *
   * Absent until M3 needs to open a pull request, so the daemon boots for
   * Jira-only work without a GitHub token on disk.
   */
  github: z.object({ token: z.string().min(1) }).optional(),
  git: z.object({
    remote: z.string().min(1).default('origin'),
  }),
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
    /**
     * Merge a story's PR once review approved, QA passed, and the orchestrator's
     * own test run was green.
     *
     * Required for sequential dispatch to mean anything: the next story branches
     * from `main`, so without merging it cannot see the work before it.
     */
    autoMerge: z
      .union([z.boolean(), z.string()])
      .transform((v) => (typeof v === 'boolean' ? v : !/^(0|false|no|off)$/i.test(v)))
      .default(true),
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
let envLoaded = false;

/**
 * Reads `.env` into `process.env`, once.
 *
 * Shared by `loadConfig` and `isConfigured` because they used to disagree:
 * `isConfigured` inspected variables that only existed after `loadConfig` had
 * run, so the daemon refused to start with a perfectly good `.env` on disk.
 */
export function loadEnvFile(): void {
  if (envLoaded) return;
  envLoaded = true;
  const envFile = resolve(ROOT_DIR, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  loadEnvFile();

  const dataDir = resolve(ROOT_DIR, 'data');

  const parsed = ConfigSchema.safeParse({
    jira: {
      baseUrl: env.JIRA_BASE_URL,
      email: env.JIRA_EMAIL,
      apiToken: env.JIRA_API_TOKEN,
    },
    trigger: {
      label: env.TRIGGER_LABEL,
      status: env.TRIGGER_STATUS,
      mode: env.TRIGGER_MODE,
      pollIntervalMs: env.POLL_INTERVAL_MS,
    },
    github: env.GITHUB_TOKEN ? { token: env.GITHUB_TOKEN } : undefined,
    git: { remote: env.GIT_REMOTE },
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
      autoMerge: env.AUTO_MERGE,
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

/** Whether Jira credentials are present. Loads `.env` first, or it would lie. */
export function isConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  loadEnvFile();
  return Boolean(env.JIRA_BASE_URL && env.JIRA_EMAIL && env.JIRA_API_TOKEN);
}
