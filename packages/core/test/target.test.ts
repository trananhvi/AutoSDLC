import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TARGET_FILENAME, branchNameFor, loadTargetContract } from '../src/target.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'autosdlc-target-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeContract(contents: unknown): void {
  writeFileSync(
    join(dir, TARGET_FILENAME),
    typeof contents === 'string' ? contents : JSON.stringify(contents),
  );
}

describe('loadTargetContract', () => {
  it('falls back to Node defaults and flags that they were assumed', () => {
    const loaded = loadTargetContract(dir);
    expect(loaded.explicit).toBe(false);
    expect(loaded.contract.testCommand).toBe('npm test');
    expect(loaded.contract.branchPrefix).toBe('auto/');
    expect(loaded.contract.typecheckCommand).toBeNull();
  });

  it('reads an explicit contract and marks it explicit', () => {
    writeContract({ testCommand: 'dotnet test', installCommand: null, branchPrefix: 'ai/' });
    const loaded = loadTargetContract(dir);

    expect(loaded.explicit).toBe(true);
    expect(loaded.contract.testCommand).toBe('dotnet test');
    expect(loaded.contract.installCommand).toBeNull();
    expect(loaded.contract.branchPrefix).toBe('ai/');
    // Unspecified fields still get their defaults.
    expect(loaded.contract.conventionsFile).toBe('CONVENTIONS.md');
  });

  it('rejects an empty test command instead of silently reporting green', () => {
    writeContract({ testCommand: '' });
    expect(() => loadTargetContract(dir)).toThrow(/Invalid autosdlc\.target\.json/);
  });

  it('names the file when the JSON is malformed', () => {
    writeContract('{ oops');
    expect(() => loadTargetContract(dir)).toThrow(/not valid JSON/);
  });
});

describe('branchNameFor', () => {
  it('builds the branch from the contract prefix', () => {
    const { contract } = loadTargetContract(dir);
    expect(branchNameFor(contract, 'BOOK-3')).toBe('auto/BOOK-3');
    expect(branchNameFor({ ...contract, branchPrefix: 'ai/' }, 'LOGIN-14')).toBe('ai/LOGIN-14');
  });
});
