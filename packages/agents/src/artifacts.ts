import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { z } from 'zod';

export type ArtifactResult<T> =
  | { ok: true; data: T; path: string }
  | { ok: false; error: string; path: string };

export function artifactPath(worktreePath: string, artifactDir: string, file: string): string {
  return resolve(worktreePath, artifactDir, file);
}

export function ensureArtifactDir(worktreePath: string, artifactDir: string): string {
  const dir = resolve(worktreePath, artifactDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Reads and validates an agent's structured output.
 *
 * Every failure message is written to be handed straight back to the agent as a
 * repair instruction, so it must say precisely what is wrong and where.
 */
export function readArtifact<S extends z.ZodType>(
  worktreePath: string,
  artifactDir: string,
  file: string,
  schema: S,
): ArtifactResult<z.infer<S>> {
  const path = artifactPath(worktreePath, artifactDir, file);

  if (!existsSync(path)) {
    return { ok: false, path, error: `The file ${artifactDir}/${file} was never written.` };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      path,
      error: `${artifactDir}/${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    return { ok: false, path, error: `${artifactDir}/${file} does not match the required schema:\n${issues}` };
  }

  return { ok: true, data: parsed.data, path };
}

/** The instruction handed back to the agent on its repair turn. */
export function repairPrompt(artifactDir: string, file: string, error: string): string {
  return [
    `Your structured output was rejected:`,
    '',
    error,
    '',
    `Rewrite ${artifactDir}/${file} so it matches the schema exactly. Change only that file.`,
    'Do not redo the work — the rest of what you did is fine.',
  ].join('\n');
}
