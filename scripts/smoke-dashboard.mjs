/**
 * Smoke test for the dashboard's HTTP surface.
 *
 * Checks the things a unit test cannot: that the built bundle is actually
 * served, that the SPA fallback does not become a path-traversal hole, and that
 * the SSE stream opens with replayed history.
 *
 * Usage: node scripts/smoke-dashboard.mjs [baseUrl]
 */
const BASE = process.argv[2] ?? 'http://localhost:4319';
let failures = 0;

function check(label, ok, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(28)} ${detail}`);
  if (!ok) failures++;
}

const page = await fetch(`${BASE}/`);
const html = await page.text();
check('dashboard served', page.status === 200 && html.includes('<div id="root">'),
  `${page.status}, ${html.length} bytes`);
check('bundle referenced', /assets\/index-[^"]+\.js/.test(html),
  (html.match(/assets\/index-[^"]+\.js/) ?? ['none'])[0]);

const spa = await fetch(`${BASE}/runs/deep/route`);
check('SPA fallback', spa.status === 200 && (await spa.text()).includes('<div id="root">'));

// The fallback serves index.html for anything unknown; the risk is that a
// traversal reaches a real file outside dist. .env is the one that matters.
const traversal = await fetch(`${BASE}/../../../.env`);
const body = await traversal.text();
check('traversal contained', !/JIRA_API_TOKEN=\S/.test(body) && !/GITHUB_TOKEN=gh\S/.test(body));

const health = await (await fetch(`${BASE}/api/health`)).json();
check('no API key present', health.anthropicApiKeyPresent === false);
check('quota reported', typeof health.quota?.limit === 'number', JSON.stringify(health.quota));
check('trigger reported', typeof health.trigger === 'string');

const abort = await fetch(`${BASE}/api/runs/story_notreal/abort`, { method: 'POST' });
const abortBody = await abort.json();
check('abort of unknown run 404s', abort.status === 404 && abortBody.aborted === false,
  abortBody.error ?? '');

const { runs } = await (await fetch(`${BASE}/api/runs`)).json();
check('runs listed', Array.isArray(runs), `${runs.length} runs`);

const epic = runs.find((r) => r.kind === 'epic' && r.children > 0);
if (epic) {
  const detail = await (await fetch(`${BASE}/api/runs/${epic.id}`)).json();
  check('epic detail has children', detail.children.length > 0,
    `${epic.issueKey}: ${detail.children.length} stories, ${detail.steps.length} steps`);
  check('children carry steps', detail.children.every((c) => Array.isArray(c.steps)));

  const stream = await fetch(`${BASE}/api/runs/${epic.id}/stream`);
  const first = await stream.body.getReader().read();
  const frame = Buffer.from(first.value).toString('utf8');
  check('SSE opens', stream.headers.get('content-type')?.includes('text/event-stream'));
  check('SSE replays history', frame.startsWith('id: '), frame.slice(0, 40).replace(/\n/g, ' '));
} else {
  console.log('  SKIP  epic detail                 (no epic with children recorded)');
}

console.log(failures === 0 ? '\n  all checks passed\n' : `\n  ${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
