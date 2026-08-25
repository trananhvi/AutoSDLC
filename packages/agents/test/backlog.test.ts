import { describe, it, expect } from 'vitest';
import { BacklogSchema, findCycle, orderStories, type BacklogStory } from '../src/schemas.ts';

const story = (ordinal: number, dependsOn: number[] = []): BacklogStory => ({
  ordinal,
  title: `story ${ordinal}`,
  description: 'does a thing',
  acceptanceCriteria: ['it works'],
  testScenarios: [],
  dependsOn,
  size: 'S',
  filesLikelyTouched: [],
});

const backlog = (stories: BacklogStory[]) => ({ stories, outOfScope: [], assumptions: [], openQuestions: [] });

describe('findCycle', () => {
  it('returns null for an acyclic backlog', () => {
    expect(findCycle([story(0), story(1, [0]), story(2, [0, 1])])).toBeNull();
  });

  it('finds a direct cycle', () => {
    expect(findCycle([story(0, [1]), story(1, [0])])).not.toBeNull();
  });

  it('finds a longer cycle', () => {
    const cycle = findCycle([story(0, [2]), story(1, [0]), story(2, [1])]);
    expect(cycle).not.toBeNull();
    expect(cycle!.length).toBeGreaterThanOrEqual(3);
  });

  it('finds a self-dependency', () => {
    expect(findCycle([story(0, [0])])).not.toBeNull();
  });
});

describe('BacklogSchema validation', () => {
  it('accepts a well-formed backlog', () => {
    expect(BacklogSchema.safeParse(backlog([story(0), story(1, [0])])).success).toBe(true);
  });

  /**
   * A cycle cannot be dispatched. Rejecting it at validation turns it into a
   * repair turn, instead of a dispatcher that runs out of runnable stories.
   */
  it('rejects a dependency cycle and names it', () => {
    const result = BacklogSchema.safeParse(backlog([story(0, [1]), story(1, [0])]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes('dependency cycle'))).toBe(true);
    }
  });

  it('rejects a dependency on an ordinal that does not exist', () => {
    const result = BacklogSchema.safeParse(backlog([story(0, [7])]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes('ordinal 7, which does not exist'))).toBe(true);
    }
  });

  it('rejects a self-dependency with a clear message', () => {
    const result = BacklogSchema.safeParse(backlog([story(0, [0])]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes('depends on itself'))).toBe(true);
    }
  });

  it('rejects duplicate ordinals, since dependsOn would be ambiguous', () => {
    const result = BacklogSchema.safeParse(backlog([story(0), story(0)]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.message.includes('duplicate ordinal'))).toBe(true);
    }
  });

  it('requires at least one acceptance criterion per story', () => {
    const bad = { ...story(0), acceptanceCriteria: [] };
    expect(BacklogSchema.safeParse(backlog([bad as BacklogStory])).success).toBe(false);
  });

  it('rejects an empty backlog', () => {
    expect(BacklogSchema.safeParse(backlog([])).success).toBe(false);
  });

  it('applies defaults for the honesty fields', () => {
    const parsed = BacklogSchema.parse({ stories: [story(0)] });
    expect(parsed.outOfScope).toEqual([]);
    expect(parsed.openQuestions).toEqual([]);
    expect(parsed.assumptions).toEqual([]);
  });
});

describe('orderStories', () => {
  it('puts dependencies before dependants', () => {
    const ordered = orderStories([story(2, [1]), story(0), story(1, [0])]);
    expect(ordered.map((s) => s.ordinal)).toEqual([0, 1, 2]);
  });

  it('breaks ties by ordinal, so dispatch is deterministic', () => {
    const ordered = orderStories([story(3), story(1), story(2), story(0)]);
    expect(ordered.map((s) => s.ordinal)).toEqual([0, 1, 2, 3]);
  });

  it('handles a diamond', () => {
    // 0 → {1, 2} → 3
    const ordered = orderStories([story(3, [1, 2]), story(1, [0]), story(2, [0]), story(0)]);
    const position = (n: number) => ordered.findIndex((s) => s.ordinal === n);

    expect(position(0)).toBeLessThan(position(1));
    expect(position(0)).toBeLessThan(position(2));
    expect(position(1)).toBeLessThan(position(3));
    expect(position(2)).toBeLessThan(position(3));
  });

  it('keeps independent stories in ordinal order', () => {
    expect(orderStories([story(0), story(1), story(2)]).map((s) => s.ordinal)).toEqual([0, 1, 2]);
  });

  it('returns every story exactly once', () => {
    const input = [story(0), story(1, [0]), story(2, [0]), story(3, [1, 2])];
    const ordered = orderStories(input);
    expect(ordered).toHaveLength(input.length);
    expect(new Set(ordered.map((s) => s.ordinal)).size).toBe(input.length);
  });
});
