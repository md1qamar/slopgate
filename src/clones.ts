import { computeFingerprint } from './config.js';
import { getRuleDefinition } from './rules.js';
import type { Finding, FunctionFingerprint, SlopConfig } from './types.js';

const SHINGLE_SIZE = 5;

function buildShingles(tokens: string[]): Set<string> {
  const shingles = new Set<string>();
  if (tokens.length < SHINGLE_SIZE) return shingles;
  for (let i = 0; i <= tokens.length - SHINGLE_SIZE; i++) {
    shingles.add(tokens.slice(i, i + SHINGLE_SIZE).join('|'));
  }
  return shingles;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Detects structural AST clones across functions using normalized 5-gram token shingles.
 */
export function detectStructuralClones(
  functions: FunctionFingerprint[],
  config: SlopConfig
): Finding[] {
  const findings: Finding[] = [];
  if (functions.length < 2) return findings;

  const prepared = functions
    .filter((fn) => fn.tokens.length >= config.cloneMinTokens)
    .map((fn) => ({
      fn,
      shingles: buildShingles(fn.tokens),
    }))
    .filter((item) => item.shingles.size >= 8);

  const def = getRuleDefinition('SLOP-050');
  const reportedPairs = new Set<string>();

  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const left = prepared[i];
      const right = prepared[j];

      // Avoid comparing overlapping nested/outer functions in the same line range.
      if (
        left.fn.file === right.fn.file &&
        left.fn.line <= right.fn.endLine &&
        right.fn.line <= left.fn.endLine
      ) {
        continue;
      }

      // Quick length-ratio filter before computing set Jaccard similarity.
      const lenRatio =
        Math.min(left.fn.tokens.length, right.fn.tokens.length) /
        Math.max(left.fn.tokens.length, right.fn.tokens.length);
      if (lenRatio < 0.6) continue;

      const sim = jaccardSimilarity(left.shingles, right.shingles);
      if (sim < config.cloneThreshold) continue;

      const pairKey = `${left.fn.file}:${left.fn.line}<->${right.fn.file}:${right.fn.line}`;
      if (reportedPairs.has(pairKey)) continue;
      reportedPairs.add(pairKey);

      const pct = Math.round(sim * 100);
      const snippet = `${left.fn.name} (${left.fn.file}:${left.fn.line}) ~ ${right.fn.name} (${right.fn.file}:${right.fn.line})`;
      findings.push({
        ruleId: 'SLOP-050',
        title: def?.title ?? 'Structural AST clone across functions',
        category: 'duplication',
        severity: def?.defaultSeverity ?? 'medium',
        confidence: sim >= 0.92 ? 'high' : 'medium',
        file: right.fn.file,
        line: right.fn.line,
        column: 1,
        endLine: right.fn.endLine,
        endColumn: 1,
        message: `Function "${right.fn.name}" is ${pct}% structurally identical to "${left.fn.name}" at ${left.fn.file}:${left.fn.line}`,
        snippet,
        fixHint: def?.fixHint ?? 'Extract a shared parameterized helper function.',
        fingerprint: computeFingerprint('SLOP-050', right.fn.file, `${left.fn.name}:${right.fn.name}:${left.fn.tokens.length}`),
      });
    }
  }

  return findings;
}
