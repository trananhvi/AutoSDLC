#!/usr/bin/env node
/**
 * The hook bridge.
 *
 * Claude Code spawns this once per tool call, so it is plain JS with no
 * dependencies and no TypeScript loader: startup time is paid on every single
 * tool use.
 *
 * It reads the hook payload from stdin, forwards it to the runner's ephemeral
 * policy server, and echoes the response back to Claude Code. All policy lives
 * in the orchestrator; this file is a pipe.
 *
 * Usage: node hook.js --endpoint http://127.0.0.1:PORT/hook --run <id> --step <id>
 */

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (typeof key === 'string' && key.startsWith('--')) args[key.slice(2)] = argv[i + 1];
  }
  return args;
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

/**
 * Fails CLOSED: if the policy server is unreachable, the tool call is blocked.
 *
 * The server is in-process with the runner and on loopback, so a failure means
 * something is genuinely broken. Failing open would silently disable every
 * safety rule at exactly the moment we can no longer observe what is happening.
 */
function blockWith(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const raw = await readStdin();

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    // Nothing to evaluate and nothing to report; let the normal flow proceed.
    process.exit(0);
  }

  const isPreToolUse = payload.hook_event_name === 'PreToolUse';

  if (!args.endpoint) {
    if (isPreToolUse) blockWith('AutoSDLC policy server address was not provided to the hook.');
    process.exit(0);
  }

  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(args.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload, runId: args.run ?? '', stepId: args.step ?? '' }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        response = await res.json();
        break;
      }
    } catch {
      // Retry once; a single transient loopback failure should not fail a step.
    }
  }

  if (response === undefined) {
    if (isPreToolUse) blockWith('AutoSDLC policy server is unreachable; blocking as a precaution.');
    process.exit(0);
  }

  process.stdout.write(JSON.stringify(response));
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`hook bridge failed: ${String(err)}\n`);
  process.exit(0);
});
