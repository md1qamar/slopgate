import { isObviousRestatementComment } from './comment-heuristics.js';
import { computeFingerprint } from './config.js';
import { getRuleDefinition } from './rules.js';
import type { FileAnalysisResult, Finding, FixEdit, SlopConfig } from './types.js';

const MARKER_REGEX = /\b(TODO|FIXME|XXX|HACK|PLACEHOLDER|WIP)\b/;
const DEBUG_PRINT_REGEX = /^\s*print\(\s*(['"])(?:here|test|testing|debug|dbg|asdf|foo|bar|1|2|3|[-=]{3,})\1\s*\)/i;
const STUB_RAISE_REGEX = /^\s*raise\s+NotImplementedError\b/;

interface PyScannedLine {
  lineNumber: number;
  startOffset: number;
  endOffsetWithBreak: number;
  raw: string;
  codePart: string;
  commentPart: string | null;
  commentOffset: number;
  indent: number;
  inStringBlock: boolean;
}

interface PyImportRecord {
  symbol: string;
  line: number;
  startOffset: number;
  endOffsetWithBreak: number;
  raw: string;
  wholeLineRemovable: boolean;
}

function tokenizePyLine(
  raw: string,
  offset: number,
  initialTriple: "'''" | '"""' | null
): { codeEnd: number; commentPart: string | null; commentOffset: number; nextTriple: "'''" | '"""' | null } {
  let i = 0;
  let tripleQuote = initialTriple;
  let singleQuote: "'" | '"' | null = null;

  while (i < raw.length) {
    if (tripleQuote) {
      if (raw.startsWith(tripleQuote, i)) {
        tripleQuote = null;
        i += 3;
      } else {
        i += raw[i] === '\\' ? 2 : 1;
      }
      continue;
    }
    if (singleQuote) {
      if (raw[i] === '\\') {
        i += 2;
      } else {
        if (raw[i] === singleQuote) singleQuote = null;
        i += 1;
      }
      continue;
    }
    if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) {
      tripleQuote = raw.slice(i, i + 3) as "'''" | '"""';
      i += 3;
      continue;
    }
    if (raw[i] === '"' || raw[i] === "'") {
      singleQuote = raw[i] as "'" | '"';
      i += 1;
      continue;
    }
    if (raw[i] === '#') {
      return { codeEnd: i, commentPart: raw.slice(i), commentOffset: offset + i, nextTriple: tripleQuote };
    }
    i += 1;
  }

  return { codeEnd: raw.length, commentPart: null, commentOffset: -1, nextTriple: tripleQuote };
}

function scanPythonLines(content: string): PyScannedLine[] {
  const result: PyScannedLine[] = [];
  const rawLines = content.split(/\r?\n/);
  let offset = 0;
  let tripleQuote: "'''" | '"""' | null = null;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx];
    const lineBreakLen =
      content.slice(offset + raw.length, offset + raw.length + 2) === '\r\n'
        ? 2
        : content[offset + raw.length] === '\n'
          ? 1
          : 0;
    const endOffsetWithBreak = offset + raw.length + lineBreakLen;
    const startedInTriple = tripleQuote !== null;
    const tok = tokenizePyLine(raw, offset, tripleQuote);
    tripleQuote = tok.nextTriple;

    result.push({
      lineNumber: idx + 1,
      startOffset: offset,
      endOffsetWithBreak,
      raw,
      codePart: raw.slice(0, tok.codeEnd),
      commentPart: tok.commentPart,
      commentOffset: tok.commentOffset,
      indent: raw.length - raw.trimStart().length,
      inStringBlock: startedInTriple && tripleQuote !== null,
    });
    offset = endOffsetWithBreak;
  }
  return result;
}

function makePyFinding(
  relFile: string,
  ruleId: string,
  line: number,
  column: number,
  message: string,
  snippet: string,
  fix?: FixEdit
): Finding {
  const def = getRuleDefinition(ruleId);
  const cleanSnippet = snippet.replace(/\s+/g, ' ').trim().slice(0, 140);
  return {
    ruleId,
    title: def?.title ?? ruleId,
    category: def?.category ?? 'dead-code',
    severity: def?.defaultSeverity ?? 'medium',
    confidence: 'high',
    file: relFile,
    line,
    column,
    endLine: line,
    endColumn: column + cleanSnippet.length,
    message,
    snippet: cleanSnippet,
    fixHint: def?.fixHint ?? 'Refactor to follow project standards.',
    fingerprint: computeFingerprint(ruleId, relFile, cleanSnippet || message),
    fix,
  };
}

function recordPyImport(
  line: PyScannedLine,
  trimmed: string,
  imports: PyImportRecord[],
  identifierCorpus: string[]
): void {
  const simpleImport = /^import\s+([A-Za-z_][A-Za-z0-9_]*(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?)$/.exec(trimmed);
  if (simpleImport && line.indent === 0) {
    imports.push({
      symbol: simpleImport[2] ?? simpleImport[1],
      line: line.lineNumber,
      startOffset: line.startOffset,
      endOffsetWithBreak: line.endOffsetWithBreak,
      raw: line.raw,
      wholeLineRemovable: true,
    });
    return;
  }

  const fromImport = /^from\s+[A-Za-z0-9_.]+\s+import\s+(.+)$/.exec(trimmed);
  if (fromImport && line.indent === 0 && !fromImport[1].includes('*') && !fromImport[1].includes('(')) {
    const parts = fromImport[1].split(',').map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      const asMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(part);
      const symbol = asMatch ? asMatch[2] : part;
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(symbol)) {
        imports.push({
          symbol,
          line: line.lineNumber,
          startOffset: line.startOffset,
          endOffsetWithBreak: line.endOffsetWithBreak,
          raw: line.raw,
          wholeLineRemovable: parts.length === 1,
        });
      }
    }
    return;
  }

  identifierCorpus.push(line.codePart);
}

function inspectPyExceptAndStub(
  scanned: PyScannedLine[],
  index: number,
  relFile: string,
  findings: Finding[]
): void {
  const line = scanned[index];
  const trimmed = line.codePart.trim();

  if (/^except\s*:$/.test(trimmed)) {
    findings.push(
      makePyFinding(relFile, 'SLOP-013', line.lineNumber, line.indent + 1, 'Bare `except:` catches SystemExit and KeyboardInterrupt silently', line.raw)
    );
  } else if (/^except\b[^:]*:\s*pass\s*$/.test(trimmed)) {
    findings.push(
      makePyFinding(relFile, 'SLOP-013', line.lineNumber, line.indent + 1, '`except ...: pass` silently swallows runtime errors', line.raw)
    );
  } else if (/^except\b[^:]*:$/.test(trimmed)) {
    const nextCode = scanned.slice(index + 1).find((l) => l.codePart.trim().length > 0);
    if (nextCode && nextCode.indent > line.indent && nextCode.codePart.trim() === 'pass') {
      findings.push(
        makePyFinding(relFile, 'SLOP-013', line.lineNumber, line.indent + 1, '`except` block only executes `pass`, silently discarding errors', `${trimmed} / pass`)
      );
    }
  }

  const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
  if (!defMatch) return;

  const bodyLines: PyScannedLine[] = [];
  for (let j = index + 1; j < scanned.length; j++) {
    const sub = scanned[j];
    if (sub.codePart.trim().length === 0) continue;
    if (sub.indent <= line.indent) break;
    bodyLines.push(sub);
    if (bodyLines.length > 2) break;
  }
  const onlyPass = bodyLines.length === 1 && (bodyLines[0].codePart.trim() === 'pass' || bodyLines[0].codePart.trim() === '...');
  const prevLine = index > 0 ? scanned[index - 1].codePart.trim() : '';
  if (onlyPass && !/@abstractmethod\b|@overload\b/.test(prevLine)) {
    findings.push(
      makePyFinding(relFile, 'SLOP-022', line.lineNumber, line.indent + 1, `Function "${defMatch[1]}" has a stub \`pass\`/\`...\` body`, line.raw)
    );
  }
}

function inspectPyControlAndDebug(
  scanned: PyScannedLine[],
  index: number,
  relFile: string,
  config: SlopConfig,
  findings: Finding[]
): void {
  const line = scanned[index];
  const code = line.codePart;
  const trimmed = code.trim();

  if (STUB_RAISE_REGEX.test(code)) {
    findings.push(makePyFinding(relFile, 'SLOP-020', line.lineNumber, line.indent + 1, 'Stub raises `NotImplementedError`', line.raw));
  }

  if (/\b(?:breakpoint|pdb\.set_trace|ipdb\.set_trace)\(\s*\)/.test(code)) {
    const fix: FixEdit | undefined = /^\s*(?:breakpoint|pdb\.set_trace|ipdb\.set_trace)\(\s*\)\s*$/.test(code)
      ? { start: line.startOffset, end: line.endOffsetWithBreak, replacement: '', description: 'Remove Python debugger call' }
      : undefined;
    findings.push(makePyFinding(relFile, 'SLOP-032', line.lineNumber, line.indent + 1, 'Interactive debugger call left in Python code', line.raw, fix));
  }

  if (DEBUG_PRINT_REGEX.test(code)) {
    findings.push(makePyFinding(relFile, 'SLOP-033', line.lineNumber, line.indent + 1, 'Temporary debug `print()` probe left in Python code', line.raw));
  }

  if (/^(?:return\b|raise\b)/.test(trimmed)) {
    const nextCode = scanned.slice(index + 1).find((l) => l.codePart.trim().length > 0);
    if (
      nextCode &&
      nextCode.indent === line.indent &&
      !/^(?:elif\b|else\b|except\b|finally\b|def\b|class\b|@)/.test(nextCode.codePart.trim())
    ) {
      findings.push(
        makePyFinding(relFile, 'SLOP-041', nextCode.lineNumber, nextCode.indent + 1, 'Unreachable statement after `return`/`raise` at same indentation', nextCode.raw)
      );
    }
  }

  const approxDepth = Math.floor(line.indent / 4);
  if (approxDepth >= config.maxNestingDepth && /^(?:if|for|while|with|try)\b/.test(trimmed)) {
    findings.push(makePyFinding(relFile, 'SLOP-043', line.lineNumber, line.indent + 1, `Deep indentation nesting (~depth ${approxDepth})`, line.raw));
  }
}

function inspectPyComment(
  scanned: PyScannedLine[],
  index: number,
  relFile: string,
  enableComments: boolean,
  findings: Finding[]
): void {
  const line = scanned[index];
  if (!line.commentPart) return;
  const commentBody = line.commentPart.slice(1).trim();
  const col = line.commentOffset - line.startOffset + 1;

  if (/^type:\s*ignore\s*$/i.test(commentBody)) {
    findings.push(makePyFinding(relFile, 'SLOP-004', line.lineNumber, col, 'Blanket `# type: ignore` without error code', line.commentPart));
  } else if (/^noqa\s*$/i.test(commentBody)) {
    findings.push(makePyFinding(relFile, 'SLOP-004', line.lineNumber, col, 'Blanket `# noqa` without rule code', line.commentPart));
  }

  const markerMatch = MARKER_REGEX.exec(commentBody);
  if (markerMatch) {
    findings.push(makePyFinding(relFile, 'SLOP-021', line.lineNumber, col, `Unresolved ${markerMatch[1]} comment left in Python code`, line.commentPart));
  }

  if (enableComments && line.codePart.trim().length === 0 && index + 1 < scanned.length) {
    const nextCode = scanned[index + 1].codePart;
    if (nextCode.trim().length > 0 && isObviousRestatementComment(commentBody, nextCode)) {
      const fix: FixEdit = {
        start: line.startOffset,
        end: line.endOffsetWithBreak,
        replacement: '',
        description: `Remove obvious-restatement comment: "${commentBody}"`,
      };
      findings.push(makePyFinding(relFile, 'SLOP-030', line.lineNumber, col, `Comment merely restates the next line: "${commentBody}"`, line.commentPart, fix));
    }
  }
}

export function analyzePythonFile(
  relFile: string,
  content: string,
  config: SlopConfig,
  options: { enableComments?: boolean } = {}
): FileAnalysisResult {
  const scanned = scanPythonLines(content);
  const findings: Finding[] = [];
  const enableComments = options.enableComments !== false;
  const nonEmptyLines = scanned.filter((l) => l.raw.trim().length > 0).length;
  const imports: PyImportRecord[] = [];
  const identifierCorpus: string[] = [];

  for (let i = 0; i < scanned.length; i++) {
    const line = scanned[i];
    const trimmed = line.codePart.trim();
    if (!line.inStringBlock && trimmed.length > 0) {
      recordPyImport(line, trimmed, imports, identifierCorpus);
      inspectPyExceptAndStub(scanned, i, relFile, findings);
      inspectPyControlAndDebug(scanned, i, relFile, config, findings);
    }
    inspectPyComment(scanned, i, relFile, enableComments, findings);
  }

  if (imports.length > 0) {
    const usedWordSet = new Set<string>();
    for (const m of identifierCorpus.join('\n').matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
      usedWordSet.add(m[0]);
    }
    for (const imp of imports) {
      if (usedWordSet.has(imp.symbol)) continue;
      const fix: FixEdit | undefined = imp.wholeLineRemovable
        ? { start: imp.startOffset, end: imp.endOffsetWithBreak, replacement: '', description: `Remove unused Python import "${imp.symbol}"` }
        : undefined;
      findings.push(makePyFinding(relFile, 'SLOP-040', imp.line, 1, `Imported symbol "${imp.symbol}" appears unused`, imp.raw, fix));
    }
  }

  return { findings, functions: [], nonEmptyLines };
}
