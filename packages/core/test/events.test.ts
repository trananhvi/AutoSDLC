import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { EventBus, truncate } from '../src/events.ts';

let store: Store;
let dir: string;
let bus: EventBus;

beforeEach(() => {
  store = new Store(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'autosdlc-events-'));
  bus = new EventBus(store, dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('EventBus', () => {
  it('writes to SQLite, JSONL, and subscribers in one call', () => {
    const run = store.createRun({ kind: 'epic', issueKey: 'AUTO-1', title: 'E', state: 'INTAKE' });
    const seen: string[] = [];
    bus.subscribe((e) => seen.push(e.type));

    bus.emit({ runId: run.id, type: 'run.started', payload: { issueKey: 'AUTO-1' } });

    expect(seen).toEqual(['run.started']);
    expect(store.eventsForRoot(run.id)).toHaveLength(1);
    expect(bus.replay(run.id)).toHaveLength(1);
  });

  it('files story events under the owning epic so one replay covers the feature', () => {
    const epic = store.createRun({ kind: 'epic', issueKey: 'AUTO-1', title: 'E', state: 'DISPATCH' });
    const story = store.createRun({
      kind: 'story', issueKey: 'AUTO-2', title: 'S', state: 'BUILD',
      parentRunId: epic.id, ordinal: 0,
    });

    bus.emit({ runId: epic.id, type: 'story.dispatched', payload: { key: 'AUTO-2' } });
    bus.emit({ runId: story.id, type: 'agent.started', payload: { agent: 'dev' } });

    const replayed = bus.replay(epic.id);
    expect(replayed.map((e) => e.type)).toEqual(['story.dispatched', 'agent.started']);
    expect(replayed.every((e) => e.rootRunId === epic.id)).toBe(true);
    // The story wrote no file of its own.
    expect(bus.replay(story.id)).toEqual([]);
  });

  it('replay from JSONL matches what SQLite recorded', () => {
    const run = store.createRun({ kind: 'epic', issueKey: 'AUTO-1', title: 'E', state: 'INTAKE' });
    for (let i = 0; i < 25; i++) {
      bus.emit({ runId: run.id, type: 'agent.text', payload: { i } });
    }
    expect(bus.replay(run.id)).toEqual(store.eventsForRoot(run.id));
  });

  it('a throwing subscriber cannot break the run producing events', () => {
    const run = store.createRun({ kind: 'epic', issueKey: 'AUTO-1', title: 'E', state: 'INTAKE' });
    bus.subscribe(() => {
      throw new Error('client disconnected mid-write');
    });

    expect(() => bus.emit({ runId: run.id, type: 'run.started' })).not.toThrow();
    expect(bus.replay(run.id)).toHaveLength(1);
  });
});

describe('truncate', () => {
  it('caps long strings and reports what was dropped', () => {
    const out = truncate('x'.repeat(3000), 100) as string;
    expect(out).toHaveLength(100 + '… [2900 more chars]'.length);
    expect(out).toContain('2900 more chars');
  });

  it('leaves small values untouched', () => {
    expect(truncate('short')).toBe('short');
    expect(truncate({ a: 1 })).toEqual({ a: 1 });
    expect(truncate(42)).toBe(42);
  });
});
