import { useState } from 'react';
import { useHealth, useRuns } from './api.ts';
import { RunList } from './components/RunList.tsx';
import { RunDetailView } from './components/RunDetail.tsx';
import { Header } from './components/Header.tsx';
import { Metrics } from './components/Metrics.tsx';

type View = { kind: 'run'; runId: string } | { kind: 'metrics' } | { kind: 'none' };

export function App() {
  const [view, setView] = useState<View>({ kind: 'none' });
  const { data: health } = useHealth();
  const { data: runsData, error } = useRuns();
  const runs = runsData?.runs ?? [];
  const selected = view.kind === 'run' ? view.runId : null;
  const setSelected = (runId: string) => setView({ kind: 'run', runId });

  // Stories are shown nested under their epic, not as top-level rows.
  const topLevel = runs.filter((run) => run.parentRunId === null);

  return (
    <div className="app">
      <Header health={health} />

      {error && (
        <div className="banner bad">
          Cannot reach the orchestrator ({error}). Is <code>npm run dev</code> running?
        </div>
      )}

      <div className="layout">
        <aside>
          <button
            className={`nav-link ${view.kind === 'metrics' ? 'selected' : ''}`}
            onClick={() => setView({ kind: 'metrics' })}
          >
            Metrics
          </button>
          <RunList
            runs={topLevel}
            allRuns={runs}
            selected={selected}
            onSelect={setSelected}
          />
        </aside>
        <main>
          {view.kind === 'metrics' ? (
            <Metrics />
          ) : selected ? (
            <RunDetailView runId={selected} key={selected} />
          ) : (
            <Empty count={runs.length} trigger={health?.trigger ?? null} />
          )}
        </main>
      </div>
    </div>
  );
}

function Empty({ count, trigger }: { count: number; trigger: string | null }) {
  return (
    <div className="empty">
      <h2>{count > 0 ? 'Select a run' : 'No runs yet'}</h2>
      {count === 0 && (
        <>
          <p>To start one, in Jira:</p>
          <ol>
            <li>Create an <strong>Epic</strong> and describe the feature in prose.</li>
            <li>Add the label <code>autosdlc</code>.</li>
            <li>Drag it to the trigger column.</li>
          </ol>
          <p className="hint">
            Both are required, so neither a half-drafted card nor a stale label starts a run
            on its own.
          </p>
          {trigger && <pre className="jql">{trigger}</pre>}
        </>
      )}
    </div>
  );
}
