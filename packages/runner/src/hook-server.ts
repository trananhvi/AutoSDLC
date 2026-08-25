import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { evaluateToolUse, type PolicyContext, type PolicyDecision } from './policy.ts';

/**
 * Claude Code's hook payload. Only the fields the policy needs are named; the
 * rest passes through to the event feed untouched.
 */
export interface HookPayload {
  hook_event_name: 'PreToolUse' | 'PostToolUse' | 'Stop' | 'SessionEnd' | string;
  session_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  /**
   * What the tool returned. The live payload uses `tool_response` (an object
   * with stdout/stderr/interrupted for Bash), not the `tool_output` the docs
   * describe. Both are accepted; `tool_response` is what actually arrives.
   */
  tool_response?: unknown;
  tool_output?: unknown;
  tool_use_id?: string;
  duration_ms?: number;
  cwd?: string;
  /** Present when the call came from a subagent. */
  agent_id?: string;
  agent_type?: string;
  [key: string]: unknown;
}

export interface HookEvent {
  payload: HookPayload;
  decision: PolicyDecision | null;
  runId: string;
  stepId: string;
}

export interface HookServerOptions {
  policy: PolicyContext;
  onHook?(event: HookEvent): void;
}

export interface HookServer {
  port: number;
  /** Every denial that fired, for the step's verdict. */
  denials: Array<{ rule: string; reason: string; toolName: string }>;
  close(): Promise<void>;
}

/**
 * An ephemeral policy endpoint bound to loopback for the life of one agent
 * step.
 *
 * In-process rather than a shared orchestrator route so the runner is testable
 * and usable on its own, and so a step's policy context can never be confused
 * with another concurrent step's.
 */
export async function startHookServer(options: HookServerOptions): Promise<HookServer> {
  const denials: HookServer['denials'] = [];

  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: { payload?: HookPayload; runId?: string; stepId?: string };
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'malformed hook payload' }));
        return;
      }

      const payload = body.payload ?? ({ hook_event_name: 'unknown' } as HookPayload);
      let decision: PolicyDecision | null = null;

      if (payload.hook_event_name === 'PreToolUse' && typeof payload.tool_name === 'string') {
        decision = evaluateToolUse(
          { toolName: payload.tool_name, toolInput: payload.tool_input ?? {} },
          options.policy,
        );
        if (!decision.allow) {
          denials.push({
            rule: decision.rule ?? 'unknown',
            reason: decision.reason ?? '',
            toolName: payload.tool_name,
          });
        }
      }

      options.onHook?.({
        payload,
        decision,
        runId: body.runId ?? '',
        stepId: body.stepId ?? '',
      });

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(hookResponse(payload, decision)));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    denials,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Only a denial produces output. Staying silent on allow leaves the normal
 * permission flow intact — returning `"allow"` would override the agent's own
 * `--allowedTools` scoping and quietly widen what it can do.
 */
export function hookResponse(payload: HookPayload, decision: PolicyDecision | null): object {
  if (payload.hook_event_name === 'PreToolUse' && decision && !decision.allow) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: decision.reason ?? 'Blocked by AutoSDLC policy.',
      },
    };
  }
  return {};
}
