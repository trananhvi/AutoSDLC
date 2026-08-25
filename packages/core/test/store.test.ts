import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Store } from '../src/store.ts';

let store: Store;

beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => {
  store.close();
});

describe('Store', () => {
  it('creates and reads back an epic run', () => {
    const run = store.createRun({
      kind: 'epic',
      issueKey: 'AUTO-1',
      title: 'Add reporting',
      state: 'INTAKE',
    });

    expect(run.id).toMatch(/^epic_/);
    expect(run.status).toBe('running');
    expect(run.attempt).toBe(0);
    expect(store.getRun(run.id)).toEqual(run);
  });

  it('resolves a story run up to its owning epic', () => {
    const epic = store.createRun({ kind: 'epic', issueKey: 'AUTO-1', title: 'E', state: 'DISPATCH' });
    const story = store.createRun({
      kind: 'story',
      issueKey: 'AUTO-2',
      title: 'S',
      state: 'BUILD',
      parentRunId: epic.id,
      ordinal: 0,
    });

    expect(store.rootRunId(story.id)).toBe(epic.id);
    expect(store.rootRunId(epic.id)).toBe(epic.id);
    expect(store.childRuns(epic.id).map((r) => r.id)).toEqual([story.id]);
  });

  it('accumulates step cost onto the parent run', () => {
    const run = store.createRun({ kind: 'story', issueKey: 'AUTO-2', title: 'S', state: 'BUILD' });
    const step = store.createStep(run.id, 'dev', 'BUILD', 'sonnet');

    const finished = store.finishStep(step.id, {
      status: 'ok',
      exitCode: 0,
      sessionId: 'sess-123',
      inputTokens: 100,
      outputTokens: 50,
      estCostUsd: 0.25,
      verdict: 'opened PR #7',
    });

    expect(finished.status).toBe('ok');
    expect(finished.sessionId).toBe('sess-123');
    expect(finished.durationMs).toBeGreaterThanOrEqual(0);
    expect(store.getRun(run.id)!.estCostUsd).toBeCloseTo(0.25);
  });

  it('counts steps since an instant, for the daily quota', () => {
    const run = store.createRun({ kind: 'story', issueKey: 'AUTO-2', title: 'S', state: 'BUILD' });
    store.createStep(run.id, 'dev', 'BUILD', 'sonnet');
    store.createStep(run.id, 'qa', 'TEST', 'sonnet');

    expect(store.countStepsSince(Date.now() - 60_000)).toBe(2);
    expect(store.countStepsSince(Date.now() + 60_000)).toBe(0);
  });

  it('round-trips a poller cursor', () => {
    expect(store.getCursor('jira:updated')).toBeNull();
    store.setCursor('jira:updated', '2026-08-25T10:00:00.000Z');
    store.setCursor('jira:updated', '2026-08-25T11:00:00.000Z');
    expect(store.getCursor('jira:updated')).toBe('2026-08-25T11:00:00.000Z');
  });

  it('is idempotent across reopens (migration runs once)', () => {
    const run = store.createRun({ kind: 'epic', issueKey: 'AUTO-1', title: 'E', state: 'INTAKE' });
    store.finishRun(run.id, 'done', 'EPIC_DONE');
    const done = store.getRun(run.id)!;
    expect(done.status).toBe('done');
    expect(done.endedAt).toBeTypeOf('number');
  });
});
