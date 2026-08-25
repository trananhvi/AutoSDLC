import { exec } from 'node:child_process';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/**
 * Runs a shell command from a target repo's contract (`npm test`,
 * `dotnet test`, …).
 *
 * Uses a shell because the contract declares a command line, not an argv. That
 * is fine here: the string comes from a repository's own config file, not from
 * an agent. Anything an *agent* runs goes through Claude Code's Bash tool and
 * the PreToolUse policy instead.
 *
 * Never rejects on a non-zero exit — a failing test suite is a result, not an
 * exception.
 */
export function runCommand(
  cwd: string,
  command: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const child = exec(
      command,
      {
        cwd,
        timeout: options.timeoutMs ?? 600_000,
        maxBuffer: 32 * 1024 * 1024,
        env: options.env ?? process.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const killed = Boolean(error && (error as { killed?: boolean }).killed);
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
          durationMs: Date.now() - startedAt,
          timedOut: killed,
        });
      },
    );
    child.on('error', () => undefined);
  });
}
