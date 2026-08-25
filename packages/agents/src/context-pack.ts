import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Project, TargetContract } from '@autosdlc/core';
import type { Ticket } from '@autosdlc/connectors';

export interface ContextPackInput {
  project: Project;
  contract: TargetContract;
  worktreePath: string;
  ticket: Ticket;
  /** Stories already merged in this epic, so the agent knows what moved. */
  precedingStories?: Array<{ key: string; summary: string }>;
}

/**
 * The "common source of truth" layer: everything an agent should know about
 * this repository before it touches a line of it.
 *
 * Written as `CLAUDE.md` into the worktree, which Claude Code loads
 * automatically. The target repo gitignores that filename, so it never reaches
 * a pull request diff.
 *
 * Kept small deliberately. A tight repo map beats letting the agent grep
 * blindly, but an enormous context pack is just an expensive way to bury the
 * three facts that matter.
 */
export function buildContextPack(input: ContextPackInput): string {
  const { project, contract, worktreePath, ticket } = input;
  const sections: string[] = [];

  sections.push(
    `# Repository context`,
    '',
    `This is **${project.owner}/${project.repo}**${project.label ? ` — ${project.label}` : ''}.`,
    `You are working in an isolated git worktree on branch \`${contract.branchPrefix}${ticket.key}\`,`,
    `created from \`${project.baseBranch}\`.`,
    '',
  );

  sections.push(
    `## Commands`,
    '',
    '| Purpose | Command |',
    '|---|---|',
    `| Run the tests | \`${contract.testCommand}\` |`,
    contract.typecheckCommand ? `| Typecheck | \`${contract.typecheckCommand}\` |` : '',
    contract.installCommand ? `| Install dependencies | \`${contract.installCommand}\` |` : '',
    '',
    'The test command is the single source of truth for whether your change works.',
    '',
  );

  const map = repoMap(worktreePath);
  if (map.length > 0) {
    sections.push('## Repository layout', '', '```', ...map, '```', '');
  }

  if (contract.entryPoints.length > 0) {
    sections.push(
      '## Start here',
      '',
      ...contract.entryPoints.map((path) => `- \`${path}\``),
      '',
    );
  }

  const conventions = readConventions(worktreePath, contract);
  if (conventions) {
    sections.push(
      '## Conventions (from the repository)',
      '',
      'These are rules, not suggestions. Code that violates them will be rejected in review.',
      '',
      conventions.trim(),
      '',
    );
  }

  if (input.precedingStories?.length) {
    sections.push(
      '## Already delivered in this epic',
      '',
      'These stories are merged. The code they added is present — build on it, do not duplicate it.',
      '',
      ...input.precedingStories.map((s) => `- **${s.key}** ${s.summary}`),
      '',
    );
  }

  if (contract.protectedPaths.length > 0) {
    sections.push(
      '## Protected paths',
      '',
      'These files must not be modified. Attempts to write them are blocked.',
      '',
      ...contract.protectedPaths.map((path) => `- \`${path}\``),
      '',
    );
  }

  return sections.filter((line) => line !== '').join('\n') + '\n';
}

export function writeContextPack(worktreePath: string, contents: string): string {
  const path = resolve(worktreePath, 'CLAUDE.md');
  writeFileSync(path, contents, 'utf8');
  return path;
}

/** Renders the story itself as the agent's prompt. */
export function buildStoryPrompt(ticket: Ticket, acceptanceCriteria: string[] = []): string {
  const parts = [
    `Implement story ${ticket.key}: ${ticket.summary}`,
    '',
    '## Description',
    '',
    ticket.description.trim() || '(none provided)',
  ];

  if (acceptanceCriteria.length > 0) {
    parts.push('', '## Acceptance criteria', '', ...acceptanceCriteria.map((c) => `- ${c}`));
  }

  parts.push(
    '',
    'Read CLAUDE.md first. Implement the story, write tests, run the full suite until it',
    'passes, then commit. Do not push — the orchestrator publishes your branch.',
  );

  return parts.join('\n');
}

const IGNORED = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', '.autosdlc', '.next', '.turbo',
]);

/**
 * A shallow tree: two levels is enough to orient an agent without spending a
 * thousand tokens describing a `node_modules` it should never open.
 */
function repoMap(root: string, maxEntries = 60): string[] {
  const lines: string[] = [];

  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 2 || lines.length >= maxEntries) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const visible = entries
      .filter((e) => !IGNORED.has(e.name) && !e.name.startsWith('.'))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

    for (const entry of visible) {
      if (lines.length >= maxEntries) {
        lines.push(`${prefix}…`);
        return;
      }
      lines.push(`${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`);
      if (entry.isDirectory()) walk(join(dir, entry.name), `${prefix}  `, depth + 1);
    }
  };

  walk(root, '', 0);
  return lines;
}

function readConventions(worktreePath: string, contract: TargetContract): string | null {
  if (!contract.conventionsFile) return null;
  const path = resolve(worktreePath, contract.conventionsFile);
  if (!existsSync(path)) return null;
  const contents = readFileSync(path, 'utf8');
  // Guard against a conventions file that has grown into a book.
  return contents.length > 8000 ? `${contents.slice(0, 8000)}\n\n…(truncated)` : contents;
}
