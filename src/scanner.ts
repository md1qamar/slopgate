import fs from 'node:fs';
import { detectStructuralClones } from './clones.js';
import {
  collectTargetFiles,
  getLanguageGroup,
  loadBaseline,
  loadConfig,
  normalizeRelPath,
  parseInlineSuppressions,
} from './config.js';
import { filterFindingsByDiff, getGitChangedLines } from './git.js';
import { analyzePythonFile } from './py-analyzer.js';
import { SEVERITY_ORDER, SEVERITY_WEIGHT } from './rules.js';
import { evaluateScarsOnFile, loadScars } from './scars.js';
import { analyzeTsFile } from './ts-analyzer.js';
import type {
  Finding,
  FunctionFingerprint,
  ScanOptions,
  ScanReport,
  ScarRule,
  Severity,
  SeverityCounts,
  SlopConfig,
} from './types.js';
import path from 'node:path';

export const SLOPGATE_VERSION = '0.1.0';

function countBySeverity(findings: Finding[]): SeverityCounts {
  const counts: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) {
    counts[f.severity] += 1;
  }
  return counts;
}

function computeScore(findings: Finding[]): number {
  let penalty = 0;
  for (const f of findings) {
    penalty += SEVERITY_WEIGHT[f.severity];
  }
  return Math.max(0, 100 - penalty);
}

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) return fileDiff;
    return a.line - b.line || a.column - b.column;
  });
}

function hasFailingSeverity(counts: SeverityCounts, failOn: Severity | 'none'): boolean {
  if (failOn === 'none') return false;
  const threshold = SEVERITY_ORDER[failOn];
  const entries: Array<[Severity, number]> = [
    ['critical', counts.critical],
    ['high', counts.high],
    ['medium', counts.medium],
    ['low', counts.low],
  ];
  return entries.some(([sev, count]) => count > 0 && SEVERITY_ORDER[sev] >= threshold);
}

interface CollectedFilesScan {
  findings: Finding[];
  functions: FunctionFingerprint[];
  totalLines: number;
  suppressedCount: number;
}

function scanFileList(
  files: string[],
  rootDir: string,
  config: SlopConfig,
  scars: ScarRule[],
  disabledSet: Set<string>,
  flags: { enableComments: boolean; enableScars: boolean }
): CollectedFilesScan {
  const findings: Finding[] = [];
  const functions: FunctionFingerprint[] = [];
  let totalLines = 0;
  let suppressedCount = 0;

  for (const absPath of files) {
    const relFile = normalizeRelPath(rootDir, absPath);
    const content = fs.readFileSync(absPath, 'utf8');
    const lang = getLanguageGroup(absPath);
    const suppressions = parseInlineSuppressions(content);

    let fileFindings: Finding[] = [];
    if (lang === 'ts' || lang === 'js') {
      const res = analyzeTsFile(absPath, relFile, content, config, { enableComments: flags.enableComments });
      fileFindings = res.findings;
      totalLines += res.nonEmptyLines;
      functions.push(...res.functions);
    } else if (lang === 'py') {
      const res = analyzePythonFile(relFile, content, config, { enableComments: flags.enableComments });
      fileFindings = res.findings;
      totalLines += res.nonEmptyLines;
    }

    if (flags.enableScars && scars.length > 0) {
      fileFindings.push(...evaluateScarsOnFile(absPath, relFile, content, scars));
    }

    for (const f of fileFindings) {
      if (disabledSet.has(f.ruleId.toUpperCase())) continue;
      const lineRules = suppressions.get(f.line);
      if (lineRules && (lineRules.has(f.ruleId.toUpperCase()) || lineRules.has('ALL'))) {
        suppressedCount += 1;
        continue;
      }
      const override = config.severityOverrides[f.ruleId];
      findings.push(override ? { ...f, severity: override } : f);
    }
  }

  return { findings, functions, totalLines, suppressedCount };
}

function applyBaselineFilter(
  findings: Finding[],
  baselinePath?: string
): { findings: Finding[]; filtered: number; resolved: number } {
  if (!baselinePath) {
    return { findings, filtered: 0, resolved: 0 };
  }

  const baseline = loadBaseline(baselinePath);
  const remainingBudget = new Map<string, number>();
  for (const entry of baseline.entries) {
    remainingBudget.set(entry.fingerprint, (remainingBudget.get(entry.fingerprint) ?? 0) + 1);
  }

  const kept: Finding[] = [];
  let filtered = 0;
  for (const f of findings) {
    const count = remainingBudget.get(f.fingerprint) ?? 0;
    if (count > 0) {
      remainingBudget.set(f.fingerprint, count - 1);
      filtered += 1;
    } else {
      kept.push(f);
    }
  }

  let resolved = 0;
  for (const leftover of remainingBudget.values()) {
    resolved += leftover;
  }
  return { findings: kept, filtered, resolved };
}

export function runScan(options: ScanOptions): ScanReport {
  const startedAt = Date.now();
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const config = loadConfig(rootDir, options.configPath);

  const failOn = options.failOn ?? config.failOn;
  const minScore = options.minScore ?? config.minScore;
  const enableClones = options.enableClones !== false;
  const enableComments = options.enableComments !== false;
  const enableScars = options.enableScars !== false;

  const scars = enableScars ? loadScars(rootDir, config, options.scarsPath) : [];
  const disabledSet = new Set(config.disabledRules.map((r) => r.toUpperCase()));
  const files = collectTargetFiles(
    options.targets,
    rootDir,
    config,
    options.include ?? [],
    options.exclude ?? []
  );

  const mode: 'full' | 'diff' | 'staged' = options.staged
    ? 'staged'
    : options.diffBase !== undefined
      ? 'diff'
      : 'full';
  const changedMap =
    mode === 'staged'
      ? getGitChangedLines(rootDir, { staged: true }).changedMap
      : mode === 'diff'
        ? getGitChangedLines(rootDir, { base: options.diffBase || 'HEAD' }).changedMap
        : null;

  const collected = scanFileList(files, rootDir, config, scars, disabledSet, {
    enableComments,
    enableScars,
  });

  if (enableClones && collected.functions.length >= 2) {
    for (const f of detectStructuralClones(collected.functions, config)) {
      if (disabledSet.has(f.ruleId.toUpperCase())) continue;
      const override = config.severityOverrides[f.ruleId];
      collected.findings.push(override ? { ...f, severity: override } : f);
    }
  }

  const diffScoped = changedMap ? filterFindingsByDiff(collected.findings, changedMap) : collected.findings;
  const baselined = applyBaselineFilter(diffScoped, options.baselinePath);
  const findings = sortFindings(baselined.findings);
  const counts = countBySeverity(findings);
  const score = computeScore(findings);
  const slopDensity =
    collected.totalLines > 0
      ? Number(((findings.length / collected.totalLines) * 100).toFixed(2))
      : 0;

  return {
    version: SLOPGATE_VERSION,
    rootDir,
    mode,
    diffBase: options.diffBase,
    passed: !hasFailingSeverity(counts, failOn) && score >= minScore,
    score,
    slopDensity,
    filesScanned: files.length,
    totalLines: collected.totalLines,
    failOn,
    minScore,
    counts,
    baselineFiltered: baselined.filtered,
    baselineResolved: baselined.resolved,
    suppressedCount: collected.suppressedCount,
    scarsEvaluated: scars.length,
    durationMs: Date.now() - startedAt,
    findings,
  };
}
