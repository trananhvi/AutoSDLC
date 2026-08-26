import type { Health } from '../types.ts';
import { duration } from '../format.ts';

export function Header({ health }: { health: Health | null }) {
  const quota = health?.quota;
  const paused = (health?.rateLimitPausedMs ?? 0) > 0;

  return (
    <header>
      <div className="brand">
        <span className="mark" />
        <div>
          <h1>AutoSDLC</h1>
          <p>Jira epics in, reviewed and tested pull requests out.</p>
        </div>
      </div>

      <div className="stats">
        {/*
          Shown deliberately and prominently: agents run on a Claude
          subscription. If this ever reads "yes", something is billing an API
          key and the run should be stopped.
        */}
        <Stat
          label="API key"
          value={health?.anthropicApiKeyPresent ? 'PRESENT' : 'none'}
          tone={health?.anthropicApiKeyPresent ? 'bad' : 'good'}
          title="Agents run on your Claude plan. This should always read 'none'."
        />
        {quota && (
          <Stat
            label="Steps today"
            value={`${quota.used} / ${quota.limit}`}
            tone={quota.remaining < 10 ? 'warn' : 'neutral'}
            title="Agent steps in the rolling 24h window."
          />
        )}
        {paused && (
          <Stat
            label="Rate limit"
            value={`paused ${duration(health!.rateLimitPausedMs)}`}
            tone="warn"
            title="Dispatch is held back until the window recovers."
          />
        )}
        <Stat
          label="Running"
          value={String(health?.activeRuns.length ?? 0)}
          tone={(health?.activeRuns.length ?? 0) > 0 ? 'live' : 'neutral'}
        />
      </div>
    </header>
  );
}

function Stat({
  label,
  value,
  tone,
  title,
}: {
  label: string;
  value: string;
  tone: string;
  title?: string;
}) {
  return (
    <div className={`stat ${tone}`} title={title}>
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}
