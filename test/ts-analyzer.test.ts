import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../src/config.js';
import { analyzeTsFile } from '../src/ts-analyzer.js';

function scanTs(code: string, fileName = 'src/sample.ts') {
  return analyzeTsFile(fileName, fileName, code, DEFAULT_CONFIG);
}

describe('TypeScript/JavaScript AST Analyzer', () => {
  it('flags type escapes and compiler suppressions while allowing justified @ts-expect-error', () => {
    const code = `
// @ts-ignore
const bad = (val as any).x;
// @ts-expect-error short
const alsoBad = bad!;
// @ts-expect-error intentional bridge for legacy v1 response payload
const allowed: string = val;
// eslint-disable
export const out = [bad, alsoBad, allowed];
`;
    const res = scanTs(code);
    const ids = res.findings.map((f) => f.ruleId);
    assert.ok(ids.includes('SLOP-001'));
    assert.ok(ids.includes('SLOP-003'));
    assert.ok(ids.includes('SLOP-004'));
    const tsSuppressions = res.findings.filter((f) => f.ruleId === 'SLOP-002');
    assert.equal(tsSuppressions.length, 2);
  });

  it('never false-positives on comments or error text inside string literals', () => {
    const code = `
export const docSample = "// @ts-ignore\\n// TODO: fake\\ntry {} catch (e) {}";
export const regexSample = /@ts-ignore|TODO/;
`;
    const res = scanTs(code);
    assert.equal(res.findings.length, 0);
  });

  it('catches empty catch, swallow-only catch, and silent Promise.catch', () => {
    const code = `
export async function runTasks(p: Promise<string>): Promise<string | null> {
  try {
    return await p;
  } catch (err) {}

  try {
    return await p;
  } catch (err) {
    console.warn(err);
    return null;
  }
}

export function fire(p: Promise<void>): void {
  void p.catch(() => {});
  void p.catch(() => null);
}

export function handled(p: Promise<void>, sink: Error[]): void {
  void p.catch((err: Error) => {
    sink.push(err);
  });
}
`;
    const res = scanTs(code);
    const ids = res.findings.map((f) => f.ruleId);
    assert.equal(ids.filter((id) => id === 'SLOP-010').length, 1);
    assert.equal(ids.filter((id) => id === 'SLOP-011').length, 1);
    assert.equal(ids.filter((id) => id === 'SLOP-012').length, 2);
  });

  it('catches unimplemented stubs and empty functions while sparing inline callbacks', () => {
    const code = `
export function missingImpl(): number {
  throw new Error('Not implemented yet');
}

export function emptyNamed(): void {}

export function withCallback(register: (cb: () => void) => void): void {
  register(() => {});
}
`;
    const res = scanTs(code);
    assert.equal(res.findings.filter((f) => f.ruleId === 'SLOP-020').length, 1);
    assert.equal(res.findings.filter((f) => f.ruleId === 'SLOP-022').length, 1);
  });

  it('detects obvious-restatement comments while preserving rationale comments', () => {
    const code = `
export function processItems(items: number[]): number {
  // Initialize total
  let total = 0;
  // Loop through items
  for (const item of items) {
    // Increment total because trailing bonus applies per positive entry
    if (item > 0) total++;
  }
  // Return total
  return total;
}
`;
    const res = scanTs(code);
    const commentFindings = res.findings.filter((f) => f.ruleId === 'SLOP-030');
    assert.equal(commentFindings.length, 3);
    assert.ok(commentFindings.every((f) => Boolean(f.fix)));
  });

  it('flags unused imports while sparing JSX React pragma and used type imports', () => {
    const code = `
import React from 'react';
import type { RuleDefinition } from './rules.js';
import { unusedHelper, usedHelper } from './helpers.js';

export function Widget(rule: RuleDefinition): string {
  return usedHelper(rule.id);
}
`;
    const res = scanTs(code, 'src/Widget.tsx');
    const unused = res.findings.filter((f) => f.ruleId === 'SLOP-040');
    assert.equal(unused.length, 2);
    const names = unused.map((f) => f.message);
    assert.ok(names.some((m) => m.includes('React')));
    assert.ok(names.some((m) => m.includes('unusedHelper')));

    const jsxCode = `
import React from 'react';
export function Box() {
  return <div />;
}
`;
    const jsxRes = scanTs(jsxCode, 'src/Box.tsx');
    assert.equal(jsxRes.findings.filter((f) => f.ruleId === 'SLOP-040').length, 0);
  });

  it('catches unreachable code, identical branches, duplicate conditions, and deep nesting', () => {
    const code = `
export function analyze(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean): number {
  let x = 1;
  x = x;
  if (a) {
    return 10;
    x += 2;
  } else {
    return 10;
    x += 2;
  }
}

export function chain(v: number): number {
  if (v === 1) return 1;
  else if (v === 2) return 2;
  else if (v === 1) return 3;
  return 0;
}

export function nested(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean): number {
  if (a) {
    if (b) {
      if (c) {
        if (d) {
          if (e) {
            return 1;
          }
        }
      }
    }
  }
  return 0;
}
`;
    const res = scanTs(code);
    const ids = res.findings.map((f) => f.ruleId);
    assert.ok(ids.includes('SLOP-041'));
    assert.ok(ids.includes('SLOP-042'));
    assert.ok(ids.includes('SLOP-043'));
  });
});
