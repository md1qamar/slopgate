import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { detectStructuralClones } from '../src/clones.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { BUILTIN_SCARS } from '../src/rules.js';
import { addScarToLedger, evaluateScarsOnFile, loadScars, validateScars } from '../src/scars.js';
import { analyzeTsFile } from '../src/ts-analyzer.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slopgate-clones-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Structural Clone Detection & Scar Ledger', () => {
  it('detects structural AST clones even when identifiers and literals are renamed', () => {
    const fileA = `
export function normalizeUsers(users: Array<{ name: string; active: boolean }>): string[] {
  const output: string[] = [];
  for (const user of users) {
    if (!user.active) continue;
    const trimmed = user.name.trim().toLowerCase();
    if (trimmed.length > 2) {
      output.push(trimmed);
    }
  }
  return output.sort();
}
`;
    const fileB = `
export function sanitizeProducts(items: Array<{ title: string; enabled: boolean }>): string[] {
  const cleaned: string[] = [];
  for (const entry of items) {
    if (!entry.enabled) continue;
    const label = entry.title.trim().toLowerCase();
    if (label.length > 2) {
      cleaned.push(label);
    }
  }
  return cleaned.sort();
}
`;
    const resA = analyzeTsFile('a.ts', 'src/a.ts', fileA, DEFAULT_CONFIG);
    const resB = analyzeTsFile('b.ts', 'src/b.ts', fileB, DEFAULT_CONFIG);
    const clones = detectStructuralClones([...resA.functions, ...resB.functions], DEFAULT_CONFIG);

    assert.equal(clones.length, 1);
    assert.equal(clones[0].ruleId, 'SLOP-050');
    assert.ok(clones[0].message.includes('sanitizeProducts'));
  });

  it('evaluates built-in scars accurately without false positives on simulation Math.random', () => {
    const code = `
import { execSync } from 'node:child_process';

export function buildSessionToken(): string {
  return Math.random().toString(36).slice(2);
}

export function rollDice(): number {
  return Math.floor(Math.random() * 6) + 1;
}

export function runGit(branch: string): string {
  return execSync(\`git log \${branch}\`).toString();
}
`;
    const hits = evaluateScarsOnFile('src/auth.ts', 'src/auth.ts', code, BUILTIN_SCARS);
    const ids = hits.map((h) => h.ruleId);
    assert.ok(ids.includes('SCAR-002'));
    assert.equal(ids.filter((id) => id === 'SCAR-004').length, 1);
  });

  it('supports persisting, loading, and validating custom project scars', () => {
    const dir = makeTempDir();
    const ledgerPath = path.join(dir, '.slopgate', 'scars.json');

    addScarToLedger(ledgerPath, {
      id: 'SCAR-DEP-01',
      title: 'Ban moment import',
      severity: 'high',
      kind: 'ast-import',
      pattern: 'moment',
      languages: ['ts', 'js'],
      ticket: 'PERF-99',
      fixHint: 'Use native Intl.DateTimeFormat or temporal utilities.',
      antiExample: 'import moment from "moment";',
      goodExample: 'const fmt = new Intl.DateTimeFormat("en-US");',
    });

    const loaded = loadScars(dir, DEFAULT_CONFIG);
    assert.ok(loaded.some((s) => s.id === 'SCAR-DEP-01'));
    const validation = validateScars(loaded);
    assert.ok(validation.every((v) => v.valid));

    const badTs = `import moment from 'moment';\nexport const d = moment();\n`;
    const scarHits = evaluateScarsOnFile('src/date.ts', 'src/date.ts', badTs, loaded);
    assert.equal(scarHits.length, 1);
    assert.equal(scarHits[0].ticket, 'PERF-99');
  });
});
