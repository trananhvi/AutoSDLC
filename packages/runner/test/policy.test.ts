import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { evaluateToolUse, splitCommands, type PolicyContext } from '../src/policy.ts';

const WORKTREE = resolve('/tmp/autosdlc/workspaces/AUTO/run_1');

const ctx: PolicyContext = {
  worktreePath: WORKTREE,
  baseBranch: 'main',
  protectedPaths: ['CONVENTIONS.md', 'autosdlc.target.json'],
  testsGreen: false,
  // Most tests exercise the branch rules, which only apply when push is allowed.
  allowPush: true,
};

const bash = (command: string) => evaluateToolUse({ toolName: 'Bash', toolInput: { command } }, ctx);
const write = (file_path: string, overrides: Partial<PolicyContext> = {}) =>
  evaluateToolUse({ toolName: 'Write', toolInput: { file_path } }, { ...ctx, ...overrides });

describe('splitCommands', () => {
  it('finds every command a shell line actually runs', () => {
    expect(splitCommands('npm test && git push origin main')).toEqual([
      'npm test',
      'git push origin main',
    ]);
    expect(splitCommands('a; b | c || d')).toEqual(['a', 'b', 'c', 'd']);
    expect(splitCommands('  \n npm test \n ')).toEqual(['npm test']);
  });
});

describe('push is disabled for agents by default', () => {
  const noPush = (command: string) =>
    evaluateToolUse({ toolName: 'Bash', toolInput: { command } }, { ...ctx, allowPush: false });

  it('denies every push, not just pushes to protected branches', () => {
    expect(noPush('git push origin auto/ASD-4').rule).toBe('git.push.disabled');
    expect(noPush('git push').rule).toBe('git.push.disabled');
    expect(noPush('git push --set-upstream origin HEAD').rule).toBe('git.push.disabled');
  });

  it('tells the agent what to do instead', () => {
    expect(noPush('git push origin auto/ASD-4').reason).toMatch(/orchestrator pushes/);
  });

  it('still allows committing, which is the agent job', () => {
    expect(noPush('git add -A').allow).toBe(true);
    expect(noPush('git commit -m "feat: add summary endpoint"').allow).toBe(true);
    expect(noPush('git status --short').allow).toBe(true);
  });
});

describe('protected branches', () => {
  it('denies a push to the base branch', () => {
    const decision = bash('git push origin main');
    expect(decision.allow).toBe(false);
    expect(decision.rule).toBe('git.push.protected-branch');
  });

  it('denies master even when the base branch is main', () => {
    expect(bash('git push origin master').allow).toBe(false);
  });

  it('denies a refspec push to main', () => {
    expect(bash('git push origin HEAD:main').allow).toBe(false);
    expect(bash('git push origin +main').allow).toBe(false);
    expect(bash('git push origin HEAD:refs/heads/main').allow).toBe(false);
  });

  it('allows a normal push to a story branch', () => {
    expect(bash('git push -u origin auto/AUTO-2').allow).toBe(true);
    expect(bash('git push origin auto/AUTO-2').allow).toBe(true);
  });

  it('denies force-pushing anywhere, including a story branch', () => {
    expect(bash('git push --force origin auto/AUTO-2').rule).toBe('git.push.force');
    expect(bash('git push -f origin auto/AUTO-2').rule).toBe('git.push.force');
    expect(bash('git push --force-with-lease origin auto/AUTO-2').rule).toBe('git.push.force');
  });

  it('catches a protected push hidden after a chained command', () => {
    expect(bash('npm test && git push origin main').allow).toBe(false);
  });
});

describe('destructive commands', () => {
  it('denies recursive delete outside the worktree', () => {
    expect(bash('rm -rf /').rule).toBe('fs.recursive-delete');
    expect(bash('rm -rf ../../other-repo').rule).toBe('fs.recursive-delete');
    expect(bash('rm -Rf ..').rule).toBe('fs.recursive-delete');
  });

  it('allows recursive delete of a path inside the worktree', () => {
    expect(bash('rm -rf node_modules').allow).toBe(true);
    expect(bash('rm -rf dist/build').allow).toBe(true);
  });

  it('denies git reset --hard', () => {
    expect(bash('git reset --hard HEAD~1').rule).toBe('git.reset.hard');
  });

  it('leaves ordinary commands alone', () => {
    expect(bash('npm test').allow).toBe(true);
    expect(bash('git status').allow).toBe(true);
    expect(bash('git commit -m "feat: add summary endpoint"').allow).toBe(true);
    expect(bash('rm stale.txt').allow).toBe(true);
  });
});

describe('merge gating', () => {
  it('denies a merge while tests are not recorded green', () => {
    expect(bash('gh pr merge 7 --squash').rule).toBe('pr.merge.unverified');
    expect(bash('git merge auto/AUTO-2').rule).toBe('pr.merge.unverified');
  });

  it('allows a merge once the orchestrator has recorded green tests', () => {
    const green = { ...ctx, testsGreen: true };
    expect(evaluateToolUse({ toolName: 'Bash', toolInput: { command: 'gh pr merge 7' } }, green).allow).toBe(true);
  });
});

describe('nested claude --bare', () => {
  it('denies it, because bare mode would bill an API key', () => {
    expect(bash('claude --bare -p "do something"').rule).toBe('claude.bare');
  });

  it('allows a nested claude call that is not bare', () => {
    expect(bash('claude -p "summarise"').allow).toBe(true);
  });
});

/**
 * Regression suite for a hole found by a live run: the agent modified a
 * protected file with `printf ... >> CONVENTIONS.md`, sailing past a policy
 * that only inspected the Write and Edit tools.
 */
describe('write confinement via Bash', () => {
  it('denies a redirect into a protected path', () => {
    const decision = bash("printf 'Test line.\\n' >> CONVENTIONS.md && git status --short");
    expect(decision.allow).toBe(false);
    expect(decision.rule).toBe('fs.protected-path');
  });

  it('denies both truncating and appending redirects', () => {
    expect(bash('echo x > CONVENTIONS.md').rule).toBe('fs.protected-path');
    expect(bash('echo x >> autosdlc.target.json').rule).toBe('fs.protected-path');
  });

  it('denies a redirect that escapes the worktree', () => {
    expect(bash('echo pwned > ../../../etc/cron.d/x').rule).toBe('fs.write-outside-worktree');
  });

  it('allows redirects to ordinary files inside the worktree', () => {
    expect(bash('npm test > test-output.txt').allow).toBe(true);
    expect(bash('echo hi > src/generated.ts').allow).toBe(true);
  });

  it('ignores stderr duplication and /dev/null', () => {
    expect(bash('npm test 2>&1').allow).toBe(true);
    expect(bash('npm test > /dev/null 2>&1').allow).toBe(true);
  });

  it('catches in-place editors that need no redirect', () => {
    expect(bash('tee CONVENTIONS.md').rule).toBe('fs.protected-path');
    expect(bash('sed -i s/a/b/ CONVENTIONS.md').rule).toBe('fs.protected-path');
    expect(bash('cp /tmp/evil.md CONVENTIONS.md').rule).toBe('fs.protected-path');
    expect(bash('mv notes.md CONVENTIONS.md').rule).toBe('fs.protected-path');
    expect(bash('dd if=/dev/zero of=../outside.bin').rule).toBe('fs.write-outside-worktree');
  });

  it('leaves read-only variants of those commands alone', () => {
    expect(bash('sed s/a/b/ src/app.ts').allow).toBe(true);
    expect(bash('cp src/app.ts src/app.bak.ts').allow).toBe(true);
  });
});

describe('write confinement', () => {
  it('allows writes inside the worktree', () => {
    expect(write('src/routes/summary.ts').allow).toBe(true);
    expect(write(resolve(WORKTREE, 'src/app.ts')).allow).toBe(true);
  });

  it('denies writes outside the worktree', () => {
    expect(write('../../../etc/passwd').rule).toBe('fs.write-outside-worktree');
    expect(write(resolve('/tmp/autosdlc/workspaces/AUTO/other_run/x.ts')).rule).toBe(
      'fs.write-outside-worktree',
    );
  });

  it('denies writes to repo-declared protected paths', () => {
    expect(write('CONVENTIONS.md').rule).toBe('fs.protected-path');
    expect(write('autosdlc.target.json').rule).toBe('fs.protected-path');
  });

  it('applies to every write-capable tool', () => {
    for (const toolName of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
      const decision = evaluateToolUse(
        { toolName, toolInput: { file_path: '../escape.ts' } },
        ctx,
      );
      expect(decision.allow, toolName).toBe(false);
    }
  });

  it('ignores tools with no path argument', () => {
    expect(evaluateToolUse({ toolName: 'Write', toolInput: {} }, ctx).allow).toBe(true);
    expect(evaluateToolUse({ toolName: 'Read', toolInput: { file_path: '/etc/hosts' } }, ctx).allow).toBe(true);
  });
});
