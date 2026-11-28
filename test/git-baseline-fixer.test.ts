import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { saveBaseline } from '../src/config.js';
import { applyFixes } from '../src/fixer.js';
import { parseUnifiedZeroDiff } from '../src/git.js';
import { runScan } from '../src/scanner.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slopgate-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Git Diff Mode, Baseline Ratchet, Inline Suppressions & Auto-Fixer', () => {
  it('parses unified=0 diffs accurately', () => {
    const diff = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -5,0 +6,3 @@ export function demo() {
+  debugger;
+  const x = 1;
+  return x;
`;
    const map = parseUnifiedZeroDiff(diff);
    assert.deepEqual(map.get('src/a.ts'), [{ start: 6, end: 8 }]);
  });

  it('scopes findings strictly to git diff hunks in a real git repo', () => {
    const dir = makeTempDir();
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'tester'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });

    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const filePath = path.join(dir, 'src', 'service.ts');
    fs.writeFileSync(
      filePath,
      `export function legacy(v: any): unknown {
  return v;
}
`,
      'utf8'
    );
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: dir });

    // Edit adds a new safe function and one new debugger line, without touching legacy line 1
    fs.writeFileSync(
      filePath,
      `export function legacy(v: any): unknown {
  return v;
}

export function added(n: number): number {
  debugger;
  return n + 1;
}
`,
      'utf8'
    );

    const fullReport = runScan({ targets: ['.'], rootDir: dir });
    assert.equal(fullReport.findings.length, 2);

    const diffReport = runScan({ targets: ['.'], rootDir: dir, diffBase: 'HEAD' });
    assert.equal(diffReport.findings.length, 1);
    assert.equal(diffReport.findings[0].ruleId, 'SLOP-032');
  });

  it('enforces baseline ratcheting and requires reasons on inline suppressions', () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'app.ts');
    fs.writeFileSync(
      filePath,
      `export function a(): void {
  try { doWork(); } catch (e) {}
}
function doWork(): void {
  console.info('working');
}
`,
      'utf8'
    );

    const initial = runScan({ targets: ['.'], rootDir: dir });
    assert.equal(initial.passed, false);

    const baselinePath = path.join(dir, '.slopgate', 'baseline.json');
    saveBaseline(baselinePath, initial.findings);

    const ratcheted = runScan({ targets: ['.'], rootDir: dir, baselinePath });
    assert.equal(ratcheted.passed, true);
    assert.equal(ratcheted.baselineFiltered, 1);

    // Inline suppression without a reason must NOT suppress, whereas with reason it MUST suppress
    fs.writeFileSync(
      filePath,
      `export function a(): void {
  // slopgate-ignore SLOP-010
  try { doWork(); } catch (e) {}
  // slopgate-ignore SLOP-010: missing optional telemetry socket is benign
  try { doWork(); } catch (e) {}
}
function doWork(): void {
  console.info('working');
}
`,
      'utf8'
    );

    const suppressedReport = runScan({ targets: ['.'], rootDir: dir });
    assert.equal(suppressedReport.findings.length, 1);
    assert.equal(suppressedReport.suppressedCount, 1);
  });

  it('applies safe AST fixes back-to-front while keeping TypeScript syntax valid', () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'cleanme.ts');
    fs.writeFileSync(
      filePath,
      `import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function readName(target: string): string {
  debugger;
  // Return file
  return readFileSync(target, 'utf8');
}
`,
      'utf8'
    );

    const report = runScan({ targets: ['.'], rootDir: dir });
    const drySummary = applyFixes(dir, report.findings, { dryRun: true });
    assert.equal(drySummary.filesModified, 1);
    assert.equal(drySummary.totalEdits, 4);
    assert.ok(drySummary.files[0].diff.includes('-  debugger;'));

    const appliedSummary = applyFixes(dir, report.findings, { dryRun: false });
    assert.equal(appliedSummary.totalEdits, 4);

    const afterScan = runScan({ targets: ['.'], rootDir: dir });
    assert.equal(afterScan.findings.length, 0);
    assert.equal(afterScan.score, 100);
  });
});
