import { resolve } from 'node:path';
import { truncate, type EventType } from '@autosdlc/core';
import { startHookServer, type HookEvent } from './hook-server.ts';
import { buildHookSettings, writeStepSettings } from './settings.ts';
import { runClaude, usageOf, type PermissionMode, type RunnerResult } from './spawn.ts';
import type { PolicyContext } from './policy.ts';
import {
  isApiRetry,
  isSubagentMessage,
  textOf,
  thinkingOf,
  type RunnerMessage,
} from './messages.ts';

export interface StepEvent {
  type: EventType;
  payload: Record<string, unknown>;
}

export interface RunStepOptions {
  runId: string;
  stepId: string;
  /** Role label for the feed, e.g. 'dev'. */
  agent: string;
  prompt: string;
  /** The git worktree the agent operates in. */
  cwd: string;
  /** Where per-step settings files are written — outside the worktree. */
  runtimeDir: string;
  hookScriptPath: string;
  policy: PolicyContext;

  model?: string;
  permissionMode: PermissionMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  appendSystemPromptFile?: string;
  resumeSessionId?: string;
  maxTurns?: number;
  timeoutMs?: number;
  includePartialMessages?: boolean;

  signal?: AbortSignal;
  onEvent?(event: StepEvent): void;
  /** Raw hook payloads, for diagnosing what Claude Code actually sends. */
  onRawHook?(event: HookEvent): void;
  env?: NodeJS.ProcessEnv;
}

export interface StepResult extends RunnerResult {
  denials: Array<{ rule: string; reason: string; toolName: string }>;
  settingsPath: string;
}

/**
 * Runs one agent step end to end: policy server up, settings written, process
 * spawned, stream and hooks translated into events, everything torn down.
 *
 * The two sources are complementary and both are needed. The NDJSON stream is
 * what the agent *said* — its reasoning and its intent. The hook bridge is what
 * the agent *did* — the tool calls that actually executed, with their results.
 * Reconstructing a run from either alone leaves a hole.
 */
export async function runStep(options: RunStepOptions): Promise<StepResult> {
  const emit = (type: EventType, payload: Record<string, unknown> = {}) =>
    options.onEvent?.({ type, payload });

  const hookServer = await startHookServer({
    policy: options.policy,
    onHook: (event) => {
      options.onRawHook?.(event);
      emitHookEvent(event, emit);
    },
  });

  const settingsPath = writeStepSettings(
    options.runtimeDir,
    options.runId,
    options.stepId,
    buildHookSettings({
      hookScriptPath: resolve(options.hookScriptPath),
      port: hookServer.port,
      runId: options.runId,
      stepId: options.stepId,
    }),
  );

  emit('agent.started', {
    agent: options.agent,
    model: options.model ?? 'default',
    cwd: options.cwd,
    resumed: Boolean(options.resumeSessionId),
    resumeSessionId: options.resumeSessionId ?? null,
    policyPort: hookServer.port,
  });

  try {
    const result = await runClaude({
      prompt: options.prompt,
      cwd: options.cwd,
      model: options.model,
      permissionMode: options.permissionMode,
      allowedTools: options.allowedTools,
      disallowedTools: options.disallowedTools,
      appendSystemPromptFile: options.appendSystemPromptFile,
      settingsPath,
      resumeSessionId: options.resumeSessionId,
      maxTurns: options.maxTurns,
      timeoutMs: options.timeoutMs,
      includePartialMessages: options.includePartialMessages,
      forwardSubagentText: true,
      signal: options.signal,
      env: options.env,
      onMessage: (message) => emitStreamEvent(message, emit),
    });

    emit('agent.finished', {
      agent: options.agent,
      status: result.status,
      sessionId: result.sessionId,
      exitCode: result.exitCode,
      denials: hookServer.denials.length,
      malformedLines: result.malformed.length,
      durationMs: result.durationMs,
      ...usageOf(result.result),
    });

    return { ...result, denials: hookServer.denials, settingsPath };
  } finally {
    await hookServer.close();
  }
}

function emitStreamEvent(
  message: RunnerMessage,
  emit: (type: EventType, payload?: Record<string, unknown>) => void,
): void {
  if (isApiRetry(message)) {
    emit('api.retry', {
      attempt: message.attempt,
      maxRetries: message.max_retries,
      retryDelayMs: message.retry_delay_ms,
      error: message.error,
      status: message.error_status,
    });
    if (message.error === 'rate_limit') {
      emit('rate_limit.wait', { retryDelayMs: message.retry_delay_ms, attempt: message.attempt });
    }
    return;
  }

  const text = textOf(message);
  if (text.trim().length > 0) {
    emit(isSubagentMessage(message) ? 'subagent.text' : 'agent.text', {
      text: truncate(text, 4000),
      ...(isSubagentMessage(message)
        ? { parentToolUseId: (message as { parent_tool_use_id?: string }).parent_tool_use_id }
        : {}),
    });
  }

  const thinking = thinkingOf(message);
  if (thinking.trim().length > 0) {
    emit('agent.thinking', { text: truncate(thinking, 4000) });
  }
}

function emitHookEvent(
  event: HookEvent,
  emit: (type: EventType, payload?: Record<string, unknown>) => void,
): void {
  const { payload, decision } = event;
  const base = {
    toolName: payload.tool_name ?? null,
    toolUseId: payload.tool_use_id ?? null,
    ...(payload.agent_id ? { agentId: payload.agent_id, agentType: payload.agent_type } : {}),
  };

  if (payload.hook_event_name === 'PreToolUse') {
    if (decision && !decision.allow) {
      emit('tool.denied', {
        ...base,
        rule: decision.rule,
        reason: decision.reason,
        input: truncate(payload.tool_input, 1000),
      });
      return;
    }
    emit('tool.pre', { ...base, input: truncate(payload.tool_input, 1000) });
    return;
  }

  if (payload.hook_event_name === 'PostToolUse') {
    emit('tool.post', {
      ...base,
      output: truncate(payload.tool_response ?? payload.tool_output, 2000),
      durationMs: payload.duration_ms ?? null,
    });
  }
}
