import { spawn } from 'node:child_process';
import type { StepStatus } from '@autosdlc/core';
import { resolveClaudeBin } from './claude-bin.ts';
import { StreamParser, type MalformedLine } from './stream-parser.ts';
import {
  isApiRetry,
  isResult,
  isSystemInit,
  type ApiRetryMessage,
  type ResultMessage,
  type RunnerMessage,
} from './messages.ts';

export type PermissionMode = 'acceptEdits' | 'dontAsk' | 'auto' | 'plan' | 'manual';

export interface RunClaudeOptions {
  prompt: string;
  /** The git worktree the agent operates in. */
  cwd: string;
  model?: string;
  permissionMode: PermissionMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  appendSystemPromptFile?: string;
  settingsPath?: string;
  mcpConfigPath?: string;
  /** Continues a previous step's session — the rework loop's whole point. */
  resumeSessionId?: string;
  maxTurns?: number;
  timeoutMs?: number;
  includePartialMessages?: boolean;
  forwardSubagentText?: boolean;
  extraArgs?: string[];
  signal?: AbortSignal;
  onMessage?(message: RunnerMessage): void;
  onStderr?(chunk: string): void;
  env?: NodeJS.ProcessEnv;
}

export interface RunnerResult {
  status: StepStatus;
  sessionId: string | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  result: ResultMessage | null;
  retries: ApiRetryMessage[];
  malformed: MalformedLine[];
  messageCount: number;
  durationMs: number;
  stderr: string;
  error?: string;
}

/**
 * Environment variables that would route inference somewhere billable.
 *
 * Stripped from every child process. `--bare` is separately refused in
 * `assertSafeArgs`. Between the two, a step cannot spend money on an API key
 * even if the surrounding shell is configured to.
 */
export const STRIPPED_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
] as const;

export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of STRIPPED_ENV_VARS) delete env[key];
  return env;
}

/**
 * `--bare` skips OAuth entirely and demands an API key. It is the single flag
 * that would silently turn this project into a billed one, so it is refused
 * before a process is ever created.
 */
export function assertSafeArgs(args: readonly string[]): void {
  if (args.includes('--bare')) {
    throw new Error(
      'Refusing to spawn `claude --bare`: bare mode does not read the subscription login ' +
        'and requires ANTHROPIC_API_KEY. AutoSDLC never bills an API key.',
    );
  }
}

/** Pure and separately testable — the flag list is easy to get subtly wrong. */
export function buildArgs(options: RunClaudeOptions): string[] {
  const args = ['-p', options.prompt, '--output-format', 'stream-json', '--verbose'];

  if (options.includePartialMessages) args.push('--include-partial-messages');
  if (options.forwardSubagentText) args.push('--forward-subagent-text');
  if (options.model) args.push('--model', options.model);

  // Mandatory: `-p` starts in Manual mode on every plan, so without this every
  // tool call would block forever waiting for a prompt nobody can answer.
  args.push('--permission-mode', options.permissionMode);

  if (options.allowedTools?.length) args.push('--allowedTools', options.allowedTools.join(','));
  if (options.disallowedTools?.length) {
    args.push('--disallowedTools', options.disallowedTools.join(','));
  }
  if (options.appendSystemPromptFile) {
    args.push('--append-system-prompt-file', options.appendSystemPromptFile);
  }
  if (options.settingsPath) args.push('--settings', options.settingsPath);
  if (options.mcpConfigPath) args.push('--mcp-config', options.mcpConfigPath);
  if (options.resumeSessionId) args.push('--resume', options.resumeSessionId);
  if (options.maxTurns !== undefined) args.push('--max-turns', String(options.maxTurns));
  if (options.extraArgs?.length) args.push(...options.extraArgs);

  assertSafeArgs(args);
  return args;
}

/**
 * Windows has no POSIX signals: `child.kill('SIGINT')` maps to TerminateProcess
 * and is not the graceful stop it is on Unix. Claude Code documents that a
 * resumed session continues the turn an abrupt stop left unfinished, so the
 * session stays usable either way — but the turn is not cleanly ended, and the
 * distinction is worth knowing when reading a truncated transcript.
 */
const STOP_SIGNAL: NodeJS.Signals = process.platform === 'win32' ? 'SIGTERM' : 'SIGINT';
const HARD_KILL_GRACE_MS = 10_000;
/** After this, stop waiting for `close` and report the result we have. */
const ABANDON_AFTER_KILL_MS = 30_000;

/**
 * Kills the whole process tree.
 *
 * `child.kill()` signals only the direct child. On Windows that is not enough:
 * `claude.exe` spawns its own children, which inherit the stdio pipes and keep
 * them open, so the `close` event never fires and the runner waits forever. A
 * 15-minute step timeout once took 6.6 hours this way — the abort fired on
 * schedule and the process simply outlived it.
 */
function killTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (process.platform === 'win32' && child.pid) {
    // /T kills the tree, /F forces it. Windows has no graceful equivalent.
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => child.kill(signal));
    return;
  }
  child.kill(signal);
}

export async function runClaude(options: RunClaudeOptions): Promise<RunnerResult> {
  const startedAt = Date.now();
  const bin = resolveClaudeBin(options.env);
  const args = buildArgs(options);

  const parser = new StreamParser();
  const retries: ApiRetryMessage[] = [];
  let sessionId: string | null = options.resumeSessionId ?? null;
  let result: ResultMessage | null = null;
  let messageCount = 0;
  let stderr = '';

  let abortReason: 'user' | 'timeout' | null = null;

  const child = spawn(bin.file, args, {
    cwd: options.cwd,
    env: childEnv(options.env),
    shell: bin.useShell,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const handle = (messages: RunnerMessage[]) => {
    for (const message of messages) {
      messageCount++;
      if (isSystemInit(message) && message.session_id) sessionId = message.session_id;
      if (isApiRetry(message)) retries.push(message);
      if (isResult(message)) {
        result = message;
        if (message.session_id) sessionId = message.session_id;
      }
      options.onMessage?.(message);
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => handle(parser.push(chunk)));

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    options.onStderr?.(chunk);
  });

  let hardKill: NodeJS.Timeout | undefined;
  let abandon: NodeJS.Timeout | undefined;
  let abandoned = false;
  const stop = (reason: 'user' | 'timeout') => {
    if (abortReason) return;
    abortReason = reason;
    killTree(child, STOP_SIGNAL);

    hardKill = setTimeout(() => killTree(child, 'SIGKILL'), HARD_KILL_GRACE_MS);
    hardKill.unref();

    // Last resort. If the tree still will not die, stop waiting on it rather
    // than letting one wedged step hold the whole pipeline open indefinitely.
    abandon = setTimeout(() => {
      abandoned = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.emit('close', null, null);
    }, ABANDON_AFTER_KILL_MS);
    abandon.unref();
  };

  const onAbort = () => stop('user');
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const timeout = options.timeoutMs
    ? setTimeout(() => stop('timeout'), options.timeoutMs)
    : undefined;

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
    (resolveExit) => {
      child.on('error', (error) => resolveExit({ code: null, signal: null, error }));
      child.once('close', (code, signal) => resolveExit({ code, signal }));
    },
  );

  handle(parser.flush());
  if (timeout) clearTimeout(timeout);
  if (hardKill) clearTimeout(hardKill);
  if (abandon) clearTimeout(abandon);
  if (abandoned) stderr += '\n[runner] process tree would not exit; abandoned after kill.';
  options.signal?.removeEventListener('abort', onAbort);

  return {
    status: classify({ exit, result, retries, abortReason }),
    sessionId,
    exitCode: exit.code,
    signal: exit.signal,
    result,
    retries,
    malformed: parser.malformed,
    messageCount,
    durationMs: Date.now() - startedAt,
    stderr,
    error: exit.error?.message,
  };
}

const FATAL_AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'billing_error']);

/**
 * Turns an exit into a step status the state machine can act on.
 *
 * Auth failures are separated from generic failures deliberately: a broken
 * login must stop the whole daemon, whereas a failed step is just a step.
 */
export function classify(input: {
  exit: { code: number | null; signal: NodeJS.Signals | null; error?: Error };
  result: ResultMessage | null;
  retries: ApiRetryMessage[];
  abortReason: 'user' | 'timeout' | null;
}): StepStatus {
  const { exit, result, retries, abortReason } = input;

  if (abortReason === 'timeout') return 'timeout';
  if (abortReason === 'user') return 'aborted';
  if (exit.error) return 'failed';

  if (retries.some((r) => FATAL_AUTH_ERRORS.has(r.error))) return 'auth_failed';

  if (exit.code === 0 && result && !result.is_error) return 'ok';

  // Exhausted retries against a rate limit: not a failure of the work, and the
  // right response is to wait rather than to rework.
  if (retries.some((r) => r.error === 'rate_limit')) return 'rate_limited';

  return 'failed';
}

/** Token and cost totals, defaulted so callers never juggle undefined. */
export function usageOf(result: ResultMessage | null) {
  return {
    inputTokens: result?.usage?.input_tokens ?? 0,
    outputTokens: result?.usage?.output_tokens ?? 0,
    cacheReadTokens: result?.usage?.cache_read_input_tokens ?? 0,
    cacheCreationTokens: result?.usage?.cache_creation_input_tokens ?? 0,
    estCostUsd: result?.total_cost_usd ?? 0,
    numTurns: result?.num_turns ?? 0,
  };
}
