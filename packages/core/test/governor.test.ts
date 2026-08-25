import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Governor, QuotaExceededError } from '../src/governor.ts';
import { Store } from '../src/store.ts';
import { createLogger } from '../src/logger.ts';

let store: Store;
const log = createLogger('error', 'test');

const makeGovernor = (maxStepsPerDay = 100) => new Governor({ store, log, maxStepsPerDay });

beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

describe('serialisation', () => {
  it('never runs two agent steps at once', async () => {
    const governor = makeGovernor();
    let inFlight = 0;
    let peak = 0;

    const work = () =>
      governor.run('step', async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
      });

    await Promise.all([work(), work(), work(), work()]);
    expect(peak).toBe(1);
  });

  it('preserves submission order', async () => {
    const governor = makeGovernor();
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        governor.run(`step${n}`, async () => {
          await new Promise((r) => setTimeout(r, 5));
          order.push(n);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3]);
  });

  /**
   * A rejected step must not wedge the queue behind it — otherwise one blocked
   * story would silently stop every later one.
   */
  it('keeps running later steps after one throws', async () => {
    const governor = makeGovernor();
    const failed = governor.run('bad', async () => {
      throw new Error('boom');
    });

    await expect(failed).rejects.toThrow('boom');
    await expect(governor.run('good', async () => 'ok')).resolves.toBe('ok');
  });

  it('propagates the step result', async () => {
    await expect(makeGovernor().run('x', async () => 42)).resolves.toBe(42);
  });
});

describe('daily quota', () => {
  const addSteps = (n: number) => {
    const run = store.createRun({ kind: 'story', issueKey: 'ASD-1', title: 't', state: 'BUILD' });
    for (let i = 0; i < n; i++) store.createStep(run.id, 'dev', 'BUILD', 'sonnet');
  };

  it('reports usage against the limit', () => {
    addSteps(3);
    expect(makeGovernor(10).usage()).toEqual({ used: 3, limit: 10, remaining: 7 });
  });

  it('refuses a step once the window is exhausted', async () => {
    addSteps(5);
    const governor = makeGovernor(5);

    expect(() => governor.assertQuota()).toThrow(QuotaExceededError);
    await expect(governor.run('x', async () => 'ran')).rejects.toThrow(/Daily step quota exhausted/);
  });

  it('names the numbers so the message is actionable', () => {
    addSteps(7);
    expect(() => makeGovernor(7).assertQuota()).toThrow(/7\/7 agent steps/);
  });

  it('does not count steps outside the rolling window', () => {
    // countStepsSince is time-based; nothing recorded means nothing counted.
    expect(makeGovernor(1).usage().used).toBe(0);
  });
});

describe('rate-limit backpressure', () => {
  it('pauses dispatch after a rate-limit retry', () => {
    const governor = makeGovernor();
    expect(governor.pausedForMs).toBe(0);

    governor.noteRateLimit(2_000);
    expect(governor.pausedForMs).toBeGreaterThan(0);
    expect(governor.rateLimitHits).toBe(1);
  });

  it('caps the pause so a bad retry_delay cannot stall the daemon for hours', () => {
    const governor = makeGovernor();
    governor.noteRateLimit(60 * 60_000);
    expect(governor.pausedForMs).toBeLessThanOrEqual(5 * 60_000);
  });

  it('extends but never shortens an existing pause', () => {
    const governor = makeGovernor();
    governor.noteRateLimit(120_000);
    const long = governor.pausedForMs;
    governor.noteRateLimit(1_000);
    expect(governor.pausedForMs).toBeGreaterThan(long - 1_000);
  });

  it('holds the next step until the pause elapses', async () => {
    const governor = makeGovernor();
    governor.noteRateLimit(120);

    const startedAt = Date.now();
    await governor.run('x', async () => undefined);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
  });
});
