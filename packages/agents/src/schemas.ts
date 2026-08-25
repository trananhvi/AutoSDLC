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

// ── artifact registry ────────────────────────────────────────────────────────

export const ARTIFACTS = {
  story: { file: 'story.json', schema: StorySchema },
  review: { file: 'review.json', schema: ReviewSchema },
  testReport: { file: 'test-report.json', schema: TestReportSchema },
} as const;
