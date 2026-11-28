export {
  DEFAULT_CONFIG,
  collectTargetFiles,
  computeFingerprint,
  isTestFile,
  loadBaseline,
  loadConfig,
  parseInlineSuppressions,
  saveBaseline,
} from './config.js';
export { detectStructuralClones } from './clones.js';
export { applyFixes } from './fixer.js';
export {
  formatFixSummary,
  formatJsonReport,
  formatMarkdownReport,
  formatRulesList,
  formatSarifReport,
  formatScarsList,
  formatTextReport,
} from './formatters.js';
export { filterFindingsByDiff, getGitChangedLines, parseUnifiedZeroDiff } from './git.js';
export { analyzePythonFile } from './py-analyzer.js';
export { BUILTIN_SCARS, RULE_CATALOG, SEVERITY_ORDER, getRuleDefinition } from './rules.js';
export { runScan, SLOPGATE_VERSION } from './scanner.js';
export {
  addScarToLedger,
  evaluateScarsOnFile,
  loadScars,
  saveProjectScars,
  validateScars,
} from './scars.js';
export { analyzeTsFile } from './ts-analyzer.js';
export type * from './types.js';
