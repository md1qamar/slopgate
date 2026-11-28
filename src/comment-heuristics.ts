const RATIONALE_HINT_REGEX =
  /\b(because|since|why|note|warning|caution|invariant|workaround|hack|perf|performance|security|race|edge[\s-]?case|avoid|prevent|otherwise|must|never|always|unless|ensure|fallback|legacy|compat|bug|issue|assume|assumption|order|deterministic)\b|https?:\/\/|slopgate-ignore|@ts-|eslint-|#\s*(?:type|noqa|pragma)/i;

const BANNER_REGEX = /^[\s=\-*#~_]+$|^step\s+\d+\b|^\d+[.)]\s+/i;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'to', 'for', 'of', 'in', 'on', 'by', 'from', 'with',
  'into', 'through', 'over', 'across', 'via', 'using', 'and', 'or', 'is',
  'are', 'was', 'were', 'be', 'this', 'that', 'these', 'those', 'each',
  'all', 'any', 'new', 'current', 'next', 'given', 'now', 'here', 'then',
  'only', 'just', 'simply', 'helper', 'variable', 'const', 'let', 'var',
  'function', 'method', 'class',
]);

const VERB_SYNONYMS: Array<{ regex: RegExp; cues: string[] }> = [
  { regex: /\+\+/, cues: ['increment', 'increments', 'inc', 'increase', 'add', 'bump'] },
  { regex: /--/, cues: ['decrement', 'decrements', 'dec', 'decrease', 'subtract'] },
  { regex: /^\s*return\b/, cues: ['return', 'returns'] },
  { regex: /^\s*(?:import|from)\b/, cues: ['import', 'imports', 'load', 'require'] },
  { regex: /^\s*export\b/, cues: ['export', 'exports'] },
  { regex: /^\s*(?:for|while)\b/, cues: ['loop', 'loops', 'iterate', 'iterates', 'traverse'] },
  { regex: /^\s*if\b/, cues: ['check', 'checks', 'verify', 'if', 'whether', 'guard', 'validate'] },
  { regex: /^\s*(?:throw|raise)\b/, cues: ['throw', 'throws', 'raise', 'raises', 'error', 'fail'] },
  { regex: /===\s*0|\.length\s*===?\s*0|not\s+\w+|!\w+/, cues: ['empty', 'missing', 'none', 'null', 'zero'] },
  {
    regex: /=\s*(?:0|''|""|false|null|undefined|\[\]|\{\}|new\s+(?:Map|Set|Array)|dict\(\)|list\(\)|set\(\))/,
    cues: ['init', 'initialize', 'initializes', 'create', 'creates', 'empty', 'declare', 'define', 'set'],
  },
  { regex: /\.(?:push|append|add)\(/, cues: ['push', 'append', 'add', 'adds', 'insert'] },
  { regex: /\.(?:filter|map|reduce|sort|find)\(/, cues: ['filter', 'map', 'reduce', 'sort', 'find'] },
  { regex: /\b(?:console\.log|print)\(/, cues: ['log', 'logs', 'print', 'prints', 'output'] },
  { regex: /\bJSON\.parse\(/, cues: ['parse', 'parses', 'json', 'decode'] },
  { regex: /\bJSON\.stringify\(/, cues: ['serialize', 'stringify', 'json', 'encode'] },
];

export function splitIdentifierWords(text: string): string[] {
  const spaced = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_./\\-]+/g, ' ');
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
}

/**
 * Determines whether a single-line comment merely narrates the immediately following line
 * instead of explaining intent, invariants, or edge cases.
 */
export function isObviousRestatementComment(commentBody: string, nextCodeLine: string): boolean {
  const cleanComment = commentBody.trim();
  const cleanCode = nextCodeLine.trim();

  if (!cleanComment || !cleanCode) return false;
  if (cleanComment.length > 90) return false;
  if (BANNER_REGEX.test(cleanComment)) return false;
  if (RATIONALE_HINT_REGEX.test(cleanComment)) return false;
  if (/\b(TODO|FIXME|XXX|HACK|PLACEHOLDER|WIP)\b/i.test(cleanComment)) return false;
  if (/[?;!]/.test(cleanComment)) return false;

  const rawWords = splitIdentifierWords(cleanComment);
  if (rawWords.length < 2 || rawWords.length > 9) return false;

  const contentWords = rawWords.filter((w) => !STOP_WORDS.has(w));
  if (contentWords.length < 2) return false;

  const codeTokens = new Set<string>(splitIdentifierWords(cleanCode));
  for (const entry of VERB_SYNONYMS) {
    if (entry.regex.test(cleanCode)) {
      for (const cue of entry.cues) {
        codeTokens.add(cue);
      }
    }
  }

  let matched = 0;
  for (const word of contentWords) {
    if (codeTokens.has(word)) {
      matched++;
      continue;
    }
    // Allow simple plural/singular matches (item vs items)
    if (word.endsWith('s') && codeTokens.has(word.slice(0, -1))) {
      matched++;
      continue;
    }
    if (codeTokens.has(`${word}s`)) {
      matched++;
    }
  }

  const ratio = matched / contentWords.length;
  return ratio >= 0.75 && matched >= 2;
}

/**
 * Checks whether a JSDoc / docstring comment merely splits the target symbol and parameter names.
 */
export function isTrivialDocstringRestatement(
  docText: string,
  symbolName: string,
  paramNames: string[]
): boolean {
  const lines = docText
    .replace(/^\/\*\*|\*\/$/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\*\s?/, '').trim())
    .filter(Boolean);

  if (lines.length === 0 || lines.length > 6) return false;
  const joined = lines.join(' ');
  if (RATIONALE_HINT_REGEX.test(joined)) return false;

  const knownTokens = new Set<string>([
    ...splitIdentifierWords(symbolName),
    ...paramNames.flatMap((p) => splitIdentifierWords(p)),
    'get', 'gets', 'set', 'sets', 'return', 'returns', 'create', 'creates',
    'update', 'updates', 'delete', 'deletes', 'fetch', 'fetches', 'check',
    'checks', 'param', 'returns', 'id', 'value', 'object', 'string', 'number',
  ]);

  const docTokens = splitIdentifierWords(
    joined.replace(/@param\s+\w+/g, '').replace(/@returns?/g, '')
  ).filter((w) => !STOP_WORDS.has(w));

  if (docTokens.length < 2 || docTokens.length > 14) return false;

  let novel = 0;
  for (const tok of docTokens) {
    if (!knownTokens.has(tok)) {
      novel++;
    }
  }

  return novel === 0;
}
