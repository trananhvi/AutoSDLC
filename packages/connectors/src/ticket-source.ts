import type { AdfDoc } from './jira/adf.ts';
import { fromText, toPlainText } from './jira/adf.ts';
import { JiraClient, type NewIssue } from './jira/client.ts';
import { moveTo } from './jira/transitions.ts';

/**
 * What the orchestrator needs from a ticket system.
 *
 * Narrow on purpose: every integration test runs against `FakeTicketSource`,
 * so the state machines can be exercised exhaustively without a Jira site, a
 * network, or a rate limit.
 */
export interface Ticket {
  key: string;
  summary: string;
  description: string;
  status: string;
  issueType: string;
  labels: string[];
  parentKey: string | null;
  updated: string;
}

export interface NewChildStory {
  summary: string;
  description: AdfDoc;
  labels?: string[];
}

export interface TicketSource {
  /** Epics matching the trigger condition. */
  findTriggered(jql: string): Promise<Ticket[]>;
  get(key: string): Promise<Ticket>;
  children(parentKey: string): Promise<Ticket[]>;
  comment(key: string, body: AdfDoc): Promise<void>;
  setDescription(key: string, body: AdfDoc): Promise<void>;
  /** Returns false when the issue was already in the target status. */
  moveTo(key: string, status: string): Promise<boolean>;
  createChildren(parentKey: string, projectKey: string, stories: NewChildStory[]): Promise<string[]>;
  addLabel(key: string, label: string): Promise<void>;
  removeLabel(key: string, label: string): Promise<void>;
  /** Used only by reset-demo, and only on issues this system created. */
  deleteIssue(key: string): Promise<void>;
}

export class JiraTicketSource implements TicketSource {
  constructor(private readonly client: JiraClient) {}

  async findTriggered(jql: string): Promise<Ticket[]> {
    const { issues } = await this.client.search(jql, { maxResults: 50 });
    return issues.map(toTicket);
  }

  async get(key: string): Promise<Ticket> {
    return toTicket(await this.client.getIssue(key));
  }

  async children(parentKey: string): Promise<Ticket[]> {
    const { issues } = await this.client.children(parentKey);
    return issues.map(toTicket);
  }

  async comment(key: string, body: AdfDoc): Promise<void> {
    await this.client.addComment(key, body);
  }

  async setDescription(key: string, body: AdfDoc): Promise<void> {
    await this.client.setDescription(key, body);
  }

  moveTo(key: string, status: string): Promise<boolean> {
    return moveTo(this.client, key, status);
  }

  async createChildren(
    parentKey: string,
    projectKey: string,
    stories: NewChildStory[],
  ): Promise<string[]> {
    const payload: NewIssue[] = stories.map((story) => ({
      projectKey,
      issueType: 'Story',
      summary: story.summary,
      description: story.description,
      labels: story.labels,
      parentKey,
    }));
    const result = await this.client.createIssues(payload);
    if (result.errors?.length) {
      throw new Error(`Bulk create reported errors: ${JSON.stringify(result.errors).slice(0, 400)}`);
    }
    return result.issues.map((i) => i.key);
  }

  async addLabel(key: string, label: string): Promise<void> {
    await this.client.setLabels(key, [label], []);
  }

  async removeLabel(key: string, label: string): Promise<void> {
    await this.client.setLabels(key, [], [label]);
  }

  async deleteIssue(key: string): Promise<void> {
    await this.client.deleteIssue(key);
  }
}

function toTicket(issue: {
  key: string;
  fields: {
    summary: string;
    description?: unknown;
    status: { name: string };
    issuetype: { name: string };
    labels: string[];
    parent?: { key: string };
    updated: string;
  };
}): Ticket {
  return {
    key: issue.key,
    summary: issue.fields.summary,
    description: toPlainText(issue.fields.description as never),
    status: issue.fields.status.name,
    issueType: issue.fields.issuetype.name,
    labels: issue.fields.labels ?? [],
    parentKey: issue.fields.parent?.key ?? null,
    updated: issue.fields.updated,
  };
}

// ── test double ──────────────────────────────────────────────────────────────

export interface FakeTicket extends Ticket {
  comments: string[];
}

/**
 * An in-memory ticket system.
 *
 * Supports just enough JQL to answer the trigger query — `labels = x`,
 * `status = "y"`, `issuetype = Epic`, `project IN (...)` joined by AND — which
 * is all the orchestrator ever asks.
 */
export class FakeTicketSource implements TicketSource {
  readonly tickets = new Map<string, FakeTicket>();
  readonly transitionLog: Array<{ key: string; from: string; to: string }> = [];
  #counter = 0;

  add(ticket: Partial<FakeTicket> & { key: string }): FakeTicket {
    const full: FakeTicket = {
      summary: 'untitled',
      description: '',
      status: 'To Do',
      issueType: 'Epic',
      labels: [],
      parentKey: null,
      updated: new Date(0).toISOString(),
      comments: [],
      ...ticket,
    };
    this.tickets.set(full.key, full);
    return full;
  }

  async findTriggered(jql: string): Promise<Ticket[]> {
    const clauses = jql.split(/\s+AND\s+/i).map((c) => c.trim());
    return [...this.tickets.values()].filter((ticket) =>
      clauses.every((clause) => matches(ticket, clause)),
    );
  }

  async get(key: string): Promise<Ticket> {
    const ticket = this.tickets.get(key);
    if (!ticket) throw new Error(`No such ticket: ${key}`);
    return ticket;
  }

  async children(parentKey: string): Promise<Ticket[]> {
    return [...this.tickets.values()].filter((t) => t.parentKey === parentKey);
  }

  async comment(key: string, body: AdfDoc): Promise<void> {
    (await this.#mutable(key)).comments.push(toPlainText(body));
  }

  async setDescription(key: string, body: AdfDoc): Promise<void> {
    (await this.#mutable(key)).description = toPlainText(body);
  }

  async moveTo(key: string, status: string): Promise<boolean> {
    const ticket = await this.#mutable(key);
    if (ticket.status === status) return false;
    this.transitionLog.push({ key, from: ticket.status, to: status });
    ticket.status = status;
    ticket.updated = new Date().toISOString();
    return true;
  }

  async createChildren(
    parentKey: string,
    projectKey: string,
    stories: NewChildStory[],
  ): Promise<string[]> {
    return stories.map((story) => {
      const key = `${projectKey}-${++this.#counter + 900}`;
      this.add({
        key,
        summary: story.summary,
        description: toPlainText(story.description),
        issueType: 'Story',
        parentKey,
        labels: story.labels ?? [],
      });
      return key;
    });
  }

  async addLabel(key: string, label: string): Promise<void> {
    const ticket = await this.#mutable(key);
    if (!ticket.labels.includes(label)) ticket.labels.push(label);
  }

  async removeLabel(key: string, label: string): Promise<void> {
    const ticket = await this.#mutable(key);
    ticket.labels = ticket.labels.filter((l) => l !== label);
  }

  async deleteIssue(key: string): Promise<void> {
    if (!this.tickets.delete(key)) throw new Error(`No such ticket: ${key}`);
  }

  async #mutable(key: string): Promise<FakeTicket> {
    const ticket = this.tickets.get(key);
    if (!ticket) throw new Error(`No such ticket: ${key}`);
    return ticket;
  }
}

function matches(ticket: FakeTicket, clause: string): boolean {
  const unquote = (v: string) => v.trim().replace(/^['"]|['"]$/g, '');

  let m = /^labels\s*=\s*(.+)$/i.exec(clause);
  if (m) return ticket.labels.includes(unquote(m[1]!));

  m = /^status\s*=\s*(.+)$/i.exec(clause);
  if (m) return ticket.status === unquote(m[1]!);

  m = /^issuetype\s*=\s*(.+)$/i.exec(clause);
  if (m) return ticket.issueType.toLowerCase() === unquote(m[1]!).toLowerCase();

  m = /^project\s+IN\s*\((.+)\)$/i.exec(clause);
  if (m) {
    const keys = m[1]!.split(',').map((k) => unquote(k));
    return keys.some((k) => ticket.key.startsWith(`${k}-`));
  }

  m = /^project\s*=\s*(.+)$/i.exec(clause);
  if (m) return ticket.key.startsWith(`${unquote(m[1]!)}-`);

  // An unrecognised clause must not silently widen the match.
  throw new Error(`FakeTicketSource cannot evaluate JQL clause: ${clause}`);
}

export { fromText };
