import type { Logger } from '@autosdlc/core';

export interface ActiveRun {
  runId: string;
  issueKey: string;
  kind: 'epic' | 'story';
  startedAt: number;
  abort(): void;
}

/**
 * The in-flight runs this process owns.
 *
 * Exists so the dashboard's abort button has something to act on. An
 * `AbortController` cannot be recovered after a restart, so a run started by a
 * previous process is not abortable — the registry reports only what this
 * process can actually stop, rather than offering a button that silently does
 * nothing.
 */
export class RunRegistry {
  readonly #active = new Map<string, ActiveRun>();

  constructor(private readonly log: Logger) {}

  /**
   * The caller owns the controller because it must exist before the run does:
   * `signal` is passed into the run, but the run id only appears once the run
   * has created its own record.
   */
  register(runId: string, issueKey: string, kind: 'epic' | 'story', controller: AbortController): void {
    this.#active.set(runId, {
      runId,
      issueKey,
      kind,
      startedAt: Date.now(),
      abort: () => controller.abort(),
    });
  }

  finish(runId: string): void {
    this.#active.delete(runId);
  }

  abort(runId: string): boolean {
    const run = this.#active.get(runId);
    if (!run) return false;
    this.log.warn('abort requested from the dashboard', { runId, issueKey: run.issueKey });
    run.abort();
    return true;
  }

  list(): Array<Omit<ActiveRun, 'abort'>> {
    return [...this.#active.values()].map(({ abort, ...rest }) => rest);
  }

  has(runId: string): boolean {
    return this.#active.has(runId);
  }
}
