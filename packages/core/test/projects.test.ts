import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ProjectRegistrySchema,
  checkProject,
  enabledProjects,
  jqlProjectClause,
  loadRegistry,
  projectKeyOf,
  resolveProject,
} from '../src/projects.ts';

const REGISTRY = ProjectRegistrySchema.parse({
  projects: [
    { jiraProject: 'AUTO', path: './demo-app', owner: 'me', repo: 'expense-api' },
    { jiraProject: 'LOGIN', path: '../c1-login', owner: 'me', repo: 'c1-login' },
    { jiraProject: 'BOOK', path: '../c2-bookstore', owner: 'me', repo: 'c2-bookstore', enabled: false },
  ],
});

describe('projectKeyOf', () => {
  it('extracts the project from an issue key', () => {
    expect(projectKeyOf('BOOK-3')).toBe('BOOK');
    expect(projectKeyOf('LOGIN-14')).toBe('LOGIN');
    expect(projectKeyOf('  AUTO-1  ')).toBe('AUTO');
    expect(projectKeyOf('A1B2_C-99')).toBe('A1B2_C');
  });

  it('rejects things that are not issue keys', () => {
    expect(projectKeyOf('BOOK')).toBeNull();
    expect(projectKeyOf('book-3')).toBeNull();
    expect(projectKeyOf('3-BOOK')).toBeNull();
    expect(projectKeyOf('')).toBeNull();
  });
});

describe('resolveProject', () => {
  it('routes each customer to their own repo', () => {
    expect(resolveProject(REGISTRY, 'LOGIN-14')?.repo).toBe('c1-login');
    expect(resolveProject(REGISTRY, 'BOOK-3')?.repo).toBe('c2-bookstore');
    expect(resolveProject(REGISTRY, 'AUTO-1')?.repo).toBe('expense-api');
  });

  it('returns null for an unregistered project rather than guessing', () => {
    expect(resolveProject(REGISTRY, 'NOPE-1')).toBeNull();
    expect(resolveProject(REGISTRY, 'not-a-key')).toBeNull();
  });
});

describe('enabledProjects / jqlProjectClause', () => {
  it('skips disabled projects', () => {
    expect(enabledProjects(REGISTRY).map((p) => p.jiraProject)).toEqual(['AUTO', 'LOGIN']);
  });

  it('builds one JQL clause covering every enabled project', () => {
    expect(jqlProjectClause(REGISTRY)).toBe('project IN (AUTO, LOGIN)');
  });
});

describe('loadRegistry', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'autosdlc-registry-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function write(contents: unknown): string {
    const path = join(dir, 'autosdlc.projects.json');
    writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return path;
  }

  it('loads and applies defaults', () => {
    const path = write({ projects: [{ jiraProject: 'AUTO', path: './a', owner: 'me', repo: 'a' }] });
    const registry = loadRegistry(path);
    expect(registry.projects[0]).toMatchObject({ baseBranch: 'main', enabled: true });
  });

  it('refuses two repos claiming the same project key', () => {
    const path = write({
      projects: [
        { jiraProject: 'BOOK', path: './a', owner: 'me', repo: 'a' },
        { jiraProject: 'BOOK', path: './b', owner: 'me', repo: 'b' },
      ],
    });
    expect(() => loadRegistry(path)).toThrow(/Duplicate Jira project "BOOK"/);
  });

  it('rejects a lowercase project key', () => {
    const path = write({ projects: [{ jiraProject: 'book', path: './a', owner: 'me', repo: 'a' }] });
    expect(() => loadRegistry(path)).toThrow(/uppercase Jira project key/);
  });

  it('names the file when the JSON is malformed', () => {
    const path = write('{ not json');
    expect(() => loadRegistry(path)).toThrow(/not valid JSON/);
  });

  it('explains itself when the registry is missing', () => {
    expect(() => loadRegistry(join(dir, 'nope.json'))).toThrow(/No project registry/);
  });
});

describe('checkProject', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'autosdlc-check-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('flags a path that does not exist', () => {
    const check = checkProject({
      jiraProject: 'X', path: join(dir, 'missing'), owner: 'me', repo: 'r',
      baseBranch: 'main', enabled: true,
    });
    expect(check.ok).toBe(false);
    expect(check.problems[0]).toMatch(/does not exist/);
  });

  it('flags a directory that is not a git repo', () => {
    const path = join(dir, 'plain');
    mkdirSync(path);
    const check = checkProject({
      jiraProject: 'X', path, owner: 'me', repo: 'r', baseBranch: 'main', enabled: true,
    });
    expect(check.ok).toBe(false);
    expect(check.problems[0]).toMatch(/not a git repository/);
  });

  it('passes a real git repo', () => {
    const path = join(dir, 'repo');
    mkdirSync(join(path, '.git'), { recursive: true });
    const check = checkProject({
      jiraProject: 'X', path, owner: 'me', repo: 'r', baseBranch: 'main', enabled: true,
    });
    expect(check.ok).toBe(true);
    expect(check.problems).toEqual([]);
  });
});
