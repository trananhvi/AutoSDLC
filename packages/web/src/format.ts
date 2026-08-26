/** Presentation helpers, kept out of components so they can be reasoned about. */

export function duration(ms: number | null | undefined): string {
  if (ms == null) return '—';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
}

export function since(startedAt: number, endedAt: number | null): string {
  return duration((endedAt ?? Date.now()) - startedAt);
}

export function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

/** Status → CSS class. One place, so the colour vocabulary stays consistent. */
export function tone(status: string): string {
  switch (status) {
    case 'done':
    case 'ok':
    case 'approve':
    case 'pass':
      return 'good';
    case 'running':
      return 'live';
    case 'blocked':
    case 'failed':
    case 'fail':
    case 'request_changes':
    case 'invalid_output':
    case 'auth_failed':
      return 'bad';
    case 'aborted':
    case 'timeout':
    case 'rate_limited':
      return 'warn';
    default:
      return 'neutral';
  }
}

/** Events that carry the narrative, as opposed to per-tool noise. */
export const NARRATIVE_EVENTS = new Set([
  'run.started',
  'run.finished',
  'run.failed',
  'epic.decomposed',
  'story.created',
  'story.dispatched',
  'story.skipped',
  'agent.started',
  'agent.verdict',
  'agent.finished',
  'tool.denied',
  'output.invalid',
  'api.retry',
  'rate_limit.wait',
  'jira.transition',
  'pr.opened',
  'pr.merged',
]);

export function summarize(type: string, payload: Record<string, unknown>): string {
  const p = payload as Record<string, string | number | boolean | undefined>;
  switch (type) {
    case 'run.started':
      return `${p.issueKey ?? ''} ${p.summary ?? ''}`.trim();
    case 'run.finished':
      return p.stories !== undefined
        ? `epic complete — ${p.completed}/${p.stories} stories`
        : `${p.prUrl ?? ''} · tests ${p.testsGreen ? 'green' : 'FAILING'} · review ${p.review} · qa ${p.qa}`;
    case 'run.failed':
      return String(p.reason ?? 'blocked');
    case 'epic.decomposed':
      return `${p.stories} stories · ${p.openQuestions ?? 0} open questions · ${p.outOfScope ?? 0} out of scope`;
    case 'story.created':
      return `${p.key} — ${p.title}`;
    case 'story.dispatched':
      return p.key ? `${p.key} — story ${p.index} of ${p.of}` : `${p.phase ?? ''} ${p.attempt ?? ''}`;
    case 'story.skipped':
      return `${p.key} — ${p.reason}`;
    case 'agent.started':
      return `${p.agent} on ${p.model}${p.resumed ? ' (resumed)' : ''}`;
    case 'agent.verdict':
      return [
        p.agent,
        p.verdict ?? (p.amended === true ? 'criteria amended' : p.amended === false ? 'criteria confirmed' : ''),
        p.blocking !== undefined ? `${p.blocking} blocking of ${p.findings}` : '',
        p.passed !== undefined ? `${p.passed} passed, ${p.failed} failed` : '',
        p.openQuestions ? `${p.openQuestions} open questions` : '',
      ].filter(Boolean).join(' · ');
    case 'agent.finished':
      return `${p.status} · ${p.numTurns ?? 0} turns · ${p.denials ?? 0} denials`;
    case 'tool.denied':
      return `${p.toolName} blocked [${p.rule}]`;
    case 'output.invalid':
      return `${p.agent} produced invalid output; repair requested`;
    case 'api.retry':
      return `${p.error} — attempt ${p.attempt}/${p.maxRetries}`;
    case 'rate_limit.wait':
      return `rate limited, waiting ${p.retryDelayMs}ms`;
    case 'jira.transition':
      return `${p.key ?? ''} → ${p.to}`;
    case 'pr.opened':
      return `#${p.number} opened`;
    case 'pr.merged':
      return `#${p.number} merged`;
    case 'agent.text':
    case 'subagent.text':
      return String(p.text ?? '');
    case 'tool.pre':
      return `${p.toolName}`;
    case 'tool.post':
      return `${p.toolName} →`;
    default:
      return '';
  }
}
