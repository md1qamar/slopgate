import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Finding } from './types.js';

export interface LineRange {
  start: number;
  end: number;
}

export type ChangedLinesMap = Map<string, LineRange[]>;

/**
 * Parses `git diff --unified=0` output into a map of relative forward-slash file paths
 * to added/modified 1-based line ranges.
 */
export function parseUnifiedZeroDiff(diffOutput: string): ChangedLinesMap {
  const map: ChangedLinesMap = new Map();
  let currentFile: string | null = null;
  const lines = diffOutput.split(/\r?\n/);

  for (const line of lines) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
      } else {
        currentFile = target.replace(/^b\//, '').replace(/\\/g, '/');
        if (!map.has(currentFile)) {
          map.set(currentFile, []);
        }
      }
      continue;
    }

    if (line.startsWith('@@ ') && currentFile) {
      const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!hunkMatch) continue;
      const start = Number(hunkMatch[1]);
      const count = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      if (count <= 0) continue;
      const ranges = map.get(currentFile) ?? [];
      ranges.push({ start, end: start + count - 1 });
      map.set(currentFile, ranges);
    }
  }

  return map;
}

export function getGitChangedLines(
  rootDir: string,
  options: { staged?: boolean; base?: string }
): { changedMap: ChangedLinesMap; files: string[] } {
  const args = ['diff', '--unified=0', '--no-color'];
  if (options.staged) {
    args.push('--cached');
  } else if (options.base) {
    args.push(options.base);
  } else {
    args.push('HEAD');
  }

  let output = '';
  try {
    output = execFileSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const message = (err as { stderr?: string; message?: string }).stderr || (err as Error).message;
    throw new Error(`Failed to compute git diff (${args.join(' ')}): ${message.trim()}`);
  }

  const changedMap = parseUnifiedZeroDiff(output);
  const files = [...changedMap.keys()]
    .filter((rel) => (changedMap.get(rel)?.length ?? 0) > 0)
    .map((rel) => path.resolve(rootDir, rel));

  return { changedMap, files };
}

export function filterFindingsByDiff(
  findings: Finding[],
  changedMap: ChangedLinesMap
): Finding[] {
  return findings.filter((f) => {
    const ranges = changedMap.get(f.file);
    if (!ranges || ranges.length === 0) return false;
    return ranges.some((r) => f.line >= r.start && f.line <= r.end);
  });
}
