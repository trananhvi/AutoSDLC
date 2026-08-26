import type { Run } from '../types.ts';
import { since, tone } from '../format.ts';

export function RunList({
  runs,
  allRuns,
  selected,
  onSelect,
}: {
  runs: Run[];
  allRuns: Run[];
  selected: string | null;
  onSelect(runId: string): void;
}) {
  return (
    <nav className="run-list">
      <h2>Runs</h2>
      {runs.length === 0 && <p className="hint">Nothing yet.</p>}
      {runs.map((run) => (
        <div key={run.id}>
          <RunRow run={run} selected={selected === run.id} onSelect={onSelect} />
          {allRuns
            .filter((child) => child.parentRunId === run.id)
            .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
            .map((child) => (
              <RunRow
                key={child.id}
                run={child}
                selected={selected === child.id}
                onSelect={onSelect}
                nested
              />
            ))}
        </div>
      ))}
    </nav>
  );
}

function RunRow({
  run,
  selected,
  onSelect,
  nested = false,
}: {
  run: Run;
  selected: boolean;
  onSelect(runId: string): void;
  nested?: boolean;
}) {
  return (
    <button
      className={`run-row ${selected ? 'selected' : ''} ${nested ? 'nested' : ''}`}
      onClick={() => onSelect(run.id)}
    >
      <span className={`dot ${run.live ? 'live' : tone(run.status)}`} />
      <span className="key">{run.issueKey}</span>
      <span className="title">{run.title}</span>
      <span className={`state ${tone(run.status)}`}>
        {run.live ? run.state : run.status === 'done' ? run.state : run.status}
      </span>
      <span className="elapsed">{since(run.startedAt, run.endedAt)}</span>
    </button>
  );
}
