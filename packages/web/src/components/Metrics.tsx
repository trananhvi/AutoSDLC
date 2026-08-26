import { usePoll } from '../api.ts';
import { duration } from '../format.ts';

interface AgentMetrics {
  agent: string;
  steps: number;
  ok: number;
  avgDurationMs: number;
  avgTokens: number;
  totalApiEquivUsd: number;
  shareOfSpend: number;
}

interface MetricsData {
  epics: { total: number; done: number; successRate: number | null; avgStoriesPerEpic: number | null; avgApiEquivUsd: number | null; avgDurationMs: number | null };
  stories: { total: number; done: number; successRate: number | null; avgApiEquivUsd: number | null; avgDurationMs: number | null; reworked: number; reworkRate: number | null };
  agents: AgentMetrics[];
  quality: { refinements: number; amendedRefinements: number; amendmentRate: number | null; reviewsApproved: number; reviewsRequestingChanges: number; blockingFindings: number; qaPassed: number; qaFailed: number; unverifiedFindings: number };
  governance: { denialsByRule: Record<string, number>; totalDenials: number; rateLimitWaits: number; invalidOutputRepairs: number; humanInterventions: number };
  spend: { totalApiEquivUsd: number; stepsLast24h: number; note: string };
}

const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const usd = (v: number | null) => (v === null ? '—' : `$${v.toFixed(2)}`);

export function Metrics() {
  const { data } = usePoll<MetricsData>('/api/metrics', 8000);
  if (!data) return <div className="empty">Loading metrics…</div>;

  const { epics, stories, agents, quality, governance, spend } = data;

  return (
    <div className="metrics">
      <div className="cards">
        <Card
          label="Epics"
          value={`${epics.done}/${epics.total}`}
          sub={`${pct(epics.successRate)} success · avg ${epics.avgStoriesPerEpic?.toFixed(1) ?? '—'} stories`}
        />
        <Card
          label="Stories"
          value={`${stories.done}/${stories.total}`}
          sub={`${pct(stories.successRate)} success · ${usd(stories.avgApiEquivUsd)} · ${duration(stories.avgDurationMs)} each`}
        />
        <Card
          label="Rework rate"
          value={pct(stories.reworkRate)}
          sub={`${stories.reworked} of ${stories.total} stories went round the review loop`}
        />
        <Card
          label="Human interventions"
          value={String(governance.humanInterventions)}
          sub="runs that ended needing a person"
          tone={governance.humanInterventions > 0 ? 'warn' : 'good'}
        />
      </div>

      <section>
        <h3>Cost by agent</h3>
        <table className="grid">
          <thead>
            <tr>
              <th>Agent</th>
              <th className="num">Steps</th>
              <th className="num">Avg time</th>
              <th className="num">Avg tokens</th>
              <th className="num">Spend</th>
              <th>Share</th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.agent}>
                <td className="agent">{a.agent}</td>
                <td className="num">{a.steps}</td>
                <td className="num">{duration(a.avgDurationMs)}</td>
                <td className="num">{Math.round(a.avgTokens).toLocaleString()}</td>
                <td className="num">{usd(a.totalApiEquivUsd)}</td>
                <td>
                  <div className="bar" title={pct(a.shareOfSpend)}>
                    <span style={{ width: `${Math.round(a.shareOfSpend * 100)}%` }} />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <div className="two-up">
        <section>
          <h3>Quality</h3>
          <dl className="pairs">
            <Pair
              k="BA amended criteria"
              v={`${quality.amendedRefinements}/${quality.refinements} (${pct(quality.amendmentRate)})`}
              note="How often the backlog had drifted from the code by the time the story ran."
            />
            <Pair k="Reviews approved" v={String(quality.reviewsApproved)} />
            <Pair k="Changes requested" v={String(quality.reviewsRequestingChanges)} />
            <Pair k="Blocking findings" v={String(quality.blockingFindings)} />
            <Pair k="QA pass / fail" v={`${quality.qaPassed} / ${quality.qaFailed}`} />
            <Pair
              k="Unverified findings"
              v={String(quality.unverifiedFindings)}
              note="QA findings below high confidence — leads, not facts."
            />
          </dl>
        </section>

        <section>
          <h3>Governance</h3>
          <dl className="pairs">
            <Pair k="Policy denials" v={String(governance.totalDenials)} />
            {Object.entries(governance.denialsByRule).map(([rule, count]) => (
              <Pair key={rule} k={`  ${rule}`} v={String(count)} indent />
            ))}
            <Pair k="Invalid-output repairs" v={String(governance.invalidOutputRepairs)} />
            <Pair k="Rate-limit waits" v={String(governance.rateLimitWaits)} />
            <Pair k="Steps in last 24h" v={String(spend.stepsLast24h)} />
          </dl>
        </section>
      </div>

      <p className="hint">
        {usd(spend.totalApiEquivUsd)} api-equivalent in total. {spend.note}
      </p>
    </div>
  );
}

function Card({ label, value, sub, tone = 'neutral' }: { label: string; value: string; sub: string; tone?: string }) {
  return (
    <div className={`card ${tone}`}>
      <span className="card-label">{label}</span>
      <span className="card-value">{value}</span>
      <span className="card-sub">{sub}</span>
    </div>
  );
}

function Pair({ k, v, note, indent }: { k: string; v: string; note?: string; indent?: boolean }) {
  return (
    <>
      <dt className={indent ? 'indent' : ''} title={note}>
        {k}
      </dt>
      <dd>{v}</dd>
    </>
  );
}
