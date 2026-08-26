import { useState } from 'react';
import { abortRun, useEventStream, useRunDetail } from '../api.ts';
import { duration, since, tone } from '../format.ts';
import { Feed } from './Feed.tsx';
import type { Step } from '../types.ts';

export function RunDetailView({ runId }: { runId: string }) {
  const { data } = useRunDetail(runId);
  const { events, connected } = useEventStream(runId);
  const [aborting, setAborting] = useState(false);
  const [abortNote, setAbortNote] = useState<string | null>(null);

  if (!data) return <div className="empty">Loading…</div>;
  const { run, steps, children, artifacts } = data;

  const onAbort = async () => {
    setAborting(true);
    const result = await abortRun(run.id);
    setAbortNote(
      result.aborted
        ? 'Abort signalled. The current agent stops; the run finishes as aborted.'
        : `Could not abort: ${result.error ?? 'unknown'}.`,
    );
    setAborting(false);
  };

  const pr = artifacts.find((a) => a.kind === 'pr')?.ref
    ?? children.flatMap((c) => c.artifacts).find((a) => a.kind === 'pr')?.ref;

  return (
    <div className="detail">
      <div className="detail-head">
        <div>
          <h2>
            <span className="key">{run.issueKey}</span> {run.title}
          </h2>
          <div className="meta">
            <span className={`badge ${run.live ? 'live' : tone(run.status)}`}>
              {run.live ? `running · ${run.state}` : run.status}
            </span>
            <span>{run.kind}</span>
            <span>{since(run.startedAt, run.endedAt)}</span>
            <span title="Token estimate at API rates. Not billed — runs on your Claude plan.">
              ${run.estCostUsd.toFixed(4)} api-equiv
            </span>
            {run.attempt > 0 && <span className="warn">{run.attempt} rework</span>}
            {pr && (
              <a href={pr} target="_blank" rel="noreferrer">
                pull request ↗
              </a>
            )}
          </div>
        </div>

        {run.live && (
          <button className="abort" onClick={onAbort} disabled={aborting}>
            {aborting ? 'Aborting…' : 'Abort run'}
          </button>
        )}
      </div>

      {abortNote && <div className="banner warn">{abortNote}</div>}
      {run.error && <div className="banner bad">{run.error}</div>}

      {children.length > 0 && <Stories children={children} />}
      {steps.length > 0 && <Steps steps={steps} />}

      <Feed events={events} connected={connected} live={Boolean(run.live)} />
    </div>
  );
}

function Stories({ children }: { children: Array<{ id: string; issueKey: string; title: string; status: string; state: string; steps: Step[] }> }) {
  return (
    <section>
      <h3>Stories</h3>
      <table className="grid">
        <tbody>
          {children.map((child) => (
            <tr key={child.id}>
              <td className="key">{child.issueKey}</td>
              <td>{child.title}</td>
              <td>
                <span className={`badge ${tone(child.status)}`}>
                  {child.status === 'running' ? child.state : child.status}
                </span>
              </td>
              <td className="num">{child.steps.length} steps</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Steps({ steps }: { steps: Step[] }) {
  return (
    <section>
      <h3>Agent steps</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Model</th>
            <th>Status</th>
            <th>Verdict</th>
            <th className="num">Tokens</th>
            <th className="num">Time</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((step) => (
            <tr key={step.id}>
              <td className="agent">{step.agent}</td>
              <td>{step.model ?? '—'}</td>
              <td>
                <span className={`badge ${tone(step.status)}`}>{step.status}</span>
              </td>
              <td className="muted">{step.verdict ?? '—'}</td>
              <td className="num">{(step.inputTokens + step.outputTokens).toLocaleString()}</td>
              <td className="num">{duration(step.durationMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
