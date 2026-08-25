import { resolve } from 'node:path';
import type { AgentRole } from '@autosdlc/core';
import type { PermissionMode } from '@autosdlc/runner';

export interface RoleConfig {
  role: AgentRole;
  /** 'sonnet' | 'opus'. Under a subscription this is a rate-limit decision. */
  model: string;
  permissionMode: PermissionMode;
  allowedTools: string[];
  disallowedTools: string[];
  maxTurns: number;
  /** May the agent push? False for every role — the orchestrator publishes. */
  allowPush: boolean;
  promptFile: string;
}

const PROMPTS = resolve(import.meta.dirname, '..', 'prompts');

/**
 * Tool scoping is the strongest safety lever available, and the cheapest.
 *
 * The Reviewer has no write tools at all, so it cannot "fix" its way past a
 * finding. No role has WebFetch or WebSearch: an agent that reaches the
 * internet mid-build makes the run unreproducible. No role may push.
 */
const NO_NETWORK = ['WebFetch', 'WebSearch'];

export const ROLES: Record<AgentRole, RoleConfig> = {
  'ba-decompose': {
    role: 'ba-decompose',
    // Opus: the highest-leverage, least-recoverable judgment in the pipeline.
    model: 'opus',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Glob', 'Grep', 'Write'],
    disallowedTools: NO_NETWORK,
    maxTurns: 40,
    allowPush: false,
    promptFile: resolve(PROMPTS, 'ba-decompose.md'),
  },
  'ba-refine': {
    role: 'ba-refine',
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Glob', 'Grep', 'Write'],
    disallowedTools: NO_NETWORK,
    maxTurns: 25,
    allowPush: false,
    promptFile: resolve(PROMPTS, 'ba-refine.md'),
  },
  dev: {
    role: 'dev',
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'],
    disallowedTools: NO_NETWORK,
    maxTurns: 60,
    allowPush: false,
    promptFile: resolve(PROMPTS, 'dev.md'),
  },
  reviewer: {
    role: 'reviewer',
    model: 'opus',
    permissionMode: 'acceptEdits',
    // No Edit, no Write except the verdict file: a reviewer that can change the
    // code under review is not a reviewer.
    allowedTools: ['Read', 'Glob', 'Grep', 'Bash', 'Write'],
    disallowedTools: [...NO_NETWORK, 'Edit', 'MultiEdit'],
    maxTurns: 30,
    allowPush: false,
    promptFile: resolve(PROMPTS, 'reviewer.md'),
  },
  qa: {
    role: 'qa',
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'],
    disallowedTools: NO_NETWORK,
    maxTurns: 40,
    allowPush: false,
    promptFile: resolve(PROMPTS, 'qa.md'),
  },
};
