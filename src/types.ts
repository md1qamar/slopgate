export type Severity = 'critical' | 'high' | 'medium' | 'low';

export type Category =
  | 'type-escape'
  | 'silent-failure'
  | 'stub'
  | 'comment-bloat'
  | 'dead-code'
  | 'duplication'
  | 'complexity'
  | 'scar';

export type Confidence = 'high' | 'medium';

export interface FixEdit {
  start: number;
  end: number;
  replacement: string;
  description: string;
}

export interface Finding {
  ruleId: string;
  title: string;
  category: Category;
  severity: Severity;
  confidence: Confidence;
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  message: string;
  snippet?: string;
  fixHint: string;
  fingerprint: string;
  ticket?: string;
  fix?: FixEdit;
}

export interface RuleDefinition {
  id: string;
  title: string;
  category: Category;
  defaultSeverity: Severity;
  autoFixable: boolean;
  description: string;
  fixHint: string;
}

export type ScarKind = 'regex' | 'literal' | 'ast-call' | 'ast-import' | 'ast-member';

export interface ScarRule {
  id: string;
  title: string;
  severity: Severity;
  kind: ScarKind;
  pattern: string;
  flags?: string;
  languages?: string[];
  excludeTests?: boolean;
  codeOnly?: boolean;
  ticket?: string;
  regressionTest?: string;
  fixHint: string;
  antiExample?: string;
  goodExample?: string;
  builtIn?: boolean;
}

export interface FunctionFingerprint {
  file: string;
  name: string;
  line: number;
  endLine: number;
  statementCount: number;
  tokens: string[];
}

export interface FileAnalysisResult {
  findings: Finding[];
  functions: FunctionFingerprint[];
  nonEmptyLines: number;
}

export interface SlopConfig {
  ignore: string[];
  disabledRules: string[];
  severityOverrides: Record<string, Severity>;
  failOn: Severity | 'none';
  minScore: number;
  maxFunctionLines: number;
  maxNestingDepth: number;
  cloneMinTokens: number;
  cloneThreshold: number;
  disableBuiltInScars: boolean;
  includeTests: boolean;
}

export interface BaselineEntry {
  fingerprint: string;
  ruleId: string;
  file: string;
  line: number;
  message: string;
}

export interface BaselineFile {
  version: 1;
  generatedAt: string;
  entries: BaselineEntry[];
}

export interface ScanOptions {
  targets: string[];
  rootDir?: string;
  configPath?: string;
  scarsPath?: string;
  baselinePath?: string;
  diffBase?: string;
  staged?: boolean;
  failOn?: Severity | 'none';
  minScore?: number;
  include?: string[];
  exclude?: string[];
  enableClones?: boolean;
  enableComments?: boolean;
  enableScars?: boolean;
}

export interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface ScanReport {
  version: string;
  rootDir: string;
  mode: 'full' | 'diff' | 'staged';
  diffBase?: string;
  passed: boolean;
  score: number;
  slopDensity: number;
  filesScanned: number;
  totalLines: number;
  failOn: Severity | 'none';
  minScore: number;
  counts: SeverityCounts;
  baselineFiltered: number;
  baselineResolved: number;
  suppressedCount: number;
  scarsEvaluated: number;
  durationMs: number;
  findings: Finding[];
}

export interface FixFileResult {
  file: string;
  editsApplied: number;
  diff: string;
  rulesFixed: string[];
}

export interface FixSummary {
  dryRun: boolean;
  filesModified: number;
  totalEdits: number;
  files: FixFileResult[];
}
