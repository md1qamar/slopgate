import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

const CLI_PATH = path.resolve('dist/cli.js');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slopgate-cli-'));
  tempDirs.push(dir);
  return dir;
}

function runCliSubprocess(
  args: string[],
  cwd: string
): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      code: e.status ?? 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('slopgate CLI Integration', () => {
  it('supports rules, init, scar add/validate, scan SARIF/Markdown/JSON, and exit codes', () => {
    const dir = makeTempDir();

    const rulesRes = runCliSubprocess(['rules'], dir);
    assert.equal(rulesRes.code, 0);
    assert.ok(rulesRes.stdout.includes('SLOP-010'));

    const initRes = runCliSubprocess(['init', '--dir', dir], dir);
    assert.equal(initRes.code, 0);
    assert.ok(fs.existsSync(path.join(dir, '.slopgate.json')));
    assert.ok(fs.existsSync(path.join(dir, '.slopgate', 'scars.json')));

    const addRes = runCliSubprocess(
      [
        'scar',
        'add',
        '--id',
        'SCAR-CUSTOM-1',
        '--title',
        'Ban innerHTML assignment',
        '--severity',
        'high',
        '--kind',
        'regex',
        '--pattern',
        '\\.innerHTML\\s*=',
        '--ticket',
        'SEC-14',
      ],
      dir
    );
    assert.equal(addRes.code, 0);

    const validateRes = runCliSubprocess(['scar', 'validate'], dir);
    assert.equal(validateRes.code, 0);

    fs.writeFileSync(
      path.join(dir, 'widget.ts'),
      `export function mount(el: HTMLElement, raw: string): void {
  el.innerHTML = raw;
}
`,
      'utf8'
    );

    const jsonRes = runCliSubprocess(['scan', '.', '--json'], dir);
    assert.equal(jsonRes.code, 1);
    const parsedJson = JSON.parse(jsonRes.stdout) as {
      passed: boolean;
      findings: Array<{ ruleId: string }>;
    };
    assert.equal(parsedJson.passed, false);
    assert.ok(parsedJson.findings.some((f) => f.ruleId === 'SCAR-CUSTOM-1'));

    const sarifRes = runCliSubprocess(['scan', '.', '--sarif'], dir);
    assert.equal(sarifRes.code, 1);
    const parsedSarif = JSON.parse(sarifRes.stdout) as {
      version: string;
      runs: Array<{ tool: { driver: { name: string } }; results: unknown[] }>;
    };
    assert.equal(parsedSarif.version, '2.1.0');
    assert.equal(parsedSarif.runs[0].tool.driver.name, 'slopgate');
    assert.ok(parsedSarif.runs[0].results.length >= 1);

    const mdRes = runCliSubprocess(['scan', '.', '--markdown'], dir);
    assert.equal(mdRes.code, 1);
    assert.ok(mdRes.stdout.includes('# slopgate Report'));

    const badFlagRes = runCliSubprocess(['scan', '--bogus-flag'], dir);
    assert.equal(badFlagRes.code, 2);
  });
});
