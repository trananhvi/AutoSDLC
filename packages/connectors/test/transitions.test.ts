import { describe, it, expect } from 'vitest';
import { JiraClient } from '../src/jira/client.ts';
import { DESIRED_STATUSES, TransitionError, moveTo, planStatuses } from '../src/jira/transitions.ts';

/** A fetch stand-in that answers from a script and records what was asked. */
function fakeFetch(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname + new URL(url).search;
    const method = init.method ?? 'GET';
    calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });

    const key = `${method} ${path.split('?')[0]}`;
    const value = routes[key];
    if (value === undefined) {
      return new Response(JSON.stringify({ errorMessages: [`no route for ${key}`] }), { status: 404 });
    }
    return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  return { impl, calls };
}

const creds = { baseUrl: 'https://example.atlassian.net', email: 'a@b.c', apiToken: 't' };

describe('moveTo', () => {
  it('resolves the transition id by target status name and posts it', async () => {
    const { impl, calls } = fakeFetch({
      'GET /rest/api/3/issue/ASD-1': { fields: { status: { name: 'Ready for AI' } } },
      'GET /rest/api/3/issue/ASD-1/transitions': {
        transitions: [
          { id: '11', name: 'To Do', to: { name: 'To Do' } },
          { id: '31', name: 'Start decomposing', to: { name: 'Decomposing' } },
        ],
      },
      'POST /rest/api/3/issue/ASD-1/transitions': {},
    });

    const moved = await moveTo(new JiraClient(creds, { fetch: impl }), 'ASD-1', 'Decomposing');

    expect(moved).toBe(true);
    const post = calls.find((c) => c.method === 'POST')!;
    // The id, not the name: ids differ per project, which is why they are resolved live.
    expect(post.body).toEqual({ transition: { id: '31' } });
  });

  it('matches the destination status, not the transition name', async () => {
    const { impl, calls } = fakeFetch({
      'GET /rest/api/3/issue/ASD-1': { fields: { status: { name: 'To Do' } } },
      'GET /rest/api/3/issue/ASD-1/transitions': {
        transitions: [{ id: '99', name: 'Kick off', to: { name: 'In Progress' } }],
      },
      'POST /rest/api/3/issue/ASD-1/transitions': {},
    });

    await moveTo(new JiraClient(creds, { fetch: impl }), 'ASD-1', 'In Progress');
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ transition: { id: '99' } });
  });

  it('is idempotent when the issue is already there, so resume is safe', async () => {
    const { impl, calls } = fakeFetch({
      'GET /rest/api/3/issue/ASD-1': { fields: { status: { name: 'Decomposing' } } },
    });

    expect(await moveTo(new JiraClient(creds, { fetch: impl }), 'ASD-1', 'Decomposing')).toBe(false);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('ignores case and surrounding whitespace', async () => {
    const { impl } = fakeFetch({
      'GET /rest/api/3/issue/ASD-1': { fields: { status: { name: 'in progress' } } },
    });
    expect(await moveTo(new JiraClient(creds, { fetch: impl }), 'ASD-1', ' In Progress ')).toBe(false);
  });

  it('explains an unreachable status by listing what is reachable', async () => {
    const { impl } = fakeFetch({
      'GET /rest/api/3/issue/ASD-1': { fields: { status: { name: 'To Do' } } },
      'GET /rest/api/3/issue/ASD-1/transitions': {
        transitions: [{ id: '11', name: 'In Progress', to: { name: 'In Progress' } }],
      },
    });

    const error = await moveTo(new JiraClient(creds, { fetch: impl }), 'ASD-1', 'In Test').catch((e) => e);
    expect(error).toBeInstanceOf(TransitionError);
    expect(error.message).toContain('In Progress');
    expect(error.message).toContain('not wired into the project workflow');
  });
});

describe('planStatuses', () => {
  const FULL = [
    'Ready for AI', 'Decomposing', 'Refining', 'In Progress',
    'In Review', 'In Test', 'Blocked', 'Done', 'To Do',
  ];

  it('uses the intended status for every state when the board has them all', () => {
    const plan = planStatuses(FULL);
    expect(plan.map).toEqual(DESIRED_STATUSES);
    expect(plan.degraded).toEqual([]);
    expect(plan.missing).toEqual([]);
  });

  it('degrades to a coarser status rather than failing, and says what it merged', () => {
    const plan = planStatuses(['To Do', 'In Progress', 'In Review', 'Done']);

    expect(plan.map.INTAKE).toBe('To Do');
    expect(plan.map.DECOMPOSE).toBe('In Progress');
    expect(plan.map.TEST).toBe('In Review');
    expect(plan.map.NEEDS_HUMAN).toBe('To Do');

    expect(plan.missing).toContain('Ready for AI');
    expect(plan.missing).toContain('Blocked');
    expect(plan.degraded.find((d) => d.state === 'TEST')).toMatchObject({
      wanted: 'In Test',
      using: 'In Review',
    });
  });

  it('takes the first available fallback in order', () => {
    // 'In Test' absent but 'In Review' present: TEST should prefer In Review.
    const plan = planStatuses(['To Do', 'In Progress', 'In Review', 'Done']);
    expect(plan.map.TEST).toBe('In Review');

    const narrower = planStatuses(['To Do', 'In Progress', 'Done']);
    expect(narrower.map.TEST).toBe('In Progress');
  });

  it('is case-insensitive about what the board offers', () => {
    expect(planStatuses(['to do', 'IN PROGRESS', 'done']).map.BUILD).toBe('In Progress');
  });

  it('reports a state with no usable status at all', () => {
    const plan = planStatuses(['Something Else']);
    expect(plan.missing.length).toBeGreaterThan(0);
  });
});
