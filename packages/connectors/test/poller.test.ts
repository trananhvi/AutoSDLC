import { describe, it, expect, beforeEach } from 'vitest';
import { ProjectRegistrySchema, createLogger } from '@autosdlc/core';
import { Poller, buildTriggerJql, type TriggerConfig } from '../src/poller.ts';
import { FakeTicketSource } from '../src/ticket-source.ts';

const registry = ProjectRegistrySchema.parse({
  projects: [
    { jiraProject: 'ASD', path: './demo-app', owner: 'me', repo: 'expense-api' },
    { jiraProject: 'BOOK', path: '../bookstore', owner: 'me', repo: 'bookstore' },
    { jiraProject: 'OLD', path: '../old', owner: 'me', repo: 'old', enabled: false },
  ],
});

const trigger: TriggerConfig = { label: 'autosdlc', status: 'Ready for AI', mode: 'and' };
const log = createLogger('error', 'test');

describe('buildTriggerJql', () => {
  it('requires label AND status by default', () => {
    expect(buildTriggerJql(registry, trigger)).toBe(
      'project IN (ASD, BOOK) AND status = "Ready for AI" AND issuetype = Epic AND labels = autosdlc',
    );
  });

  it('supports the looser OR mode', () => {
    expect(buildTriggerJql(registry, { ...trigger, mode: 'or' })).toContain(
      '(labels = autosdlc OR status = "Ready for AI")',
    );
  });

  it('covers every enabled project in one query, and excludes disabled ones', () => {
    const jql = buildTriggerJql(registry, trigger);
    expect(jql).toContain('project IN (ASD, BOOK)');
    expect(jql).not.toContain('OLD');
  });

  it('quotes a multi-word status', () => {
    expect(buildTriggerJql(registry, trigger)).toContain('status = "Ready for AI"');
  });

  /**
   * Regression: the daemon once queried for "Ready for AI" while the board only
   * had "To Do". It looked healthy and matched nothing.
   */
  it('uses the status each board actually has', () => {
    const jql = buildTriggerJql(registry, trigger, () => 'To Do');
    expect(jql).toContain('status = "To Do"');
    expect(jql).not.toContain('Ready for AI');
  });

  it('splits the query per project when boards disagree', () => {
    const jql = buildTriggerJql(registry, trigger, (key) =>
      key === 'ASD' ? 'To Do' : 'Ready for AI',
    );
    expect(jql).toContain('(project = ASD AND status = "To Do")');
    expect(jql).toContain('(project = BOOK AND status = "Ready for AI")');
    expect(jql).toContain(' OR ');
  });

  it('collapses to the readable form when every board agrees', () => {
    expect(buildTriggerJql(registry, trigger, () => 'Ready for AI')).toContain(
      'project IN (ASD, BOOK) AND status = "Ready for AI"',
    );
  });
});

describe('Poller', () => {
  let source: FakeTicketSource;
  let claimed: Set<string>;
  let started: string[];

  const makePoller = (overrides: Partial<ConstructorParameters<typeof Poller>[0]> = {}) =>
    new Poller({
      source,
      registry,
      trigger,
      intervalMs: 60_000,
      log,
      isClaimed: (key) => claimed.has(key),
      onTriggered: async (ticket) => {
        started.push(ticket.key);
      },
      ...overrides,
    });

  beforeEach(() => {
    source = new FakeTicketSource();
    claimed = new Set();
    started = [];
  });

  it('picks up an epic that is both labelled and in the trigger status', async () => {
    source.add({ key: 'ASD-1', labels: ['autosdlc'], status: 'Ready for AI' });
    expect((await makePoller().pollOnce()).map((t) => t.key)).toEqual(['ASD-1']);
    expect(started).toEqual(['ASD-1']);
  });

  it('ignores an epic with the label but the wrong status', async () => {
    source.add({ key: 'ASD-2', labels: ['autosdlc'], status: 'To Do' });
    expect(await makePoller().pollOnce()).toEqual([]);
  });

  it('ignores an epic in the status but without the label', async () => {
    source.add({ key: 'ASD-3', labels: [], status: 'Ready for AI' });
    expect(await makePoller().pollOnce()).toEqual([]);
  });

  it('ignores a Story even when it is labelled and staged', async () => {
    source.add({ key: 'ASD-4', labels: ['autosdlc'], status: 'Ready for AI', issueType: 'Story' });
    expect(await makePoller().pollOnce()).toEqual([]);
  });

  it('ignores projects that are not registered', async () => {
    source.add({ key: 'KAN-9', labels: ['autosdlc'], status: 'Ready for AI' });
    expect(await makePoller().pollOnce()).toEqual([]);
  });

  it('picks up a second customer in the same tick', async () => {
    source.add({ key: 'ASD-1', labels: ['autosdlc'], status: 'Ready for AI' });
    source.add({ key: 'BOOK-1', labels: ['autosdlc'], status: 'Ready for AI' });
    expect((await makePoller().pollOnce()).map((t) => t.key).sort()).toEqual(['ASD-1', 'BOOK-1']);
  });

  it('does not re-trigger an epic that already has a run', async () => {
    source.add({ key: 'ASD-1', labels: ['autosdlc'], status: 'Ready for AI' });
    claimed.add('ASD-1');
    expect(await makePoller().pollOnce()).toEqual([]);
  });

  it('stops matching once the epic is transitioned out of the trigger status', async () => {
    source.add({ key: 'ASD-1', labels: ['autosdlc'], status: 'Ready for AI' });
    const poller = makePoller();

    expect(await poller.pollOnce()).toHaveLength(1);
    // Claiming by transition is the whole locking mechanism.
    await source.moveTo('ASD-1', 'Decomposing');
    expect(await poller.pollOnce()).toEqual([]);
  });

  it('keeps polling the others when one epic fails to start', async () => {
    source.add({ key: 'ASD-1', labels: ['autosdlc'], status: 'Ready for AI' });
    source.add({ key: 'BOOK-1', labels: ['autosdlc'], status: 'Ready for AI' });

    const poller = makePoller({
      onTriggered: async (ticket) => {
        if (ticket.key === 'ASD-1') throw new Error('boom');
        started.push(ticket.key);
      },
    });

    await expect(poller.pollOnce()).resolves.toHaveLength(2);
    expect(started).toEqual(['BOOK-1']);
  });

  it('survives a ticket-source outage without throwing', async () => {
    const poller = makePoller({
      source: {
        ...source,
        findTriggered: async () => {
          throw new Error('jira down');
        },
      } as unknown as FakeTicketSource,
    });
    await expect(poller.pollOnce()).resolves.toEqual([]);
  });

  it('will not run two ticks concurrently', async () => {
    source.add({ key: 'ASD-1', labels: ['autosdlc'], status: 'Ready for AI' });
    let inFlight = 0;
    let maxConcurrent = 0;

    const poller = makePoller({
      onTriggered: async () => {
        maxConcurrent = Math.max(maxConcurrent, ++inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
      },
    });

    await Promise.all([poller.pollOnce(), poller.pollOnce(), poller.pollOnce()]);
    expect(maxConcurrent).toBe(1);
  });

  it('does nothing after stop()', async () => {
    source.add({ key: 'ASD-1', labels: ['autosdlc'], status: 'Ready for AI' });
    const poller = makePoller();
    poller.stop();
    expect(await poller.pollOnce()).toEqual([]);
  });
});

describe('FakeTicketSource', () => {
  it('refuses JQL it cannot evaluate rather than matching everything', async () => {
    const source = new FakeTicketSource();
    source.add({ key: 'ASD-1' });
    await expect(source.findTriggered('assignee = currentUser()')).rejects.toThrow(
      /cannot evaluate JQL clause/,
    );
  });

  it('records transitions so tests can assert the workflow path', async () => {
    const source = new FakeTicketSource();
    source.add({ key: 'ASD-1', status: 'Ready for AI' });

    expect(await source.moveTo('ASD-1', 'Decomposing')).toBe(true);
    expect(await source.moveTo('ASD-1', 'Decomposing')).toBe(false); // idempotent
    expect(source.transitionLog).toEqual([
      { key: 'ASD-1', from: 'Ready for AI', to: 'Decomposing' },
    ]);
  });

  it('creates children linked to the parent epic', async () => {
    const source = new FakeTicketSource();
    source.add({ key: 'ASD-1' });
    const { fromText } = await import('../src/jira/adf.ts');

    const keys = await source.createChildren('ASD-1', 'ASD', [
      { summary: 'Story one', description: fromText('does a thing') },
    ]);

    expect(keys).toHaveLength(1);
    expect((await source.children('ASD-1')).map((t) => t.summary)).toEqual(['Story one']);
  });
});
