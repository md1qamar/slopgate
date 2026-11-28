import { RULE_CATALOG } from './rules.js';
import type { FixSummary, Finding, ScanReport, ScarRule, Severity } from './types.js';

interface AnsiPalette {
  reset: string;
  bold: string;
  dim: string;
  red: string;
  yellow: string;
  cyan: string;
  green: string;
  magenta: string;
}

function getPalette(useColor: boolean): AnsiPalette {
  if (!useColor) {
    return { reset: '', bold: '', dim: '', red: '', yellow: '', cyan: '', green: '', magenta: '' };
  }
  return {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m',
    green: '\x1b[32m',
    magenta: '\x1b[35m',
  };
}

function severityBadge(sev: Severity, p: AnsiPalette): string {
  switch (sev) {
    case 'critical':
      return `${p.red}${p.bold}[CRITICAL]${p.reset}`;
    case 'high':
      return `${p.red}[HIGH]${p.reset}`;
    case 'medium':
      return `${p.yellow}[MEDIUM]${p.reset}`;
    case 'low':
      return `${p.cyan}[LOW]${p.reset}`;
  }
}

export function formatTextReport(report: ScanReport, options: { color?: boolean } = {}): string {
  const useColor = options.color !== false && !process.env.NO_COLOR;
  const p = getPalette(useColor);
  const lines: string[] = [];

  const status = report.passed ? `${p.green}${p.bold}PASS${p.reset}` : `${p.red}${p.bold}FAIL${p.reset}`;
  const modeLabel =
    report.mode === 'staged'
      ? 'staged diff'
      : report.mode === 'diff'
        ? `diff (${report.diffBase || 'HEAD'})`
        : 'full scan';

  lines.push(
    `slopgate v${report.version} :: ${status} (score ${report.score}/100, density ${report.slopDensity}/100 LOC)`
  );
  lines.push(
    `Scope: ${modeLabel} | Files: ${report.filesScanned} (${report.totalLines} LOC) | Scars: ${report.scarsEvaluated} | Time: ${report.durationMs}ms`
  );
  lines.push(
    `Counts: critical=${report.counts.critical}, high=${report.counts.high}, medium=${report.counts.medium}, low=${report.counts.low} | failOn=${report.failOn}, minScore=${report.minScore}`
  );

  if (report.baselineFiltered > 0 || report.baselineResolved > 0 || report.suppressedCount > 0) {
    lines.push(
      `Filters: baselineIgnored=${report.baselineFiltered}, baselineResolved=${report.baselineResolved}, inlineSuppressed=${report.suppressedCount}`
    );
  }

  if (report.findings.length === 0) {
    lines.push('');
    lines.push(`${p.green}No slop or regression scar findings detected.${p.reset}`);
    return lines.join('\n');
  }

  lines.push('');
  for (const f of report.findings) {
    const ticketSuffix = f.ticket ? ` (ticket ${f.ticket})` : '';
    const fixTag = f.fix ? ` ${p.magenta}[auto-fixable]${p.reset}` : '';
    lines.push(
      `${severityBadge(f.severity, p)} ${p.bold}${f.ruleId}${p.reset} ${f.file}:${f.line}:${f.column}${ticketSuffix}${fixTag}`
    );
    lines.push(`  ${f.message}`);
    if (f.snippet) {
      lines.push(`  ${p.dim}> ${f.snippet}${p.reset}`);
    }
    lines.push(`  ${p.dim}fix: ${f.fixHint}${p.reset}`);
  }

  return lines.join('\n');
}

export function formatJsonReport(report: ScanReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatMarkdownReport(report: ScanReport): string {
  const lines: string[] = [];
  const badge = report.passed ? 'PASS' : 'FAIL';
  lines.push(`# slopgate Report — ${badge} (${report.score}/100)`);
  lines.push('');
  lines.push(
    `- **Mode:** \`${report.mode}\`${report.diffBase ? ` (\`${report.diffBase}\`)` : ''}`
  );
  lines.push(`- **Files scanned:** ${report.filesScanned} (${report.totalLines} non-empty lines)`);
  lines.push(`- **Slop density:** ${report.slopDensity} findings / 100 LOC`);
  lines.push(
    `- **Counts:** critical=${report.counts.critical}, high=${report.counts.high}, medium=${report.counts.medium}, low=${report.counts.low}`
  );
  lines.push('');

  if (report.findings.length === 0) {
    lines.push('No slop or regression scar findings detected.');
    return lines.join('\n');
  }

  lines.push('| Severity | Rule | Location | Message | Fixable |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const f of report.findings) {
    const msg = f.message.replace(/\|/g, '\\|');
    const loc = `\`${f.file}:${f.line}\``;
    const fixable = f.fix ? 'yes' : 'no';
    lines.push(`| ${f.severity} | \`${f.ruleId}\` | ${loc} | ${msg} | ${fixable} |`);
  }
  return lines.join('\n');
}

function mapSarifLevel(sev: Severity): 'error' | 'warning' | 'note' {
  if (sev === 'critical' || sev === 'high') return 'error';
  if (sev === 'medium') return 'warning';
  return 'note';
}

export function formatSarifReport(report: ScanReport): string {
  const ruleMap = new Map<string, { id: string; name: string; shortDescription: { text: string }; help: { text: string } }>();
  for (const r of RULE_CATALOG) {
    ruleMap.set(r.id, {
      id: r.id,
      name: r.title,
      shortDescription: { text: r.description },
      help: { text: r.fixHint },
    });
  }
  for (const f of report.findings) {
    if (!ruleMap.has(f.ruleId)) {
      ruleMap.set(f.ruleId, {
        id: f.ruleId,
        name: f.title,
        shortDescription: { text: f.title },
        help: { text: f.fixHint },
      });
    }
  }

  const results = report.findings.map((f: Finding) => ({
    ruleId: f.ruleId,
    level: mapSarifLevel(f.severity),
    message: { text: `${f.message}. Fix: ${f.fixHint}` },
    partialFingerprints: { primaryLocationLineHash: f.fingerprint },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: f.file },
          region: {
            startLine: f.line,
            startColumn: f.column,
            endLine: f.endLine ?? f.line,
            endColumn: f.endColumn ?? f.column + 1,
          },
        },
      },
    ],
  }));

  return JSON.stringify(
    {
      $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'slopgate',
              version: report.version,
              informationUri: 'https://github.com/md1qamar/slopgate',
              rules: [...ruleMap.values()],
            },
          },
          results,
        },
      ],
    },
    null,
    2
  );
}

export function formatFixSummary(summary: FixSummary): string {
  const mode = summary.dryRun ? 'DRY-RUN' : 'APPLIED';
  const lines: string[] = [
    `slopgate fix (${mode}): ${summary.totalEdits} edits across ${summary.filesModified} file(s)`,
  ];
  for (const f of summary.files) {
    lines.push('');
    lines.push(`File: ${f.file} (${f.editsApplied} edit(s): ${f.rulesFixed.join(', ')})`);
    lines.push(f.diff);
  }
  return lines.join('\n');
}

export function formatRulesList(): string {
  const lines: string[] = ['Built-in slopgate rules:'];
  for (const r of RULE_CATALOG) {
    const fixTag = r.autoFixable ? ' [auto-fixable]' : '';
    lines.push(`  ${r.id}  [${r.defaultSeverity.padEnd(8)}]  ${r.title}${fixTag}`);
    lines.push(`           ${r.description}`);
  }
  return lines.join('\n');
}

export function formatScarsList(scars: ScarRule[]): string {
  const lines: string[] = [`Loaded ${scars.length} regression scar(s):`];
  for (const s of scars) {
    const origin = s.builtIn ? 'built-in' : 'project';
    const ticket = s.ticket ? ` ticket=${s.ticket}` : '';
    lines.push(`  ${s.id}  [${s.severity.padEnd(8)}] (${origin}, ${s.kind}${ticket})  ${s.title}`);
    lines.push(`           pattern: ${s.pattern}`);
  }
  return lines.join('\n');
}
