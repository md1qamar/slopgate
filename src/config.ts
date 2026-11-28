import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BaselineEntry, BaselineFile, Finding, Severity, SlopConfig } from './types.js';

export const DEFAULT_CONFIG: SlopConfig = {
  ignore: [],
  disabledRules: [],
  severityOverrides: {},
  failOn: 'high',
  minScore: 0,
  maxFunctionLines: 90,
  maxNestingDepth: 5,
  cloneMinTokens: 35,
  cloneThreshold: 0.82,
  disableBuiltInScars: false,
  includeTests: true,
};

export const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '__pycache__',
  '.venv',
  'venv',
  '.slopgate',
]);

export const SUPPORTED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
]);

export function normalizeRelPath(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).replace(/\\/g, '/');
}

export function isTestFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return (
    /(^|\/)(test|tests|__tests__|spec|fixtures)\//i.test(norm) ||
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(norm) ||
    /(^|\/)(test_[^/]+\.py|[^/]+_test\.py)$/i.test(norm)
  );
}

export function getLanguageGroup(filePath: string): 'ts' | 'js' | 'py' | 'unknown' {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return 'ts';
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') return 'js';
  if (ext === '.py') return 'py';
  return 'unknown';
}

export function computeFingerprint(ruleId: string, relFile: string, contextText: string): string {
  const normalizedContext = contextText.replace(/\s+/g, ' ').trim().slice(0, 160);
  return crypto
    .createHash('sha256')
    .update(`${ruleId}\0${relFile}\0${normalizedContext}`)
    .digest('hex')
    .slice(0, 16);
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`, 'i');
}

export function matchesAnyGlob(relPath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return patterns.some((pat) => {
    const clean = pat.replace(/\\/g, '/').replace(/^\.\//, '');
    if (clean.endsWith('/')) {
      return norm.startsWith(clean);
    }
    if (!clean.includes('*') && !clean.includes('?')) {
      return norm === clean || norm.startsWith(`${clean}/`) || norm.endsWith(`/${clean}`);
    }
    return globToRegex(clean).test(norm);
  });
}

export function loadConfig(rootDir: string, explicitConfigPath?: string): SlopConfig {
  const candidate = explicitConfigPath
    ? path.resolve(explicitConfigPath)
    : path.join(rootDir, '.slopgate.json');

  if (!fs.existsSync(candidate)) {
    return { ...DEFAULT_CONFIG };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Invalid JSON in config file ${candidate}: ${(err as Error).message}`);
  }

  const validSeverities = new Set<Severity>(['critical', 'high', 'medium', 'low']);
  const failOnRaw = parsed.failOn;
  const failOn =
    typeof failOnRaw === 'string' && (failOnRaw === 'none' || validSeverities.has(failOnRaw as Severity))
      ? (failOnRaw as Severity | 'none')
      : DEFAULT_CONFIG.failOn;

  const overrides: Record<string, Severity> = {};
  if (parsed.severityOverrides && typeof parsed.severityOverrides === 'object') {
    for (const [k, v] of Object.entries(parsed.severityOverrides as Record<string, unknown>)) {
      if (typeof v === 'string' && validSeverities.has(v as Severity)) {
        overrides[k] = v as Severity;
      }
    }
  }

  return {
    ignore: Array.isArray(parsed.ignore) ? parsed.ignore.filter((x): x is string => typeof x === 'string') : [],
    disabledRules: Array.isArray(parsed.disabledRules)
      ? parsed.disabledRules.filter((x): x is string => typeof x === 'string')
      : [],
    severityOverrides: overrides,
    failOn,
    minScore: typeof parsed.minScore === 'number' ? Math.max(0, Math.min(100, parsed.minScore)) : DEFAULT_CONFIG.minScore,
    maxFunctionLines:
      typeof parsed.maxFunctionLines === 'number' && parsed.maxFunctionLines >= 20
        ? parsed.maxFunctionLines
        : DEFAULT_CONFIG.maxFunctionLines,
    maxNestingDepth:
      typeof parsed.maxNestingDepth === 'number' && parsed.maxNestingDepth >= 2
        ? parsed.maxNestingDepth
        : DEFAULT_CONFIG.maxNestingDepth,
    cloneMinTokens:
      typeof parsed.cloneMinTokens === 'number' && parsed.cloneMinTokens >= 15
        ? parsed.cloneMinTokens
        : DEFAULT_CONFIG.cloneMinTokens,
    cloneThreshold:
      typeof parsed.cloneThreshold === 'number' && parsed.cloneThreshold > 0.5 && parsed.cloneThreshold <= 1
        ? parsed.cloneThreshold
        : DEFAULT_CONFIG.cloneThreshold,
    disableBuiltInScars: Boolean(parsed.disableBuiltInScars),
    includeTests: parsed.includeTests !== undefined ? Boolean(parsed.includeTests) : DEFAULT_CONFIG.includeTests,
  };
}

export function collectTargetFiles(
  targets: string[],
  rootDir: string,
  config: SlopConfig,
  includeGlobs: string[] = [],
  excludeGlobs: string[] = []
): string[] {
  const seen = new Set<string>();
  const collected: string[] = [];

  const allExcludes = [...config.ignore, ...excludeGlobs];

  function maybeAdd(absFile: string): void {
    const ext = path.extname(absFile).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) return;
    const rel = normalizeRelPath(rootDir, absFile);
    if (!config.includeTests && isTestFile(rel)) return;
    if (matchesAnyGlob(rel, allExcludes)) return;
    if (includeGlobs.length > 0 && !matchesAnyGlob(rel, includeGlobs)) return;
    if (!seen.has(absFile)) {
      seen.add(absFile);
      collected.push(absFile);
    }
  }

  function walkDir(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const rel = normalizeRelPath(rootDir, fullPath);
      if (matchesAnyGlob(rel, allExcludes)) continue;

      if (entry.isDirectory()) {
        walkDir(fullPath);
      } else if (entry.isFile()) {
        maybeAdd(fullPath);
      }
    }
  }

  const effectiveTargets = targets.length > 0 ? targets : ['.'];
  for (const target of effectiveTargets) {
    const resolved = path.resolve(rootDir, target);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Target path does not exist: ${target}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      maybeAdd(resolved);
    } else if (stat.isDirectory()) {
      walkDir(resolved);
    }
  }

  return collected.sort();
}

export interface SuppressionDirective {
  line: number;
  rules: Set<string>;
}

/**
 * Extracts inline `slopgate-ignore RULE-ID: reason` directives.
 * Bare suppressions without a colon/dash reason (>= 4 chars) are ignored to avoid silent rubber-stamping.
 */
export function parseInlineSuppressions(content: string): Map<number, Set<string>> {
  const result = new Map<number, Set<string>>();
  const lines = content.split(/\r?\n/);
  const regex = /(?:\/\/|#)\s*slopgate-ignore\s+([A-Z0-9_-]+(?:\s*,\s*[A-Z0-9_-]+)*)\s*(?::|\s-\s)\s*(.{4,})$/i;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const match = regex.exec(lines[i]);
    if (!match) continue;
    const ruleIds = match[1]
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (ruleIds.length === 0) continue;

    // A directive on line N can suppress findings on line N (trailing comment) or line N+1 (leading comment).
    for (const targetLine of [lineNum, lineNum + 1]) {
      let set = result.get(targetLine);
      if (!set) {
        set = new Set<string>();
        result.set(targetLine, set);
      }
      for (const id of ruleIds) {
        set.add(id);
      }
    }
  }

  return result;
}

export function loadBaseline(baselinePath: string): BaselineFile {
  const resolved = path.resolve(baselinePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Baseline file not found: ${resolved}`);
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) as Partial<BaselineFile>;
  if (!Array.isArray(raw.entries)) {
    throw new Error(`Invalid baseline format in ${resolved}`);
  }
  return {
    version: 1,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : new Date().toISOString(),
    entries: raw.entries,
  };
}

export function saveBaseline(baselinePath: string, findings: Finding[]): BaselineFile {
  const resolved = path.resolve(baselinePath);
  const entries: BaselineEntry[] = findings.map((f) => ({
    fingerprint: f.fingerprint,
    ruleId: f.ruleId,
    file: f.file,
    line: f.line,
    message: f.message,
  }));
  const payload: BaselineFile = {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries,
  };
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}
