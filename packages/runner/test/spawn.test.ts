import { describe, it, expect } from 'vitest';
import {
  STRIPPED_ENV_VARS,
  assertSafeArgs,
  buildArgs,
  childEnv,
  classify,
  usageOf,
  type RunClaudeOptions,
} from '../src/spawn.ts';
import { buildHookSettings } from '../src/settings.ts';
import { hookResponse } from '../src/hook-server.ts';
import type { ApiRetryMessage, ResultMessage } from '../src/messages.ts';

const base: RunClaudeOptions = {
  prompt: 'implement AUTO-2',
  cwd: '/tmp/worktree',
  permissionMode: 'acceptEdits',
};

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

describe('buildArgs', () => {
  it('always requests stream-json with --verbose', () => {
    const args = buildArgs(base);
    expect(flagValue(args, '--output-format')).toBe('stream-json');
    expect(args).toContain('--verbose');
  });

  it('always passes a permission mode, since -p starts in Manual', () => {
    expect(flagValue(buildArgs(base), '--permission-mode')).toBe('acceptEdits');
  });

  it('joins tool lists with commas', () => {
    const args = buildArgs({ ...base, allowedTools: ['Read', 'Edit'], disallowedTools: ['WebFetch'] });
    expect(flagValue(args, '--allowedTools')).toBe('Read,Edit');
    expect(flagValue(args, '--disallowedTools')).toBe('WebFetch');
  });

  it('omits optional flags that were not requested', () => {
    const args = buildArgs(base);
    for (const flag of ['--model', '--resume', '--max-turns', '--settings', '--mcp-config']) {
      expect(args, flag).not.toContain(flag);
    }
  });

  it('wires the rework loop through --resume', () => {
    expect(flagValue(buildArgs({ ...base, resumeSessionId: 'sess-9' }), '--resume')).toBe('sess-9');
  });

  it('refuses --bare before a process is ever created', () => {
    expect(() => buildArgs({ ...base, extraArgs: ['--bare'] })).toThrow(/never bills an API key/);
    expect(() => assertSafeArgs(['-p', 'x', '--bare'])).toThrow(/bare mode/);
  });
});

describe('childEnv', () => {
  it('strips every variable that could route inference somewhere billable', () => {
    const polluted: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    for (const key of STRIPPED_ENV_VARS) polluted[key] = 'set';

    const env = childEnv(polluted);
    for (const key of STRIPPED_ENV_VARS) expect(env[key], key).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
  });

  it('does not mutate the environment it was given', () => {
    const original: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-test' };
    childEnv(original);
    expect(original.ANTHROPIC_API_KEY).toBe('sk-test');
  });
});

describe('classify', () => {
  const ok = (over: Partial<ResultMessage> = {}): ResultMessage => ({
    type: 'result', subtype: 'success', is_error: false, session_id: 's', ...over,
  });
  const retry = (error: string): ApiRetryMessage => ({
    type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3,
    retry_delay_ms: 1000, error_status: 429, error,
  });
  const exit = (code: number | null) => ({ code, signal: null });

  it('is ok only on exit 0 with a non-error result', () => {
    expect(classify({ exit: exit(0), result: ok(), retries: [], abortReason: null })).toBe('ok');
    expect(classify({ exit: exit(0), result: ok({ is_error: true }), retries: [], abortReason: null })).toBe('failed');
    expect(classify({ exit: exit(0), result: null, retries: [], abortReason: null })).toBe('failed');
  });

  it('reports abort and timeout distinctly', () => {
    expect(classify({ exit: exit(143), result: null, retries: [], abortReason: 'user' })).toBe('aborted');
    expect(classify({ exit: exit(143), result: null, retries: [], abortReason: 'timeout' })).toBe('timeout');
  });

  it('separates auth failure from ordinary failure, so the daemon can stop', () => {
    expect(classify({ exit: exit(1), result: null, retries: [retry('authentication_failed')], abortReason: null }))
      .toBe('auth_failed');
    expect(classify({ exit: exit(1), result: null, retries: [retry('billing_error')], abortReason: null }))
      .toBe('auth_failed');
  });

  it('an auth failure outranks a rate limit', () => {
    const retries = [retry('rate_limit'), retry('authentication_failed')];
    expect(classify({ exit: exit(1), result: null, retries, abortReason: null })).toBe('auth_failed');
  });

  it('reports rate limiting so the governor waits rather than reworks', () => {
    expect(classify({ exit: exit(1), result: null, retries: [retry('rate_limit')], abortReason: null }))
      .toBe('rate_limited');
  });

  it('a rate limit that recovered is still ok', () => {
    expect(classify({ exit: exit(0), result: ok(), retries: [retry('rate_limit')], abortReason: null }))
      .toBe('ok');
  });

  it('a spawn error is a failure', () => {
    expect(classify({
      exit: { code: null, signal: null, error: new Error('ENOENT') },
      result: null, retries: [], abortReason: null,
    })).toBe('failed');
  });
});

describe('usageOf', () => {
  it('defaults every field so callers never juggle undefined', () => {
    expect(usageOf(null)).toEqual({
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      cacheCreationTokens: 0, estCostUsd: 0, numTurns: 0,
    });
  });

  it('reads the real result shape', () => {
    const usage = usageOf({
      type: 'result', subtype: 'success', is_error: false, session_id: 's',
      total_cost_usd: 0.087616, num_turns: 1,
      usage: {
        input_tokens: 2, output_tokens: 9,
        cache_read_input_tokens: 28014, cache_creation_input_tokens: 7242,
      },
    });
    expect(usage).toEqual({
      inputTokens: 2, outputTokens: 9, cacheReadTokens: 28014,
      cacheCreationTokens: 7242, estCostUsd: 0.087616, numTurns: 1,
    });
  });
});

describe('buildHookSettings', () => {
  const settings = buildHookSettings({
    hookScriptPath: '/repo/scripts/hook.js', port: 51234, runId: 'run_1', stepId: 'step_1',
  }) as { hooks: Record<string, Array<{ matcher: string; hooks: Array<{ command: string; args: string[] }> }>> };

  it('registers the three lifecycle points we instrument', () => {
    expect(Object.keys(settings.hooks).sort()).toEqual(['PostToolUse', 'PreToolUse', 'Stop']);
  });

  it('spawns node directly with args, avoiding a shell on Windows', () => {
    const handler = settings.hooks.PreToolUse![0]!.hooks[0]!;
    expect(handler.command).toBe(process.execPath);
    expect(handler.args[0]).toBe('/repo/scripts/hook.js');
    expect(handler.args).toContain('http://127.0.0.1:51234/hook');
  });

  it('passes the run and step ids the hook payload does not carry', () => {
    const handler = settings.hooks.PreToolUse![0]!.hooks[0]!;
    expect(handler.args[handler.args.indexOf('--run') + 1]).toBe('run_1');
    expect(handler.args[handler.args.indexOf('--step') + 1]).toBe('step_1');
  });
});

describe('hookResponse', () => {
  it('emits the documented deny shape', () => {
    const response = hookResponse(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash' },
      { allow: false, rule: 'git.push.protected-branch', reason: 'nope' },
    );
    expect(response).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'nope',
      },
    });
  });

  it('stays silent on allow, leaving the agent tool scoping intact', () => {
    expect(hookResponse({ hook_event_name: 'PreToolUse', tool_name: 'Read' }, { allow: true })).toEqual({});
    expect(hookResponse({ hook_event_name: 'PostToolUse' }, null)).toEqual({});
  });
});
