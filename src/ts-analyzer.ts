import ts from 'typescript';
import {
  isObviousRestatementComment,
  isTrivialDocstringRestatement,
} from './comment-heuristics.js';
import { computeFingerprint, isTestFile } from './config.js';
import { getRuleDefinition } from './rules.js';
import type {
  FileAnalysisResult,
  Finding,
  FixEdit,
  FunctionFingerprint,
  ScarRule,
  SlopConfig,
} from './types.js';

const DEBUG_PROBE_LITERAL = /^(?:here|test|testing|debug|dbg|asdf|foo|bar|baz|tmp|temp|check|ok|1|2|3|[-=]{3,})$/i;
const STUB_ERROR_REGEX = /\b(not[\s_-]*implemented|unimplemented|todo|stub|placeholder)\b/i;
const MARKER_REGEX = /\b(TODO|FIXME|XXX|HACK|PLACEHOLDER|WIP)\b/;
const CRYPTO_CONTEXT_REGEX = /(token|secret|password|passwd|apiKey|api_key|nonce|session|auth|salt|csrf|bearer|signature)/i;

interface ImportBinding {
  name: string;
  specifierNode: ts.Node;
  declaration: ts.ImportDeclaration;
  isDefault: boolean;
  isNamespace: boolean;
}

interface AnalyzerCtx {
  sourceFile: ts.SourceFile;
  relFile: string;
  content: string;
  lines: string[];
  config: SlopConfig;
  enableComments: boolean;
  findings: Finding[];
  functions: FunctionFingerprint[];
}

function getLineBounds(content: string, offset: number): { lineStart: number; lineEndWithBreak: number } {
  let lineStart = content.lastIndexOf('\n', Math.max(0, offset - 1));
  lineStart = lineStart === -1 ? 0 : lineStart + 1;
  let lineEnd = content.indexOf('\n', offset);
  lineEnd = lineEnd === -1 ? content.length : lineEnd + 1;
  return { lineStart, lineEndWithBreak: lineEnd };
}

function getScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function makeFinding(
  sourceFile: ts.SourceFile,
  relFile: string,
  ruleId: string,
  pos: number,
  end: number,
  message: string,
  snippet?: string,
  fix?: FixEdit
): Finding {
  const startLoc = sourceFile.getLineAndCharacterOfPosition(pos);
  const endLoc = sourceFile.getLineAndCharacterOfPosition(Math.max(pos, end));
  const def = getRuleDefinition(ruleId);
  const cleanSnippet = (snippet ?? sourceFile.text.slice(pos, Math.min(end, pos + 140)))
    .replace(/\s+/g, ' ')
    .trim();

  return {
    ruleId,
    title: def?.title ?? ruleId,
    category: def?.category ?? 'dead-code',
    severity: def?.defaultSeverity ?? 'medium',
    confidence: 'high',
    file: relFile,
    line: startLoc.line + 1,
    column: startLoc.character + 1,
    endLine: endLoc.line + 1,
    endColumn: endLoc.character + 1,
    message,
    snippet: cleanSnippet,
    fixHint: def?.fixHint ?? 'Refactor to follow project standards.',
    fingerprint: computeFingerprint(ruleId, relFile, cleanSnippet || message),
    fix,
  };
}

function getCalleeName(expr: ts.LeftHandSideExpression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return `${getCalleeName(expr.expression)}.${expr.name.text}`;
  return '';
}

function isConsoleLogLike(stmt: ts.Statement): boolean {
  if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) return false;
  return /^console\.(log|warn|error|info|debug)$/.test(getCalleeName(stmt.expression.expression));
}

function isSimpleFallbackExpression(expr: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expr)) return isSimpleFallbackExpression(expr.expression);
  return (
    expr.kind === ts.SyntaxKind.NullKeyword ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(expr) && expr.text === 'undefined') ||
    ts.isNumericLiteral(expr) ||
    ts.isStringLiteral(expr) ||
    (ts.isArrayLiteralExpression(expr) && expr.elements.length === 0) ||
    (ts.isObjectLiteralExpression(expr) && expr.properties.length === 0)
  );
}

function isSimpleFallbackReturn(stmt: ts.Statement): boolean {
  if (!ts.isReturnStatement(stmt)) return false;
  return !stmt.expression || isSimpleFallbackExpression(stmt.expression);
}

function extractStringLiteralValue(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function isInsideTestCall(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isCallExpression(current)) {
      const callee = getCalleeName(current.expression);
      if (/^(describe|it|test|beforeEach|afterEach|beforeAll|afterAll)(\.|$)/.test(callee)) return true;
    }
    current = current.parent;
  }
  return false;
}

function isInlineCallbackArg(node: ts.ArrowFunction | ts.FunctionExpression): boolean {
  const p = node.parent;
  return (
    ts.isCallExpression(p) ||
    ts.isNewExpression(p) ||
    ts.isParameter(p) ||
    ts.isPropertyAssignment(p) ||
    ts.isBinaryExpression(p)
  );
}

function getFunctionName(
  node: ts.FunctionDeclaration | ts.MethodDeclaration | ts.FunctionExpression | ts.ArrowFunction
): string {
  if ('name' in node && node.name && ts.isIdentifier(node.name)) return node.name.text;
  const p = node.parent;
  if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (ts.isPropertyDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  return '<anonymous>';
}

function getEnclosingSymbolName(node: ts.Node): string {
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if ((ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur) || ts.isPropertyAssignment(cur)) && cur.name && ts.isIdentifier(cur.name)) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return '';
}

const PRESERVED_METHODS = new Set([
  'length', 'push', 'pop', 'shift', 'unshift', 'map', 'filter', 'reduce', 'forEach',
  'some', 'every', 'find', 'sort', 'slice', 'splice', 'join', 'split', 'trim',
  'toLowerCase', 'toUpperCase', 'includes', 'indexOf', 'startsWith', 'endsWith',
  'get', 'set', 'has', 'add', 'delete', 'keys', 'values', 'entries',
]);

function extractCanonicalTokens(block: ts.Block): { tokens: string[]; statementCount: number } {
  const tokens: string[] = [];
  const varMap = new Map<string, string>();
  let nextVarIdx = 0;

  const normId = (name: string): string => {
    let mapped = varMap.get(name);
    if (!mapped) {
      mapped = `$v${nextVarIdx++}`;
      varMap.set(name, mapped);
    }
    return mapped;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const p = node.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.name === node) {
        tokens.push(PRESERVED_METHODS.has(node.text) ? `.${node.text}` : '.$prop');
      } else {
        tokens.push(normId(node.text));
      }
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) { tokens.push('$STR'); return; }
    if (ts.isNumericLiteral(node)) { tokens.push('$NUM'); return; }
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) { tokens.push('$BOOL'); return; }
    if (ts.isBinaryExpression(node)) tokens.push(`BIN:${ts.SyntaxKind[node.operatorToken.kind]}`);
    else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) tokens.push(`UN:${ts.SyntaxKind[node.operator]}`);
    else tokens.push(ts.SyntaxKind[node.kind]);
    ts.forEachChild(node, visit);
  };

  ts.forEachChild(block, visit);
  return { tokens, statementCount: block.statements.length };
}

function normalizeAstText(node: ts.Node, sourceFile: ts.SourceFile): string {
  return node.getText(sourceFile).replace(/\s+/g, ' ').trim();
}

function measureMaxNesting(root: ts.Node): number {
  let maxDepth = 0;
  const walk = (n: ts.Node, depth: number): void => {
    if (n !== root && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n))) {
      return;
    }
    const isElseIf = ts.isIfStatement(n) && ts.isIfStatement(n.parent) && n.parent.elseStatement === n;
    const addsNesting =
      (ts.isIfStatement(n) && !isElseIf) ||
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isSwitchStatement(n) ||
      ts.isTryStatement(n);
    const nextDepth = addsNesting ? depth + 1 : depth;
    if (nextDepth > maxDepth) maxDepth = nextDepth;
    ts.forEachChild(n, (child) => walk(child, nextDepth));
  };
  ts.forEachChild(root, (child) => walk(child, 0));
  return maxDepth;
}

function collectAllComments(sourceFile: ts.SourceFile): ts.CommentRange[] {
  const seen = new Set<string>();
  const ranges: ts.CommentRange[] = [];
  const text = sourceFile.text;

  const addRanges = (list: ts.CommentRange[] | undefined): void => {
    if (!list) return;
    for (const r of list) {
      const key = `${r.pos}:${r.end}`;
      if (!seen.has(key)) {
        seen.add(key);
        ranges.push(r);
      }
    }
  };

  const walkTokens = (node: ts.Node): void => {
    addRanges(ts.getLeadingCommentRanges(text, node.pos));
    addRanges(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(sourceFile)) walkTokens(child);
  };
  walkTokens(sourceFile);
  return ranges.sort((a, b) => a.pos - b.pos);
}

function buildPartialSpecifierFix(sourceFile: ts.SourceFile, b: ImportBinding): FixEdit | undefined {
  if (b.isDefault || b.isNamespace || !ts.isImportSpecifier(b.specifierNode)) return undefined;
  const elements = b.specifierNode.parent.elements;
  const idx = elements.indexOf(b.specifierNode);
  if (idx === -1 || elements.length <= 1) return undefined;

  if (idx < elements.length - 1) {
    return {
      start: b.specifierNode.getStart(sourceFile),
      end: elements[idx + 1].getStart(sourceFile),
      replacement: '',
      description: `Remove unused named import "${b.name}"`,
    };
  }
  return {
    start: elements[idx - 1].getEnd(),
    end: b.specifierNode.getEnd(),
    replacement: '',
    description: `Remove unused named import "${b.name}"`,
  };
}

function collectImportBindings(clause: ts.ImportClause, decl: ts.ImportDeclaration, out: ImportBinding[]): void {
  if (clause.name) {
    out.push({ name: clause.name.text, specifierNode: clause.name, declaration: decl, isDefault: true, isNamespace: false });
  }
  if (!clause.namedBindings) return;
  if (ts.isNamespaceImport(clause.namedBindings)) {
    out.push({ name: clause.namedBindings.name.text, specifierNode: clause.namedBindings.name, declaration: decl, isDefault: false, isNamespace: true });
    return;
  }
  for (const elem of clause.namedBindings.elements) {
    out.push({ name: elem.name.text, specifierNode: elem, declaration: decl, isDefault: false, isNamespace: false });
  }
}

function analyzeUnusedImports(ctx: AnalyzerCtx): void {
  const bindings: ImportBinding[] = [];
  const usedIdentifiers = new Set<string>();
  let hasJsx = false;

  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (node.importClause) collectImportBindings(node.importClause, node, bindings);
      return;
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) hasJsx = true;
    if (ts.isIdentifier(node)) usedIdentifiers.add(node.text);
    ts.forEachChild(node, collect);
  };
  ts.forEachChild(ctx.sourceFile, collect);

  const byDecl = new Map<ts.ImportDeclaration, ImportBinding[]>();
  for (const b of bindings) {
    if (hasJsx && b.name === 'React') continue;
    const list = byDecl.get(b.declaration) ?? [];
    list.push(b);
    byDecl.set(b.declaration, list);
  }

  for (const [decl, group] of byDecl) {
    const unused = group.filter((b) => !usedIdentifiers.has(b.name));
    if (unused.length === 0) continue;

    if (unused.length === group.length) {
      const startBounds = getLineBounds(ctx.content, decl.getStart(ctx.sourceFile));
      const endBounds = getLineBounds(ctx.content, decl.getEnd());
      const wholeFix: FixEdit = {
        start: startBounds.lineStart,
        end: endBounds.lineEndWithBreak,
        replacement: '',
        description: `Remove unused import (${unused.map((u) => u.name).join(', ')})`,
      };
      unused.forEach((b, idx) => {
        ctx.findings.push(
          makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-040', b.specifierNode.getStart(ctx.sourceFile), b.specifierNode.getEnd(), `Imported symbol "${b.name}" is never used`, decl.getText(ctx.sourceFile), idx === 0 ? wholeFix : undefined)
        );
      });
      continue;
    }

    for (const b of unused) {
      ctx.findings.push(
        makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-040', b.specifierNode.getStart(ctx.sourceFile), b.specifierNode.getEnd(), `Imported symbol "${b.name}" is never used`, b.specifierNode.getText(ctx.sourceFile), buildPartialSpecifierFix(ctx.sourceFile, b))
      );
    }
  }
}

function inspectSingleLineComment(ctx: AnalyzerCtx, comment: ts.CommentRange, raw: string): void {
  const body = raw.replace(/^\/\//, '').trim();
  const commentLine = ctx.sourceFile.getLineAndCharacterOfPosition(comment.pos).line + 1;

  if (/^@ts-ignore\b|^@ts-nocheck\b/i.test(body)) {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-002', comment.pos, comment.end, `Compiler suppression "${body.split(/\s+/)[0]}" hides type errors`, raw));
  } else if (/^@ts-expect-error\b/i.test(body)) {
    const reason = body.replace(/^@ts-expect-error\b[:\s-]*/i, '').trim();
    if (reason.length < 12) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-002', comment.pos, comment.end, '`@ts-expect-error` requires an explicit reason (>= 12 chars)', raw));
    }
  }

  if (/^eslint-disable(?:-next-line|-line)?\s*$/i.test(body)) {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-004', comment.pos, comment.end, 'Blanket `eslint-disable` without specific rule names', raw));
  }

  const marker = MARKER_REGEX.exec(body);
  if (marker) {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-021', comment.pos, comment.end, `Unresolved ${marker[1]} comment left in code`, raw));
  }

  if (!ctx.enableComments || commentLine >= ctx.lines.length) return;
  const bounds = getLineBounds(ctx.content, comment.pos);
  if (ctx.content.slice(bounds.lineStart, comment.pos).trim().length !== 0) return;

  const nextLine = ctx.lines[commentLine];
  if (nextLine && !/^\s*(?:\/\/|\/\*)/.test(nextLine) && isObviousRestatementComment(body, nextLine)) {
    const fix: FixEdit = {
      start: bounds.lineStart,
      end: bounds.lineEndWithBreak,
      replacement: '',
      description: `Remove obvious-restatement comment: "${body}"`,
    };
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-030', comment.pos, comment.end, `Comment merely restates the next line: "${body}"`, raw, fix));
  }
}

function analyzeComments(ctx: AnalyzerCtx): void {
  for (const comment of collectAllComments(ctx.sourceFile)) {
    const raw = ctx.content.slice(comment.pos, comment.end);
    if (comment.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
      inspectSingleLineComment(ctx, comment, raw);
      continue;
    }
    const marker = MARKER_REGEX.exec(raw);
    if (marker) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-021', comment.pos, comment.end, `Unresolved ${marker[1]} comment left in block comment`, raw.slice(0, 120)));
    }
    if (/\/\*\s*eslint-disable\s*\*\//i.test(raw)) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-004', comment.pos, comment.end, 'Blanket `/* eslint-disable */` without rule names', raw));
    }
  }
}

function inspectCallExpression(ctx: AnalyzerCtx, node: ts.CallExpression): void {
  const callee = getCalleeName(node.expression);
  if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch' && node.arguments.length >= 1) {
    const cb = node.arguments[0];
    if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
      if (ts.isBlock(cb.body) && cb.body.statements.length === 0) {
        ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-012', node.getStart(ctx.sourceFile), node.getEnd(), 'Promise `.catch(() => {})` silently ignores asynchronous errors', node.getText(ctx.sourceFile)));
      } else if (
        (ts.isBlock(cb.body) && cb.body.statements.length === 1 && isSimpleFallbackReturn(cb.body.statements[0])) ||
        (!ts.isBlock(cb.body) && isSimpleFallbackExpression(cb.body))
      ) {
        ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-012', node.getStart(ctx.sourceFile), node.getEnd(), 'Promise `.catch()` silently collapses errors to a fallback literal', node.getText(ctx.sourceFile)));
      }
    }
  }

  if (callee === 'console.debug') {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-033', node.getStart(ctx.sourceFile), node.getEnd(), 'Debug `console.debug()` call left in code', node.getText(ctx.sourceFile)));
  } else if (callee === 'console.log' && node.arguments.length >= 1) {
    const firstArg = extractStringLiteralValue(node.arguments[0]);
    if (firstArg !== null && DEBUG_PROBE_LITERAL.test(firstArg.trim())) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-033', node.getStart(ctx.sourceFile), node.getEnd(), `Temporary debug probe \`console.log(${JSON.stringify(firstArg)})\` left in code`, node.getText(ctx.sourceFile)));
    }
  }
}

function inspectIfAndBinary(ctx: AnalyzerCtx, node: ts.Node): void {
  if (ts.isIfStatement(node)) {
    if (node.elseStatement && !ts.isIfStatement(node.elseStatement)) {
      const thenNorm = normalizeAstText(node.thenStatement, ctx.sourceFile);
      const elseNorm = normalizeAstText(node.elseStatement, ctx.sourceFile);
      if (thenNorm.length > 2 && thenNorm === elseNorm) {
        ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-042', node.getStart(ctx.sourceFile), node.getEnd(), '`if` and `else` branches are identical', node.expression.getText(ctx.sourceFile)));
      }
    }
    if (!(ts.isIfStatement(node.parent) && node.parent.elseStatement === node)) {
      const seenConds = new Set<string>();
      let cur: ts.IfStatement | undefined = node;
      while (cur) {
        const cond = normalizeAstText(cur.expression, ctx.sourceFile);
        if (seenConds.has(cond)) {
          ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-042', cur.expression.getStart(ctx.sourceFile), cur.expression.getEnd(), `Duplicate condition "${cond}" in \`else if\` branch`, cur.expression.getText(ctx.sourceFile)));
        }
        seenConds.add(cond);
        cur = cur.elseStatement && ts.isIfStatement(cur.elseStatement) ? cur.elseStatement : undefined;
      }
    }
  }

  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const lhs = normalizeAstText(node.left, ctx.sourceFile);
    const rhs = normalizeAstText(node.right, ctx.sourceFile);
    if (lhs.length > 0 && lhs === rhs) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-042', node.getStart(ctx.sourceFile), node.getEnd(), `Redundant self-assignment "${lhs} = ${rhs}"`, node.getText(ctx.sourceFile)));
    }
  }
}

function inspectFunctionNode(
  ctx: AnalyzerCtx,
  node: ts.FunctionDeclaration | ts.MethodDeclaration | ts.FunctionExpression | ts.ArrowFunction
): void {
  const body = node.body;
  if (!body || !ts.isBlock(body)) return;

  const fnName = getFunctionName(node);
  const startLine = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart(ctx.sourceFile)).line + 1;
  const endLine = ctx.sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  const lineSpan = endLine - startLine + 1;
  const isAbstract = ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
  const inTest = isInsideTestCall(node);

  if (body.statements.length === 0 && !isAbstract && !inTest && !((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && isInlineCallbackArg(node))) {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-022', node.getStart(ctx.sourceFile), node.getEnd(), `Function "${fnName}" has an empty body`, node.getText(ctx.sourceFile).slice(0, 120)));
  }

  if (ctx.enableComments && fnName !== '<anonymous>') {
    for (const doc of ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc)) {
      const docText = doc.getText(ctx.sourceFile);
      const paramNames = node.parameters.map((p) => p.name.getText(ctx.sourceFile));
      if (isTrivialDocstringRestatement(docText, fnName, paramNames)) {
        ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-031', doc.getStart(ctx.sourceFile), doc.getEnd(), `JSDoc for "${fnName}" merely restates identifier names`, docText.slice(0, 120)));
      }
    }
  }

  const maxNesting = measureMaxNesting(body);
  if (!inTest && maxNesting >= ctx.config.maxNestingDepth) {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-043', node.getStart(ctx.sourceFile), node.getEnd(), `Function "${fnName}" reaches nesting depth ${maxNesting} (limit ${ctx.config.maxNestingDepth - 1})`, `${fnName} (depth=${maxNesting}, lines=${lineSpan})`));
  } else if (!inTest && lineSpan > ctx.config.maxFunctionLines) {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-043', node.getStart(ctx.sourceFile), node.getEnd(), `Function "${fnName}" spans ${lineSpan} lines (limit ${ctx.config.maxFunctionLines})`, `${fnName} (${lineSpan} lines)`));
  }

  if (body.statements.length >= 2) {
    const { tokens, statementCount } = extractCanonicalTokens(body);
    if (tokens.length >= ctx.config.cloneMinTokens) {
      ctx.functions.push({ file: ctx.relFile, name: fnName, line: startLine, endLine, statementCount, tokens });
    }
  }
}

function inspectBlockUnreachable(ctx: AnalyzerCtx, statements: ts.NodeArray<ts.Statement>): void {
  let terminated = false;
  for (const stmt of statements) {
    if (terminated) {
      if (ts.isFunctionDeclaration(stmt)) continue;
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-041', stmt.getStart(ctx.sourceFile), stmt.getEnd(), 'Unreachable statement after unconditional control-flow exit', stmt.getText(ctx.sourceFile)));
      break;
    }
    if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt) || ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt)) {
      terminated = true;
    }
  }
}

function inspectAstNode(ctx: AnalyzerCtx, node: ts.Node): void {
  if (node.kind === ts.SyntaxKind.AnyKeyword) {
    const isCast = ts.isAsExpression(node.parent) || ts.isTypeAssertionExpression(node.parent);
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-001', node.getStart(ctx.sourceFile), node.getEnd(), isCast ? 'Unsafe cast to `any` bypasses type checking' : 'Explicit `any` type annotation disables type safety', node.parent.getText(ctx.sourceFile)));
  } else if (ts.isNonNullExpression(node)) {
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-003', node.getStart(ctx.sourceFile), node.getEnd(), 'Non-null assertion `!` can cause runtime null/undefined dereference', node.getText(ctx.sourceFile)));
  } else if (ts.isCatchClause(node)) {
    const stmts = node.block.statements;
    if (stmts.length === 0) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-010', node.getStart(ctx.sourceFile), node.getEnd(), 'Empty `catch` block silently swallows runtime errors', node.getText(ctx.sourceFile)));
    } else if (stmts.length <= 2 && stmts.every((s) => isConsoleLogLike(s) || isSimpleFallbackReturn(s))) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-011', node.getStart(ctx.sourceFile), node.getEnd(), 'Catch block only logs or returns a bare fallback literal without propagating error context', node.getText(ctx.sourceFile)));
    }
  } else if (ts.isCallExpression(node)) {
    inspectCallExpression(ctx, node);
  } else if (ts.isThrowStatement(node) && node.expression) {
    const msg =
      extractStringLiteralValue(node.expression) ??
      ((ts.isNewExpression(node.expression) || ts.isCallExpression(node.expression)) && node.expression.arguments?.[0]
        ? extractStringLiteralValue(node.expression.arguments[0])
        : null);
    if (msg !== null && STUB_ERROR_REGEX.test(msg)) {
      ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-020', node.getStart(ctx.sourceFile), node.getEnd(), `Unimplemented stub error thrown: "${msg}"`, node.getText(ctx.sourceFile)));
    }
  } else if (node.kind === ts.SyntaxKind.DebuggerStatement) {
    const start = node.getStart(ctx.sourceFile);
    const bounds = getLineBounds(ctx.content, start);
    const trimmed = ctx.content.slice(bounds.lineStart, bounds.lineEndWithBreak).trim();
    const fix = trimmed === 'debugger;' || trimmed === 'debugger' ? { start: bounds.lineStart, end: bounds.lineEndWithBreak, replacement: '', description: 'Remove debugger statement' } : undefined;
    ctx.findings.push(makeFinding(ctx.sourceFile, ctx.relFile, 'SLOP-032', start, node.getEnd(), '`debugger` statement left in source code', 'debugger;', fix));
  }

  if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) inspectBlockUnreachable(ctx, node.statements);
  if (ts.isIfStatement(node) || ts.isBinaryExpression(node)) inspectIfAndBinary(ctx, node);
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    inspectFunctionNode(ctx, node);
  }
}

export function evaluateAstScarOnTsFile(
  sourceFile: ts.SourceFile,
  relFile: string,
  scar: ScarRule
): Finding[] {
  const findings: Finding[] = [];
  if (scar.excludeTests && isTestFile(relFile)) return findings;
  const targets = scar.pattern.split('|').map((s) => s.trim()).filter(Boolean);
  if (targets.length === 0) return findings;

  const emit = (node: ts.Node, message: string): void => {
    const start = node.getStart(sourceFile);
    const loc = sourceFile.getLineAndCharacterOfPosition(start);
    const endLoc = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
    const snippet = node.getText(sourceFile).replace(/\s+/g, ' ').trim().slice(0, 140);
    findings.push({
      ruleId: scar.id,
      title: scar.title,
      category: 'scar',
      severity: scar.severity,
      confidence: 'high',
      file: relFile,
      line: loc.line + 1,
      column: loc.character + 1,
      endLine: endLoc.line + 1,
      endColumn: endLoc.character + 1,
      message,
      snippet,
      fixHint: scar.fixHint,
      fingerprint: computeFingerprint(scar.id, relFile, snippet),
      ticket: scar.ticket,
    });
  };

  const visit = (node: ts.Node): void => {
    if (scar.kind === 'ast-call' && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
      const callee = getCalleeName(node.expression as ts.LeftHandSideExpression);
      if (targets.includes(callee) || targets.some((t) => callee.endsWith(`.${t}`))) emit(node, `Scar ${scar.id}: prohibited call "${callee}"`);
    } else if (scar.kind === 'ast-import' && ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const mod = node.moduleSpecifier.text;
      if (targets.some((t) => mod === t || mod.startsWith(`${t}/`))) emit(node, `Scar ${scar.id}: prohibited import "${mod}"`);
    } else if (scar.kind === 'ast-member' && ts.isPropertyAccessExpression(node)) {
      const full = getCalleeName(node);
      if (targets.includes(full)) {
        const bounds = getLineBounds(sourceFile.text, node.getStart(sourceFile));
        const lineText = sourceFile.text.slice(bounds.lineStart, bounds.lineEndWithBreak);
        if (scar.id !== 'SCAR-004' || CRYPTO_CONTEXT_REGEX.test(getEnclosingSymbolName(node)) || CRYPTO_CONTEXT_REGEX.test(lineText)) {
          emit(node, `Scar ${scar.id}: prohibited member access "${full}"`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  ts.forEachChild(sourceFile, visit);
  return findings;
}

export function analyzeTsFile(
  absPath: string,
  relFile: string,
  content: string,
  config: SlopConfig,
  options: { enableComments?: boolean } = {}
): FileAnalysisResult {
  const lines = content.split(/\r?\n/);
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0).length;
  if (absPath.toLowerCase().endsWith('.d.ts')) {
    return { findings: [], functions: [], nonEmptyLines };
  }

  const sourceFile = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true, getScriptKind(absPath));
  const ctx: AnalyzerCtx = {
    sourceFile,
    relFile,
    content,
    lines,
    config,
    enableComments: options.enableComments !== false,
    findings: [],
    functions: [],
  };

  analyzeUnusedImports(ctx);
  analyzeComments(ctx);

  const walk = (node: ts.Node): void => {
    inspectAstNode(ctx, node);
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(sourceFile, walk);

  return { findings: ctx.findings, functions: ctx.functions, nonEmptyLines };
}
