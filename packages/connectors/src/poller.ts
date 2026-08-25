import type { Logger, ProjectRegistry } from '@autosdlc/core';
import { enabledProjects, jqlProjectClause } from '@autosdlc/core';
import type { Ticket, TicketSource } from './ticket-source.ts';

export interface TriggerConfig {
  label: string;
  status: string;
  /** 'and' requires both — two deliberate acts before allocation is spent. */
  mode: 'and' | 'or';
}

/**
 * Resolves the trigger status for a project.
 *
 * Boards differ: one customer's project may have a real `Ready for AI` column
 * while another falls back to `To Do`. Without this the poller would query for
 * a status the board does not have and silently match nothing — which is
 * exactly what happened the first time this ran.
 */
export type StatusResolver = (projectKey: string) => string;

/**
 * Builds the trigger query.
 *
 * `and` is the default because either condition alone is easy to hit by
 * accident: a card dragged into the column while still being drafted, or a
 * label left behind from a previous run.
 */
export function buildTriggerJql(
  registry: ProjectRegistry,
  trigger: TriggerConfig,
  statusFor: StatusResolver = () => trigger.status,
): string {
  const projects = enabledProjects(registry);
  if (projects.length === 0) throw new Error('No enabled projects in the registry.');

  const statuses = new Set(projects.map((p) => statusFor(p.jiraProject)));
  const label = `labels = ${trigger.label}`;

  // When every board agrees, keep the query readable.
  const scope =
    statuses.size === 1
      ? `${jqlProjectClause(registry)} AND status = "${[...statuses][0]}"`
      : `(${projects
          .map((p) => `(project = ${p.jiraProject} AND status = "${statusFor(p.jiraProject)}")`)
          .join(' OR ')})`;

  if (trigger.mode === 'and') {
    return `${scope} AND issuetype = Epic AND ${label}`;
  }

  // In OR mode the status is one of two alternatives, so it cannot be folded
  // into the scope; fall back to project scope plus a disjunction.
  const statusClause = projects
    .map((p) => `status = "${statusFor(p.jiraProject)}"`)
    .filter((clause, i, all) => all.indexOf(clause) === i)
    .join(' OR ');
  return `${jqlProjectClause(registry)} AND issuetype = Epic AND (${label} OR ${statusClause})`;
}

export interface PollerOptions {
  source: TicketSource;
  registry: ProjectRegistry;
  trigger: TriggerConfig;
  /** Per-project trigger status, resolved against what each board actually has. */
  statusFor?: StatusResolver;
  intervalMs: number;
  log: Logger;
  /** True when this epic already has a run, so the poller skips it. */
  isClaimed(key: string): boolean;
  /** Called for each newly triggered epic. Errors are logged, never fatal. */
  onTriggered(ticket: Ticket): Promise<void>;
}

/**
 * Watches Jira for epics to pick up.
 *
 * Polling rather than webhooks: no public tunnel, works offline, replayable,
 * and trivially testable. Claiming is done by the caller transitioning the epic
 * out of the trigger status, so the poller needs no lock of its own — the
 * epic simply stops matching the query.
 */
export class Poller {
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #stopped = false;

  constructor(private readonly options: PollerOptions) {}

  get jql(): string {
    return buildTriggerJql(this.options.registry, this.options.trigger, this.options.statusFor);
  }

  start(): void {
    this.#stopped = false;
    this.options.log.info('polling for triggered epics', {
      everyMs: this.options.intervalMs,
      jql: this.jql,
    });
    void this.pollOnce();
    this.#timer = setInterval(() => void this.pollOnce(), this.options.intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Returns the epics it handed off this tick. Safe to call directly in tests. */
  async pollOnce(): Promise<Ticket[]> {
    if (this.#running || this.#stopped) return [];
    this.#running = true;

    try {
      const found = await this.options.source.findTriggered(this.jql);
      const fresh = found.filter((ticket) => !this.options.isClaimed(ticket.key));

      if (found.length > fresh.length) {
        this.options.log.debug('skipping already-claimed epics', {
          skipped: found.length - fresh.length,
        });
      }

      for (const ticket of fresh) {
        this.options.log.info('epic triggered', { key: ticket.key, summary: ticket.summary });
        try {
          await this.options.onTriggered(ticket);
        } catch (err) {
          // One bad epic must not stop the daemon polling for the others.
          this.options.log.error('failed to start epic', {
            key: ticket.key,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return fresh;
    } catch (err) {
      this.options.log.error('poll failed', { err: err instanceof Error ? err.message : String(err) });
      return [];
    } finally {
      this.#running = false;
    }
  }
}
