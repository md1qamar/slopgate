import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { getLanguageGroup } from './config.js';
import type { Finding, FixEdit, FixFileResult, FixSummary } from './types.js';

function findResyncOffsets(
  oldLines: string[],
  newLines: string[],
  startOld: number,
  startNew: number
): { nextOld: number; nextNew: number } | null {
  const maxLookOld = Math.min(oldLines.length, startOld + 12);
  const maxLookNew = Math.min(newLines.length, startNew + 12);
  for (let lookOld = startOld; lookOld < maxLookOld; lookOld++) {
    for (let lookNew = startNew; lookNew < maxLookNew; lookNew++) {
      if (oldLines[lookOld] === newLines[lookNew]) {
        return { nextOld: lookOld, nextNew: lookNew };
      }
    }
  }
  return null;
}

function createSimpleUnifiedDiff(relFile: string, before: string, after: string): string {
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  const out: string[] = [`--- a/${relFile}`, `+++ b/${relFile}`];

  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      i++;
      j++;
      continue;
    }

    const oldStart = Math.max(1, i + 1);
    const newStart = Math.max(1, j + 1);
    const removed: string[] = [];
    const added: string[] = [];
    const sync = findResyncOffsets(oldLines, newLines, i, j);

    if (sync) {
      for (let k = i; k < sync.nextOld; k++) removed.push(`-${oldLines[k]}`);
      for (let k = j; k < sync.nextNew; k++) added.push(`+${newLines[k]}`);
      i = sync.nextOld;
      j = sync.nextNew;
    } else {
      if (i < oldLines.length) removed.push(`-${oldLines[i++]}`);
      if (j < newLines.length) added.push(`+${newLines[j++]}`);
    }

    out.push(`@@ -${oldStart},${removed.length} +${newStart},${added.length} @@`);
    out.push(...removed, ...added);
  }

  return out.join('\n');
}

function hasTypeScriptSyntaxError(filePath: string, content: string): boolean {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const withDiagnostics = sf as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] };
  return Array.isArray(withDiagnostics.parseDiagnostics) && withDiagnostics.parseDiagnostics.length > 0;
}

function selectNonOverlappingEdits(edits: FixEdit[]): FixEdit[] {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  const selected: FixEdit[] = [];
  let minStart = Number.POSITIVE_INFINITY;

  for (const edit of sorted) {
    if (edit.start < 0 || edit.end < edit.start) continue;
    if (edit.end <= minStart) {
      selected.push(edit);
      minStart = edit.start;
    }
  }
  return selected;
}

/**
 * Applies provably safe deterministic edits (`SLOP-030`, `SLOP-032`, `SLOP-040`) back-to-front
 * and verifies TS/JS syntax before writing changes to disk.
 */
export function applyFixes(
  rootDir: string,
  findings: Finding[],
  options: { dryRun?: boolean; allowedRules?: Set<string> } = {}
): FixSummary {
  const dryRun = options.dryRun !== false;
  const byFile = new Map<string, Finding[]>();

  for (const f of findings) {
    if (!f.fix) continue;
    if (options.allowedRules && !options.allowedRules.has(f.ruleId)) continue;
    const list = byFile.get(f.file) ?? [];
    list.push(f);
    byFile.set(f.file, list);
  }

  const fileResults: FixFileResult[] = [];
  let totalEdits = 0;

  for (const [relFile, fileFindings] of byFile) {
    const absPath = path.resolve(rootDir, relFile);
    if (!fs.existsSync(absPath)) continue;

    const original = fs.readFileSync(absPath, 'utf8');
    const candidateEdits = fileFindings
      .map((f) => f.fix)
      .filter((fix): fix is FixEdit => Boolean(fix));
    const edits = selectNonOverlappingEdits(candidateEdits);
    if (edits.length === 0) continue;

    let updated = original;
    for (const edit of edits) {
      updated = updated.slice(0, edit.start) + edit.replacement + updated.slice(edit.end);
    }

    if (updated === original) continue;

    const lang = getLanguageGroup(absPath);
    if ((lang === 'ts' || lang === 'js') && hasTypeScriptSyntaxError(absPath, updated)) {
      continue;
    }

    if (!dryRun) {
      fs.writeFileSync(absPath, updated, 'utf8');
    }

    const rulesFixed = [...new Set(fileFindings.map((f) => f.ruleId))];
    fileResults.push({
      file: relFile,
      editsApplied: edits.length,
      diff: createSimpleUnifiedDiff(relFile, original, updated),
      rulesFixed,
    });
    totalEdits += edits.length;
  }

  return {
    dryRun,
    filesModified: fileResults.length,
    totalEdits,
    files: fileResults,
  };
}
