import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface HookSettingsOptions {
  /** Absolute path to scripts/hook.js. */
  hookScriptPath: string;
  /** Port of the runner's ephemeral policy server. */
  port: number;
  runId: string;
  stepId: string;
  /** Seconds before Claude Code cancels a hook. */
  timeoutSec?: number;
}

/**
 * Hook configuration for `--settings`.
 *
 * `args` is present, so Claude Code spawns the command directly instead of
 * through a shell. That matters on Windows, where command hooks otherwise
 * default to bash and the path quoting becomes a source of silent failure.
 */
export function buildHookSettings(options: HookSettingsOptions): object {
  const args = (event: string) => [
    options.hookScriptPath,
    '--endpoint',
    `http://127.0.0.1:${options.port}/hook`,
    '--run',
    options.runId,
    '--step',
    options.stepId,
    '--event',
    event,
  ];

  const handler = (event: string) => ({
    matcher: '*',
    hooks: [
      {
        type: 'command',
        command: process.execPath,
        args: args(event),
        timeout: options.timeoutSec ?? 30,
      },
    ],
  });

  return {
    hooks: {
      PreToolUse: [handler('PreToolUse')],
      PostToolUse: [handler('PostToolUse')],
      Stop: [handler('Stop')],
    },
  };
}

/**
 * Writes the settings file for a step.
 *
 * Deliberately OUTSIDE the worktree: a `.claude/settings.json` inside the repo
 * the Dev agent is editing would be visible to it, editable by it, and would
 * end up in the pull request diff.
 */
export function writeStepSettings(
  runtimeDir: string,
  runId: string,
  stepId: string,
  settings: object,
): string {
  const path = resolve(runtimeDir, runId, `${stepId}.settings.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2), 'utf8');
  return path;
}
