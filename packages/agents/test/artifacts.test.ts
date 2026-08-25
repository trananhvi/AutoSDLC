import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readArtifact, repairPrompt } from '../src/artifacts.ts';
import {
  ARTIFACTS,
  ReviewSchema,
  StorySchema,
  TestReportSchema,
  blockingFindings,
  unverifiedFindings,
  verifiedFindings,
} from '../src/schemas.ts';

let dir: string;
const ART = '.autosdlc';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'autosdlc-artifacts-'));
  mkdirSync(join(dir, ART), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (file: string, contents: unknown) =>
  writeFileSync(
    join(dir, ART, file),
    typeof contents === 'string' ? contents : JSON.stringify(contents),
  );

describe('readArtifact', () => {
  it('accepts a valid story and applies defaults', () => {
    write('story.json', { acceptanceCriteria: ['returns 200'], amended: false });
    const result = readArtifact(dir, ART, 'story.json', StorySchema);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.acceptanceCriteria).toEqual(['returns 200']);
      expect(result.data.openQuestions).toEqual([]);
      expect(result.data.outOfScope).toEqual([]);
    }
  });

  it('reports a missing file in words an agent can act on', () => {
    const result = readArtifact(dir, ART, 'story.json', StorySchema);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/was never written/);
  });

  it('reports malformed JSON', () => {
    write('story.json', '{ not json');
    const result = readArtifact(dir, ART, 'story.json', StorySchema);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not valid JSON/);
  });

  it('names the exact field that failed validation', () => {
    write('story.json', { acceptanceCriteria: [], amended: false });
    const result = readArtifact(dir, ART, 'story.json', StorySchema);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/does not match the required schema/);
      expect(result.error).toMatch(/acceptanceCriteria/);
    }
  });

  it('rejects an unknown severity rather than coercing it', () => {
    write('review.json', {
      verdict: 'approve',
      summary: 'fine',
      findings: [{ severity: 'catastrophic', file: 'a.ts', issue: 'x' }],
    });
    expect(readArtifact(dir, ART, 'review.json', ReviewSchema).ok).toBe(false);
  });

  it('requires evidence on every QA finding', () => {
    write('test-report.json', {
      command: 'npm test',
      passed: 1,
      failed: 0,
      verdict: 'pass',
      findings: [{ description: 'looks wrong', confidence: 'high' }],
    });
    const result = readArtifact(dir, ART, 'test-report.json', TestReportSchema);

    expect(result.ok).toBe(false);
    // A finding without evidence is a guess, and guesses get posted to tickets.
    if (!result.ok) expect(result.error).toMatch(/evidence/);
  });
});

describe('repairPrompt', () => {
  it('tells the agent to fix only the artifact, not redo the work', () => {
    const prompt = repairPrompt(ART, 'review.json', 'findings.0.severity: invalid');
    expect(prompt).toContain('.autosdlc/review.json');
    expect(prompt).toContain('findings.0.severity');
    expect(prompt).toMatch(/Do not redo the work/);
  });
});

describe('finding helpers', () => {
  it('only blocking findings trigger rework', () => {
    const review = ReviewSchema.parse({
      verdict: 'request_changes',
      summary: 's',
      findings: [
        { severity: 'blocking', file: 'a.ts', issue: 'wrong' },
        { severity: 'major', file: 'b.ts', issue: 'hmm' },
        { severity: 'nit', file: 'c.ts', issue: 'style' },
      ],
    });
    expect(blockingFindings(review)).toHaveLength(1);
  });

  it('separates reproduced findings from unverified ones', () => {
    const report = TestReportSchema.parse({
      command: 'npm test',
      passed: 5,
      failed: 1,
      verdict: 'fail',
      findings: [
        { description: 'crashes on empty', evidence: 'npm test -> 1 failed', confidence: 'high' },
        { description: 'might overflow', evidence: 'read the code', confidence: 'low' },
      ],
    });

    expect(verifiedFindings(report).map((f) => f.description)).toEqual(['crashes on empty']);
    expect(unverifiedFindings(report).map((f) => f.description)).toEqual(['might overflow']);
  });
});

describe('artifact registry', () => {
  it('names one file per handoff', () => {
    expect(Object.values(ARTIFACTS).map((a) => a.file)).toEqual([
      'backlog.json',
      'story.json',
      'review.json',
      'test-report.json',
    ]);
  });
});
