#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG, loadConfig, saveBaseline } from './config.js';
import { applyFixes } from './fixer.js';
import {
  formatFixSummary,
  formatJsonReport,
  formatMarkdownReport,
  formatRulesList,
  formatSarifReport,
  formatScarsList,
  formatTextReport,
} from './formatters.js';
import {
  addScarToLedger,
  getDefaultScarsPath,
  loadScars,
  saveProjectScars,
  validateScars,
} from './scars.js';
import { runScan, SLOPGATE_VERSION } from './scanner.js';
import type { ScarKind, ScarRule, Severity } from './types.js';

type OutputFormat = 'text' | 'json' | 'markdown' | 'sarif';

const VALID_SEVERITIES = new Set<Severity>(['critical', 'high', 'medium', 'low']);
const VALID_SCAR_KINDS = new Set<ScarKind>(['regex', 'literal', 'ast-call', 'ast-import', 'ast-member']);

function printHelp(): void {
  console.log(`slopgate v${SLOPGATE_VERSION} — AST AI slop detector & zero-repeat-regression scar gate

Usage:
  slopgate scan [targets...] [options]
  slopgate fix [targets...] [--apply | --dry-run] [--rules SLOP-030,SLOP-032,SLOP-040]
  slopgate scar <list|add|validate> [options]
  slopgate baseline [targets...] [--out .slopgate/baseline.json]
  slopgate init [--dir .]
  slopgate rules

Scan Options:
  --diff [base]       Scope findings to git diff against base (default: HEAD)
  --staged            Scope findings to git staged changes
  --baseline <file>   Ignore fingerprinted legacy findings from baseline JSON
  --scars <file>      Custom scar ledger path (default: .slopgate/scars.json)
  --config <file>     Custom config path (default: .slopgate.json)
  --fail-on <sev>     critical | high | medium | low | none (default: high)
  --min-score <0-100> Minimum cleanliness score required to pass (default: 0)
  --include <globs>   Comma-separated file globs to include
  --exclude <globs>   Comma-separated file globs to exclude
  --format <fmt>      text | json | markdown | sarif (or --json / --markdown / --sarif)
  --no-clones         Disable cross-function AST clone detection
  --no-comments       Disable obvious-restatement comment detection
  --no-scars          Disable built-in and project regression scars
  --no-color          Disable ANSI terminal colors
  -h, --help          Show help
  -v, --version       Show version`);
}

function consumeArg(argv: string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('-')) {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return next;
}

interface ParsedScanCli {
  targets: string[];
  format: OutputFormat;
  noColor: boolean;
  diffBase?: string;
  staged: boolean;
  baselinePath?: string;
  scarsPath?: string;
  configPath?: string;
  failOn?: Severity | 'none';
  minScore?: number;
  include: string[];
  exclude: string[];
  enableClones: boolean;
  enableComments: boolean;
  enableScars: boolean;
}

function parseScanArgs(argv: string[]): ParsedScanCli {
  const out: ParsedScanCli = {
    targets: [],
    format: 'text',
    noColor: false,
    staged: false,
    include: [],
    exclude: [],
    enableClones: true,
    enableComments: true,
    enableScars: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') out.format = 'json';
    else if (arg === '--markdown' || arg === '--md') out.format = 'markdown';
    else if (arg === '--sarif') out.format = 'sarif';
    else if (arg === '--no-color') out.noColor = true;
    else if (arg === '--staged') out.staged = true;
    else if (arg === '--no-clones') out.enableClones = false;
    else if (arg === '--no-comments') out.enableComments = false;
    else if (arg === '--no-scars') out.enableScars = false;
    else if (arg === '--diff') {
      const next = argv[i + 1];
      out.diffBase = next && !next.startsWith('-') ? (i++, next) : 'HEAD';
    } else if (arg === '--format') {
      const fmt = consumeArg(argv, i++, '--format') as OutputFormat;
      if (!['text', 'json', 'markdown', 'sarif'].includes(fmt)) {
        throw new Error(`Unsupported format "${fmt}"`);
      }
      out.format = fmt;
    } else if (arg === '--baseline') {
      out.baselinePath = consumeArg(argv, i++, '--baseline');
    } else if (arg === '--scars') {
      out.scarsPath = consumeArg(argv, i++, '--scars');
    } else if (arg === '--config') {
      out.configPath = consumeArg(argv, i++, '--config');
    } else if (arg === '--fail-on') {
      const sev = consumeArg(argv, i++, '--fail-on') as Severity | 'none';
      if (sev !== 'none' && !VALID_SEVERITIES.has(sev)) {
        throw new Error(`Invalid --fail-on value "${sev}"`);
      }
      out.failOn = sev;
    } else if (arg === '--min-score') {
      const num = Number(consumeArg(argv, i++, '--min-score'));
      if (!Number.isFinite(num) || num < 0 || num > 100) {
        throw new Error('--min-score must be a number between 0 and 100');
      }
      out.minScore = num;
    } else if (arg === '--include') {
      out.include.push(...consumeArg(argv, i++, '--include').split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--exclude') {
      out.exclude.push(...consumeArg(argv, i++, '--exclude').split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}"`);
    } else {
      out.targets.push(arg);
    }
  }

  return out;
}

function handleInit(argv: string[]): number {
  let targetDir = process.cwd();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') {
      targetDir = path.resolve(consumeArg(argv, i++, '--dir'));
    }
  }

  const configPath = path.join(targetDir, '.slopgate.json');
  const scarsPath = getDefaultScarsPath(targetDir);

  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
  }
  if (!fs.existsSync(scarsPath)) {
    const starterScar: ScarRule = {
      id: 'SCAR-DEMO-01',
      title: 'Disallow importing left-pad',
      severity: 'medium',
      kind: 'ast-import',
      pattern: 'left-pad',
      languages: ['ts', 'js'],
      ticket: 'SAMPLE-001',
      fixHint: 'Use native String.prototype.padStart() instead of importing left-pad.',
      antiExample: 'import leftPad from "left-pad";',
      goodExample: 'const padded = value.padStart(4, "0");',
    };
    saveProjectScars(scarsPath, [starterScar]);
  }

  console.log(`Initialized slopgate config at ${configPath} and scar ledger at ${scarsPath}`);
  return 0;
}

function handleScarList(rest: string[], rootDir: string): number {
  const scarsPathIdx = rest.indexOf('--scars');
  const explicitPath = scarsPathIdx !== -1 ? rest[scarsPathIdx + 1] : undefined;
  const scars = loadScars(rootDir, loadConfig(rootDir), explicitPath);
  console.log(rest.includes('--json') ? JSON.stringify(scars, null, 2) : formatScarsList(scars));
  return 0;
}

function handleScarValidate(rest: string[], rootDir: string): number {
  const scarsPathIdx = rest.indexOf('--scars');
  const explicitPath = scarsPathIdx !== -1 ? rest[scarsPathIdx + 1] : undefined;
  const scars = loadScars(rootDir, loadConfig(rootDir), explicitPath);
  const results = validateScars(scars);
  if (rest.includes('--json')) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const r of results) {
      console.log(`${r.valid ? '[OK]' : '[FAIL]'} ${r.id}${r.error ? `: ${r.error}` : ''}`);
    }
  }
  return results.every((r) => r.valid) ? 0 : 1;
}

function handleScarAdd(rest: string[], rootDir: string): number {
  let scarsPath = getDefaultScarsPath(rootDir);
  let id = '';
  let title = '';
  let severity: Severity = 'high';
  let kind: ScarKind = 'regex';
  let pattern = '';
  let fixHint = 'Avoid repeating this regressed pattern.';
  let ticket: string | undefined;
  let languages: string[] | undefined;

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--scars') scarsPath = path.resolve(consumeArg(rest, i++, a));
    else if (a === '--id') id = consumeArg(rest, i++, a);
    else if (a === '--title') title = consumeArg(rest, i++, a);
    else if (a === '--severity') severity = consumeArg(rest, i++, a) as Severity;
    else if (a === '--kind') kind = consumeArg(rest, i++, a) as ScarKind;
    else if (a === '--pattern') pattern = consumeArg(rest, i++, a);
    else if (a === '--fix') fixHint = consumeArg(rest, i++, a);
    else if (a === '--ticket') ticket = consumeArg(rest, i++, a);
    else if (a === '--languages') {
      languages = consumeArg(rest, i++, a).split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      throw new Error(`Unknown scar add flag "${a}"`);
    }
  }

  if (!id || !title || !pattern) {
    throw new Error('`scar add` requires --id, --title, and --pattern');
  }
  if (!VALID_SEVERITIES.has(severity)) {
    throw new Error(`Invalid severity "${severity}"`);
  }
  if (!VALID_SCAR_KINDS.has(kind)) {
    throw new Error(`Invalid kind "${kind}"`);
  }

  const scar: ScarRule = { id, title, severity, kind, pattern, fixHint, ticket, languages };
  const [check] = validateScars([scar]);
  if (!check.valid) {
    throw new Error(`Invalid scar rule: ${check.error}`);
  }
  addScarToLedger(scarsPath, scar);
  console.log(`Added scar ${id} to ${scarsPath}`);
  return 0;
}

function handleScarCommand(argv: string[]): number {
  const sub = argv[0] ?? 'list';
  const rest = argv.slice(1);
  const rootDir = process.cwd();

  if (sub === 'list') return handleScarList(rest, rootDir);
  if (sub === 'validate') return handleScarValidate(rest, rootDir);
  if (sub === 'add') return handleScarAdd(rest, rootDir);
  throw new Error(`Unknown scar subcommand "${sub}". Expected list, add, or validate.`);
}

function handleFix(argv: string[]): number {
  const apply = argv.includes('--apply');
  const asJson = argv.includes('--json');
  const targets: string[] = [];
  let rulesFilter: Set<string> | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply' || a === '--dry-run' || a === '--json') continue;
    if (a === '--rules') {
      rulesFilter = new Set(consumeArg(argv, i++, '--rules').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown fix flag "${a}"`);
    } else {
      targets.push(a);
    }
  }

  const rootDir = process.cwd();
  const report = runScan({ targets, rootDir });
  const summary = applyFixes(rootDir, report.findings, {
    dryRun: !apply,
    allowedRules: rulesFilter,
  });

  console.log(asJson ? JSON.stringify(summary, null, 2) : formatFixSummary(summary));
  return 0;
}

function handleBaseline(argv: string[]): number {
  let outFile = path.join(process.cwd(), '.slopgate', 'baseline.json');
  const targets: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') {
      outFile = path.resolve(consumeArg(argv, i++, '--out'));
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown baseline flag "${a}"`);
    } else {
      targets.push(a);
    }
  }

  const report = runScan({ targets, rootDir: process.cwd() });
  const baseline = saveBaseline(outFile, report.findings);
  console.log(`Saved baseline with ${baseline.entries.length} finding(s) to ${outFile}`);
  return 0;
}

export function runCli(argv: string[]): number {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    printHelp();
    return 0;
  }
  if (argv.includes('-v') || argv.includes('--version')) {
    console.log(SLOPGATE_VERSION);
    return 0;
  }

  const first = argv[0];
  if (first === 'rules') {
    console.log(formatRulesList());
    return 0;
  }
  if (first === 'init') return handleInit(argv.slice(1));
  if (first === 'scar') return handleScarCommand(argv.slice(1));
  if (first === 'fix') return handleFix(argv.slice(1));
  if (first === 'baseline') return handleBaseline(argv.slice(1));

  const parsed = parseScanArgs(first === 'scan' ? argv.slice(1) : argv);
  const report = runScan({
    targets: parsed.targets,
    rootDir: process.cwd(),
    configPath: parsed.configPath,
    scarsPath: parsed.scarsPath,
    baselinePath: parsed.baselinePath,
    diffBase: parsed.diffBase,
    staged: parsed.staged,
    failOn: parsed.failOn,
    minScore: parsed.minScore,
    include: parsed.include,
    exclude: parsed.exclude,
    enableClones: parsed.enableClones,
    enableComments: parsed.enableComments,
    enableScars: parsed.enableScars,
  });

  if (parsed.format === 'json') console.log(formatJsonReport(report));
  else if (parsed.format === 'markdown') console.log(formatMarkdownReport(report));
  else if (parsed.format === 'sarif') console.log(formatSarifReport(report));
  else console.log(formatTextReport(report, { color: !parsed.noColor }));

  return report.passed ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('cli.js')) {
  try {
    process.exit(runCli(process.argv.slice(2)));
  } catch (err) {
    console.error(`slopgate error: ${(err as Error).message}`);
    process.exit(2);
  }
}
