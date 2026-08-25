import type { Logger } from './logger.ts';
import type { Store } from './store.ts';

export class QuotaExceededError extends Error {
  constructor(readonly used: number, readonly limit: number) {
    super(
      `Daily step quota exhausted: ${used}/${limit} agent steps in the last 24h. ` +
        'Raise MAX_STEPS_PER_DAY or wait for the window to roll.',
    );
    this.name = 'QuotaExceededError';
  }
}

export interface GovernorOptions {
  store: Store;
  log: Logger;
  maxStepsPerDay: number;
}

/**
 * Spends the plan allocation deliberately.
 *
 * Running on a Claude subscription rather than an API key changes what
 * governance means: the constraint is a rolling rate-limit window, not a bill.
 * So this class does three things — serialise, back off, and cap — rather than
 * counting dollars.
 */
export class Governor {
  #chain: Promise<unknown> = Promise.resolve();
  #pausedUntil = 0;
  #rateLimitHits = 0;

  constructor(private readonly options: GovernorOptions) {}

  /**
   * Runs one agent step, and only one at a time across the whole process.
   *
   * Sequential story execution already implies this; enforcing it here means a
   * stray manual `npm run cli -- story ...` cannot run concurrently with the
   * daemon and quietly double the burn rate.
   */
  run<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const result = this.#chain.then(async () => {
      await this.#waitOutPause();
      this.assertQuota();
      this.options.log.debug('step admitted', { label });
      return fn();
    });

    // Keep the chain alive even when a step rejects, or one failure would
    // deadlock every subsequent step behind it.
    this.#chain = result.catch(() => undefined);
    return result;
  }

  assertQuota(): void {
    const used = this.options.store.countStepsSince(Date.now() - 24 * 60 * 60 * 1000);
    if (used >= this.options.maxStepsPerDay) {
      throw new QuotaExceededError(used, this.options.maxStepsPerDay);
    }
  }

  /**
   * Records a rate-limit retry and holds the next step back.
   *
   * Claude Code does its own backoff within a step; this exists so the
   * *orchestrator* stops feeding it new steps while the window is exhausted,
   * instead of queueing four more agents behind a wall.
   */
  noteRateLimit(retryDelayMs: number): void {
    this.#rateLimitHits++;
    const until = Date.now() + Math.min(retryDelayMs, 5 * 60_000);
    if (until > this.#pausedUntil) this.#pausedUntil = until;
    this.options.log.warn('rate limited; pausing dispatch', {
      hits: this.#rateLimitHits,
      resumesInMs: this.#pausedUntil - Date.now(),
    });
  }

  get pausedForMs(): number {
    return Math.max(0, this.#pausedUntil - Date.now());
  }

  get rateLimitHits(): number {
    return this.#rateLimitHits;
  }

  /** Steps used in the rolling 24h window, and what remains. */
  usage(): { used: number; limit: number; remaining: number } {
    const used = this.options.store.countStepsSince(Date.now() - 24 * 60 * 60 * 1000);
    return { used, limit: this.options.maxStepsPerDay, remaining: Math.max(0, this.options.maxStepsPerDay - used) };
  }

  async #waitOutPause(): Promise<void> {
    const wait = this.pausedForMs;
    if (wait <= 0) return;
    this.options.log.info('waiting out the rate-limit pause', { ms: wait });
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
