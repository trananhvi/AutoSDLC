import { z } from 'zod';

/**
 * The structured handoffs between agents.
 *
 * Agents hand off through validated JSON files, never through prose. The
 * orchestrator must never parse an agent's final message to decide what happens
 * next — that is the difference between a demo that works once and a loop that
 * runs unattended.
 */

export const ConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type Confidence = z.infer<typeof ConfidenceSchema>;

// ── BA refine ────────────────────────────────────────────────────────────────

export const StorySchema = z.object({
  acceptanceCriteria: z.array(z.string().min(1)).min(1),
  testScenarios: z.array(z.string().min(1)).default([]),
  /** True only when the substance changed, not the formatting. */
  amended: z.boolean(),
  amendmentReason: z.string().default(''),
  /** Non-empty is surfaced prominently: the BA could not resolve something. */
  openQuestions: z.array(z.string()).default([]),
  /** Deliberate omissions, so a reviewer knows they were a choice. */
  outOfScope: z.array(z.string()).default([]),
});
export type Story = z.infer<typeof StorySchema>;

// ── Reviewer ─────────────────────────────────────────────────────────────────

export const SeveritySchema = z.enum(['blocking', 'major', 'minor', 'nit']);
export type Severity = z.infer<typeof SeveritySchema>;

export const FindingSchema = z.object({
  severity: SeveritySchema,
  file: z.string().min(1),
  line: z.number().int().positive().nullable().default(null),
  issue: z.string().min(1),
  suggestion: z.string().default(''),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ReviewSchema = z.object({
  verdict: z.enum(['approve', 'request_changes']),
  summary: z.string().min(1),
  findings: z.array(FindingSchema).default([]),
});
export type Review = z.infer<typeof ReviewSchema>;

export function blockingFindings(review: Review): Finding[] {
  return review.findings.filter((f) => f.severity === 'blocking');
}

// ── QA ───────────────────────────────────────────────────────────────────────

export const TestReportSchema = z.object({
  command: z.string().min(1),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  addedTests: z.array(z.string()).default([]),
  coverageGaps: z
    .array(
      z.object({
        area: z.string().min(1),
        why: z.string().min(1),
        confidence: ConfidenceSchema,
      }),
    )
    .default([]),
  findings: z
    .array(
      z.object({
        description: z.string().min(1),
        /** The actual command and output. A finding without this is a guess. */
        evidence: z.string().min(1),
        confidence: ConfidenceSchema,
      }),
    )
    .default([]),
  verdict: z.enum(['pass', 'fail']),
});
export type TestReport = z.infer<typeof TestReportSchema>;

/**
 * Velox's own material notes that AI test reports carry false positives needing
 * manual verification. Rather than posting everything as fact, anything below
 * `high` confidence is surfaced as unverified.
 */
export function verifiedFindings(report: TestReport) {
  return report.findings.filter((f) => f.confidence === 'high');
}

export function unverifiedFindings(report: TestReport) {
  return report.findings.filter((f) => f.confidence !== 'high');
}

// ── BA decompose ─────────────────────────────────────────────────────────────

export const SizeSchema = z.enum(['S', 'M', 'L']);

export const BacklogStorySchema = z.object({
  /** Stable handle used by `dependsOn`; assigned by the agent, 0-based. */
  ordinal: z.number().int().nonnegative(),
  title: z.string().min(1).max(200),
  description: z.string().min(1),
  acceptanceCriteria: z.array(z.string().min(1)).min(1),
  testScenarios: z.array(z.string()).default([]),
  /** Ordinals of stories that must land first. */
  dependsOn: z.array(z.number().int().nonnegative()).default([]),
  size: SizeSchema,
  filesLikelyTouched: z.array(z.string()).default([]),
});
export type BacklogStory = z.infer<typeof BacklogStorySchema>;

/**
 * Returns the ordinals forming a dependency cycle, or null.
 *
 * A cycle would deadlock sequential dispatch, so it is rejected at validation
 * time and sent back to the agent as a repair, rather than discovered when the
 * dispatcher runs out of runnable stories.
 */
export function findCycle(stories: BacklogStory[]): number[] | null {
  const byOrdinal = new Map(stories.map((s) => [s.ordinal, s]));
  const state = new Map<number, 'visiting' | 'done'>();
  const stack: number[] = [];

  const visit = (ordinal: number): number[] | null => {
    if (state.get(ordinal) === 'done') return null;
    if (state.get(ordinal) === 'visiting') return [...stack.slice(stack.indexOf(ordinal)), ordinal];

    state.set(ordinal, 'visiting');
    stack.push(ordinal);
    for (const next of byOrdinal.get(ordinal)?.dependsOn ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(ordinal, 'done');
    return null;
  };

  for (const story of stories) {
    const cycle = visit(story.ordinal);
    if (cycle) return cycle;
  }
  return null;
}

export const BacklogSchema = z
  .object({
    stories: z.array(BacklogStorySchema).min(1).max(12),
    /** Forces the agent to name what it deliberately left out. */
    outOfScope: z.array(z.string()).default([]),
    assumptions: z.array(z.string()).default([]),
    /** Non-empty is surfaced prominently before any code is written. */
    openQuestions: z.array(z.string()).default([]),
  })
  .superRefine((backlog, ctx) => {
    const ordinals = backlog.stories.map((s) => s.ordinal);
    const seen = new Set<number>();

    for (const ordinal of ordinals) {
      if (seen.has(ordinal)) {
        ctx.addIssue({ code: 'custom', path: ['stories'], message: `duplicate ordinal ${ordinal}` });
      }
      seen.add(ordinal);
    }

    for (const story of backlog.stories) {
      for (const dep of story.dependsOn) {
        if (dep === story.ordinal) {
          ctx.addIssue({
            code: 'custom',
            path: ['stories'],
            message: `story ${story.ordinal} depends on itself`,
          });
        } else if (!seen.has(dep)) {
          ctx.addIssue({
            code: 'custom',
            path: ['stories'],
            message: `story ${story.ordinal} depends on ordinal ${dep}, which does not exist`,
          });
        }
      }
    }

    const cycle = findCycle(backlog.stories);
    if (cycle) {
      ctx.addIssue({
        code: 'custom',
        path: ['stories'],
        message: `dependency cycle: ${cycle.join(' -> ')}`,
      });
    }
  });
export type Backlog = z.infer<typeof BacklogSchema>;

/**
 * Dispatch order: dependencies first, ties broken by the agent's own ordinal so
 * the sequence is deterministic and matches the order it wrote the backlog in.
 */
export function orderStories(stories: BacklogStory[]): BacklogStory[] {
  const remaining = new Map(stories.map((s) => [s.ordinal, s]));
  const done = new Set<number>();
  const ordered: BacklogStory[] = [];

  while (remaining.size > 0) {
    const ready = [...remaining.values()]
      .filter((s) => s.dependsOn.every((d) => done.has(d) || !remaining.has(d)))
      .sort((a, b) => a.ordinal - b.ordinal);

    // Guarded by schema validation; this would only fire on a cycle.
    if (ready.length === 0) break;

    for (const story of ready) {
      ordered.push(story);
      done.add(story.ordinal);
      remaining.delete(story.ordinal);
    }
  }
  return ordered;
}

// ── artifact registry ────────────────────────────────────────────────────────

export const ARTIFACTS = {
  backlog: { file: 'backlog.json', schema: BacklogSchema },
  story: { file: 'story.json', schema: StorySchema },
  review: { file: 'review.json', schema: ReviewSchema },
  testReport: { file: 'test-report.json', schema: TestReportSchema },
} as const;
