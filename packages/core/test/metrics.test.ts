import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { EventBus } from '../src/events.ts';
import { computeMetrics } from '../src/metrics.ts';

let store: Store;
let dir: string;
let bus: EventBus;

beforeEach(() => {
  store = new Store(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'autosdlc-metrics-'));
  bus = new EventBus(store, dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('empty history', () => {
  it('reports nulls rather than a misleading zero', () => {
    const m = computeMetrics(store);
    // 0% success over no runs is a different claim from "no data".
    expect(m.stories.successRate).toBeNull();
    expect(m.stories.avgApiEquivUsd).toBeNull();
    expect(m.quality.amendmentRate).toBeNull();
    expect(m.agents).toEqual([]);
  });
});

describe('rates and denominators', () => {
  it('excludes running work from success rates', () => {
    const done = store.createRun({ kind: 'story', issueKey: 'ASD-1', title: 'a', state: 'DONE' });
    store.finishRun(done.id, 'done', 'DONE');
    store.createRun({ kind: 'story', issueKey: 'ASD-2', title: 'b', state: 'BUILD' }); // still running

    const m = computeMetrics(store);
    expect(m.stories.total).toBe(2);
    expect(m.stories.done).toBe(1);
    // 1 of 1 finished, not 1 of 2 total.
    expect(m.stories.successRate).toBe(1);
  });

  it('computes the rework rate from attempts', () => {
    for (const key of ['ASD-1', 'ASD-2', 'ASD-3', 'ASD-4']) {
      const run = store.createRun({ kind: 'story', issueKey: key, title: key, state: 'DONE' });
      if (key === 'ASD-1') store.bumpAttempt(run.id);
      store.finishRun(run.id, 'done', 'DONE');
    }
    const m = computeMetrics(store);
    expect(m.stories.reworked).toBe(1);
    expect(m.stories.reworkRate).toBe(0.25);
  });

  it('counts blocked runs as human interventions', () => {
    const run = store.createRun({ kind: 'story', issueKey: 'ASD-1', title: 'a', state: 'BUILD' });
    store.finishRun(run.id, 'blocked', 'NEEDS_HUMAN', 'stuck');
    expect(computeMetrics(store).governance.humanInterventions).toBe(1);
  });
});

describe('spend by agent', () => {
  it('attributes spend and shares to the role that incurred it', () => {
    const run = store.createRun({ kind: 'story', issueKey: 'ASD-1', title: 'a', state: 'BUILD' });
    const dev = store.createStep(run.id, 'dev', 'BUILD', 'sonnet');
    const reviewer = store.createStep(run.id, 'reviewer', 'REVIEW', 'opus');
    store.finishStep(dev.id, { status: 'ok', estCostUsd: 1, inputTokens: 100, outputTokens: 50 });
    store.finishStep(reviewer.id, { status: 'ok', estCostUsd: 3, inputTokens: 200, outputTokens: 60 });

    const m = computeMetrics(store);
    const byAgent = Object.fromEntries(m.agents.map((a) => [a.agent, a]));

    expect(byAgent.reviewer!.totalApiEquivUsd).toBe(3);
    expect(byAgent.reviewer!.shareOfSpend).toBe(0.75);
    expect(byAgent.dev!.shareOfSpend).toBe(0.25);
    expect(m.spend.totalApiEquivUsd).toBe(4);
  });

  it('omits roles that never ran', () => {
    const run = store.createRun({ kind: 'story', issueKey: 'ASD-1', title: 'a', state: 'BUILD' });
    store.createStep(run.id, 'dev', 'BUILD', 'sonnet');
    expect(computeMetrics(store).agents.map((a) => a.agent)).toEqual(['dev']);
  });
});

describe('quality, read back from events', () => {
  /**
   * Regression: metrics once derived roots from the runs table, so a story
   * re-parented to its epic after its events were written became invisible and
   * every quality figure silently read zero.
   */
  it('counts verdicts from a story re-parented after the fact', () => {
    const epic = store.createRun({ kind: 'epic', issueKey: 'ASD-1', title: 'e', state: 'DISPATCH' });
    const story = store.createRun({ kind: 'story', issueKey: 'ASD-2', title: 's', state: 'REVIEW' });

    bus.emit({ runId: story.id, type: 'agent.verdict', payload: { agent: 'reviewer', verdict: 'approve', blocking: 0 } });
    bus.emit({ runId: story.id, type: 'agent.verdict', payload: { agent: 'qa', verdict: 'pass', unverified: 2 } });
    bus.emit({ runId: story.id, type: 'tool.denied', payload: { rule: 'git.push.disabled' } });

    // Re-parent after the events exist, exactly as the old code path did.
    store.db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(epic.id, story.id);

    const m = computeMetrics(store);
    expect(m.quality.reviewsApproved).toBe(1);
    expect(m.quality.qaPassed).toBe(1);
    expect(m.quality.unverifiedFindings).toBe(2);
    expect(m.governance.denialsByRule['git.push.disabled']).toBe(1);
  });

  it('reports the BA amendment rate', () => {
    const run = store.createRun({ kind: 'story', issueKey: 'ASD-1', title: 's', state: 'REFINE' });
    bus.emit({ runId: run.id, type: 'agent.verdict', payload: { agent: 'ba-refine', amended: true } });
    bus.emit({ runId: run.id, type: 'agent.verdict', payload: { agent: 'ba-refine', amended: false } });

    const m = computeMetrics(store);
    expect(m.quality.refinements).toBe(2);
    expect(m.quality.amendedRefinements).toBe(1);
    expect(m.quality.amendmentRate).toBe(0.5);
  });

  it('groups denials by rule', () => {
    const run = store.createRun({ kind: 'story', issueKey: 'ASD-1', title: 's', state: 'BUILD' });
    for (const rule of ['fs.protected-path', 'fs.protected-path', 'git.push.disabled']) {
      bus.emit({ runId: run.id, type: 'tool.denied', payload: { rule } });
    }
    const m = computeMetrics(store);
    expect(m.governance.denialsByRule).toEqual({ 'fs.protected-path': 2, 'git.push.disabled': 1 });
    expect(m.governance.totalDenials).toBe(3);
  });
});
