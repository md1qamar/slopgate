import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { computeFingerprint, getLanguageGroup, isTestFile } from './config.js';
import { BUILTIN_SCARS } from './rules.js';
import { evaluateAstScarOnTsFile } from './ts-analyzer.js';
import type { Finding, ScarKind, ScarRule, Severity, SlopConfig } from './types.js';

export interface ScarLedgerFile {
  version: 1;
  scars: ScarRule[];
}

export interface ScarValidationResult {
  id: string;
  valid: boolean;
  antiMatched: boolean;
  goodClean: boolean;
  error?: string;
}

const VALID_KINDS = new Set<ScarKind>(['regex', 'literal', 'ast-call', 'ast-import', 'ast-member']);
const VALID_SEVERITIES = new Set<Severity>(['critical', 'high', 'medium', 'low']);

export function getDefaultScarsPath(rootDir: string): string {
  return path.join(rootDir, '.slopgate', 'scars.json');
}

export function loadScars(rootDir: string, config: SlopConfig, explicitScarsPath?: string): ScarRule[] {
  const scars: ScarRule[] = config.disableBuiltInScars ? [] : [...BUILTIN_SCARS];
  const ledgerPath = explicitScarsPath
    ? path.resolve(explicitScarsPath)
    : getDefaultScarsPath(rootDir);

  if (!fs.existsSync(ledgerPath)) {
    if (explicitScarsPath) {
      throw new Error(`Scar ledger file not found: ${ledgerPath}`);
    }
    return scars;
  }

  let parsed: Partial<ScarLedgerFile>;
  try {
    parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Partial<ScarLedgerFile>;
  } catch (err) {
    throw new Error(`Invalid JSON in scar ledger ${ledgerPath}: ${(err as Error).message}`);
  }

  if (!Array.isArray(parsed.scars)) {
    throw new Error(`Invalid scar ledger format in ${ledgerPath}: expected "scars" array`);
  }

  const byId = new Map<string, ScarRule>(scars.map((s) => [s.id, s]));
  for (const raw of parsed.scars) {
    if (!raw || typeof raw.id !== 'string' || typeof raw.pattern !== 'string') {
      throw new Error(`Invalid scar entry in ${ledgerPath}: missing id or pattern`);
    }
    if (!VALID_KINDS.has(raw.kind)) {
      throw new Error(`Invalid scar kind "${raw.kind}" for ${raw.id}`);
    }
    if (!VALID_SEVERITIES.has(raw.severity)) {
      throw new Error(`Invalid scar severity "${raw.severity}" for ${raw.id}`);
    }
    byId.set(raw.id, { ...raw, builtIn: false });
  }

  return [...byId.values()];
}

export function saveProjectScars(scarsPath: string, projectScars: ScarRule[]): ScarLedgerFile {
  const resolved = path.resolve(scarsPath);
  const payload: ScarLedgerFile = {
    version: 1,
    scars: projectScars.filter((s) => !s.builtIn),
  };
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

export function addScarToLedger(scarsPath: string, scar: ScarRule): ScarLedgerFile {
  const resolved = path.resolve(scarsPath);
  let existing: ScarRule[] = [];
  if (fs.existsSync(resolved)) {
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) as Partial<ScarLedgerFile>;
    if (Array.isArray(raw.scars)) {
      existing = raw.scars;
    }
  }
  const filtered = existing.filter((s) => s.id !== scar.id);
  filtered.push({ ...scar, builtIn: false });
  return saveProjectScars(resolved, filtered);
}

function isOffsetInsideTsLiteral(sourceFile: ts.SourceFile, startOffset: number, endOffset: number): boolean {
  let matchedLiteral = false;
  function walk(node: ts.Node): void {
    if (matchedLiteral) return;
    const nodeStart = node.getStart(sourceFile);
    const nodeEnd = node.getEnd();
    if (endOffset <= nodeStart || startOffset >= nodeEnd) return;

    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isRegularExpressionLiteral(node)
    ) {
      if (startOffset > nodeStart && endOffset < nodeEnd) {
        matchedLiteral = true;
      }
      return;
    }
    ts.forEachChild(node, walk);
  }
  ts.forEachChild(sourceFile, walk);
  return matchedLiteral;
}

function computeLineOffsets(content: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function evaluatePatternScarOnText(
  relFile: string,
  content: string,
  scar: ScarRule,
  tsSourceFile?: ts.SourceFile
): Finding[] {
  const findings: Finding[] = [];
  const lines = content.split(/\r?\n/);
  const lineOffsets = computeLineOffsets(content);
  const flags = scar.flags?.includes('g') ? scar.flags : `${scar.flags ?? ''}g`;
  const matcher = scar.kind === 'regex' ? new RegExp(scar.pattern, flags) : null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^(?:\/\/|#|\*)/.test(trimmed)) continue;

    let matchCol = -1;
    let matchLen = 0;
    let message = '';

    if (scar.kind === 'literal') {
      const idx = line.indexOf(scar.pattern);
      if (idx === -1) continue;
      matchCol = idx;
      matchLen = scar.pattern.length;
      message = `Scar ${scar.id}: matched prohibited literal "${scar.pattern}"`;
    } else if (matcher) {
      matcher.lastIndex = 0;
      const match = matcher.exec(line);
      if (!match) continue;
      matchCol = match.index;
      matchLen = match[0].length;
      message = `Scar ${scar.id}: ${scar.title}`;
    }

    if (scar.codeOnly && tsSourceFile) {
      const absStart = lineOffsets[i] + matchCol;
      if (isOffsetInsideTsLiteral(tsSourceFile, absStart, absStart + matchLen)) {
        continue;
      }
    }

    const snippet = trimmed.slice(0, 140);
    findings.push({
      ruleId: scar.id,
      title: scar.title,
      category: 'scar',
      severity: scar.severity,
      confidence: 'high',
      file: relFile,
      line: i + 1,
      column: matchCol + 1,
      endLine: i + 1,
      endColumn: matchCol + 1 + matchLen,
      message,
      snippet,
      fixHint: scar.fixHint,
      fingerprint: computeFingerprint(scar.id, relFile, snippet),
      ticket: scar.ticket,
    });
  }

  return findings;
}

export function evaluateScarsOnFile(
  absPath: string,
  relFile: string,
  content: string,
  scars: ScarRule[]
): Finding[] {
  const lang = getLanguageGroup(absPath);
  const inTest = isTestFile(relFile);
  const findings: Finding[] = [];

  let cachedSourceFile: ts.SourceFile | null = null;
  const getTsSourceFile = (): ts.SourceFile => {
    if (!cachedSourceFile) {
      cachedSourceFile = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true);
    }
    return cachedSourceFile;
  };

  for (const scar of scars) {
    if (scar.excludeTests && inTest) continue;
    if (scar.languages && scar.languages.length > 0 && !scar.languages.includes(lang)) continue;

    if (scar.kind === 'ast-call' || scar.kind === 'ast-import' || scar.kind === 'ast-member') {
      if (lang === 'ts' || lang === 'js') {
        findings.push(...evaluateAstScarOnTsFile(getTsSourceFile(), relFile, scar));
      } else if (lang === 'py' && scar.kind === 'ast-call') {
        const names = scar.pattern
          .split('|')
          .map((s) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .filter(Boolean);
        if (names.length > 0) {
          const pyScar: ScarRule = {
            ...scar,
            kind: 'regex',
            pattern: `\\b(?:${names.join('|')})\\s*\\(`,
          };
          findings.push(...evaluatePatternScarOnText(relFile, content, pyScar));
        }
      }
    } else {
      const sf = lang === 'ts' || lang === 'js' ? getTsSourceFile() : undefined;
      findings.push(...evaluatePatternScarOnText(relFile, content, scar, sf));
    }
  }

  return findings;
}

/**
 * Self-verifies scar definitions: validates regex compilation and tests antiExample/goodExample snippets.
 */
export function validateScars(scars: ScarRule[]): ScarValidationResult[] {
  return scars.map((scar) => {
    try {
      if (scar.kind === 'regex') {
        new RegExp(scar.pattern, scar.flags ?? '');
      }
      const ext = scar.languages?.includes('py') && !scar.languages?.includes('ts') ? 'sample.py' : 'sample.ts';

      let antiMatched = true;
      if (scar.antiExample) {
        const hits = evaluateScarsOnFile(ext, ext, scar.antiExample, [scar]);
        antiMatched = hits.length > 0;
      }

      let goodClean = true;
      if (scar.goodExample) {
        const hits = evaluateScarsOnFile(ext, ext, scar.goodExample, [scar]);
        goodClean = hits.length === 0;
      }

      const valid = antiMatched && goodClean;
      return {
        id: scar.id,
        valid,
        antiMatched,
        goodClean,
        error: valid
          ? undefined
          : !antiMatched
            ? 'antiExample did not trigger this scar'
            : 'goodExample unexpectedly triggered this scar',
      };
    } catch (err) {
      return {
        id: scar.id,
        valid: false,
        antiMatched: false,
        goodClean: false,
        error: (err as Error).message,
      };
    }
  });
}
