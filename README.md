# slopgate

![slopgate — AST Slop Detector & Regression Scar Gate](./docs/images/hero-banner.jpg)

**Zero-LLM AST slop detector, structural clone finder, diff-aware quality gate, and zero-repeat-regression scar ledger for developers and coding agents.**

100% local execution. No API keys required. Backed by the TypeScript Compiler AST parser and a string-aware Python structural lexer.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Agent Skills Standard](https://img.shields.io/badge/Agent_Skills-SKILL.md-black.svg)](./SKILL.md)
[![SARIF 2.1.0](https://img.shields.io/badge/SARIF-2.1.0-38bdf8.svg)](#ci--coding-agent-integration)
[![Zero-LLM AST](https://img.shields.io/badge/AST-TypeScript_%2B_Python-a78bfa.svg)](#architecture)

---

## Why slopgate?

AI coding agents ship features quickly, yet routinely introduce subtle structural regressions that pass unit tests and slip into PRs:

1. **Silent failure masking** — empty `catch (e) {}` blocks, swallow-only handlers returning `null`, `.catch(() => {})`, and Python bare `except:` / `pass`.
2. **Type-safety & lint escapes** — `as any`, `: any`, unjustified `@ts-ignore`, blanket `eslint-disable`, `# type: ignore`, and unsafe `!` assertions.
3. **Copy-paste AST duplication & stubs** — duplicated functions with renamed identifiers, `NotImplementedError` / `"not implemented"` placeholders, dead imports, unreachable code, and obvious-restatement comments (`// Increment counter` above `counter++`).
4. **Repeat regressions** — teams fix a bug once, only for an agent or contributor to reintroduce the exact same anti-pattern weeks later because it was never encoded into an automated **Scar Ledger**.

`slopgate` solves all four deterministically in milliseconds—no LLM calls, no regex-in-string false positives, and safe AST-verified fixes.

![slopgate Deterministic Verification Pipeline](./docs/images/slopgate-pipeline.svg)

---

## Quick Start

```bash
git clone https://github.com/md1qamar/slopgate.git
cd slopgate
npm install
npm run build
```

Run `slopgate` against a directory, file, or git diff:

```bash
node dist/cli.js scan demo --no-color
```

![slopgate Verified CLI Runs: Clean Codebase vs. Sloppy Agent Patch](./docs/images/terminal-showcase.svg)

<details>
<summary>Verified CLI output: Sloppy agent sample (FAIL 35/100)</summary>

```text
slopgate v0.1.0 :: FAIL (score 35/100, density 70/100 LOC)
Scope: full scan | Files: 1 (10 LOC) | Scars: 5 | Time: 72ms
Counts: critical=1, high=2, medium=3, low=1 | failOn=high, minScore=0

[CRITICAL] SLOP-010 demo/auth.ts:8:5
  Empty `catch` block silently swallows runtime errors
  > catch (err) {}
  fix: Handle the error explicitly, rethrow with context, or add `// slopgate-ignore SLOP-010: <reason>` if truly benign.
[HIGH] SLOP-001 demo/auth.ts:3:32
  Explicit `any` type annotation disables type safety
  > raw: any
  fix: Replace `any` with `unknown` + runtime narrowing, a generic parameter, or an explicit interface.
[HIGH] SCAR-004 demo/auth.ts:7:28
  Scar SCAR-004: prohibited member access "Math.random"
  > Math.random
  fix: Use `node:crypto` (`randomBytes` / `randomUUID` / `randomInt`) for tokens, IDs, nonces, or secrets.
[MEDIUM] SLOP-040 demo/auth.ts:1:10 [auto-fixable]
  Imported symbol "readFileSync" is never used
  > import { readFileSync, writeFileSync } from 'node:fs';
  fix: Remove unused import bindings to eliminate dead bundle weight and stale dependencies.
[MEDIUM] SLOP-040 demo/auth.ts:1:24
  Imported symbol "writeFileSync" is never used
  > import { readFileSync, writeFileSync } from 'node:fs';
  fix: Remove unused import bindings to eliminate dead bundle weight and stale dependencies.
[MEDIUM] SLOP-032 demo/auth.ts:9:3 [auto-fixable]
  `debugger` statement left in source code
  > debugger;
  fix: Remove the interactive debugger statement.
[LOW] SLOP-030 demo/auth.ts:6:5 [auto-fixable]
  Comment merely restates the next line: "Return parsed token"
  > // Return parsed token
  fix: Delete redundant narration or rewrite the comment to explain invariants, edge cases, or trade-offs.
```

</details>

Preview and apply provably safe deterministic fixes (`SLOP-030`, `SLOP-032`, `SLOP-040`) back-to-front with post-edit syntax validation:

```bash
node dist/cli.js fix demo --dry-run
node dist/cli.js fix demo --apply
```

<details>
<summary>Verified dry-run diff output &amp; self-check on slopgate src/ (PASS 100/100)</summary>

```text
slopgate fix (DRY-RUN): 3 edits across 1 file(s)

File: demo/auth.ts (3 edit(s): SLOP-040, SLOP-032, SLOP-030)
--- a/demo/auth.ts
+++ b/demo/auth.ts
@@ -1,1 +1,0 @@
-import { readFileSync, writeFileSync } from 'node:fs';
@@ -6,1 +5,0 @@
-    // Return parsed token
@@ -9,1 +7,0 @@
-  debugger;
```

Self-check on `slopgate` itself (`node dist/cli.js scan src --fail-on low --no-color`):

```text
slopgate v0.1.0 :: PASS (score 100/100, density 0/100 LOC)
Scope: full scan | Files: 14 (3072 LOC) | Scars: 5 | Time: 586ms
Counts: critical=0, high=0, medium=0, low=0 | failOn=low, minScore=0

No slop or regression scar findings detected.
```

</details>

---

## Core Workflows

![slopgate Zero-Repeat-Regression Loop: Scar Ledger & Diff Ratchet](./docs/images/scar-ratchet-flow.svg)

### 1. Diff-Aware PR & Pre-Commit Gating

Analyze full file ASTs (for accurate unused-import and clone context) while gating strictly on lines added or modified in git:

```bash
slopgate scan --diff main --fail-on high
slopgate scan --staged --fail-on medium --min-score 85
```

### 2. Zero-Repeat-Regression Scar Ledger

Encode every resolved production incident or repeated agent mistake as a deterministic scar in `.slopgate/scars.json`:

```bash
slopgate init
slopgate scar add \
  --id SCAR-DOM-01 \
  --title "Disallow innerHTML assignment" \
  --severity high \
  --kind regex \
  --pattern "\\.innerHTML\\s*=" \
  --ticket SEC-42 \
  --fix "Use textContent or a sanitized DOM builder."
slopgate scar validate
```

Supported scar kinds: `ast-call`, `ast-import`, `ast-member`, `regex`, and `literal`, plus 5 built-in engineering scars (`SCAR-001`..`SCAR-005`) covering `eval`/`new Function`, interpolated shell commands, Python `subprocess(..., shell=True)`, weak `Math.random()` in auth contexts, and broken `NaN`/`typeof` checks.

### 3. Legacy Baseline Ratcheting & Inline Suppressions

Adopt `slopgate` incrementally on existing repositories without blocking on historical findings:

```bash
slopgate baseline --out .slopgate/baseline.json
slopgate scan --baseline .slopgate/baseline.json
```

Inline suppressions require a mandatory reason (`// slopgate-ignore SLOP-010: missing optional socket is benign`); bare suppressions without an explanation are ignored.

### 4. CI & Coding-Agent Integration

- **SARIF 2.1.0:** `slopgate scan --sarif > slopgate.sarif` for GitHub Code Scanning.
- **Markdown PR Summary:** `slopgate scan --diff main --markdown`.
- **JSON Output:** `slopgate scan --json` for automated agent pipelines.
- **Agent Skill:** Ships with [SKILL.md](./SKILL.md) following the Agent Skills open standard.

```yaml
- name: Gate PR diff with slopgate
  run: npx slopgate scan --diff origin/main --fail-on high --sarif > slopgate.sarif
```

---

## Rule Summary

| Range | Category | Examples | Auto-Fix |
| --- | --- | --- | --- |
| `SLOP-001`..`004` | Type & Lint Escapes | Explicit `any`, unjustified `@ts-ignore`, postfix `!`, blanket `eslint-disable` / `# type: ignore` | — |
| `SLOP-010`..`013` | Silent Failures | Empty `catch {}`, swallow-only catch, `.catch(() => {})`, bare Python `except:` / `pass` | — |
| `SLOP-020`..`022` | Stubs & Markers | `"not implemented"` / `NotImplementedError`, unresolved marker comments, empty named functions | — |
| `SLOP-030`..`033` | Comment & Debug Noise | Obvious-restatement comments, trivial JSDoc restatements, `debugger`/`breakpoint()`, debug probes | `SLOP-030`, `SLOP-032` |
| `SLOP-040`..`043` | Dead Code & Complexity | Unused imports, unreachable statements, identical `if`/`else` or self-assignments, deep nesting | `SLOP-040` |
| `SLOP-050` | AST Duplication | Structural 5-gram shingle clones across functions with renamed identifiers (`Jaccard >= 0.82`) | — |
| `SCAR-001`..`005` | Built-in Scars | `eval`/`Function`, shell interpolation, `shell=True`, weak auth `Math.random()`, `=== NaN` | — |

Run `slopgate rules` or `slopgate scar list` for the full live catalog.

---

## Architecture

- [`src/ts-analyzer.ts`](./src/ts-analyzer.ts) — TypeScript Compiler AST walker (`ts.createSourceFile`), comment trivia scanner, binding-based unused import detector, complexity metrics, AST scar evaluator, and alpha-renamed structural tokenizer.
- [`src/py-analyzer.ts`](./src/py-analyzer.ts) — String-aware Python line tokenizer and indentation block analyzer.
- [`src/comment-heuristics.ts`](./src/comment-heuristics.ts) — Shared camelCase/snake_case overlap and rationale-keyword filter for obvious-restatement comment detection.
- [`src/clones.ts`](./src/clones.ts) — 5-gram token shingle builder and Jaccard similarity detector across functions.
- [`src/scars.ts`](./src/scars.ts) — `.slopgate/scars.json` ledger manager, TS literal exclusion for `codeOnly` regex scars, and scar self-validator.
- [`src/git.ts`](./src/git.ts) — `git diff --unified=0` hunk parser and line-range filter.
- [`src/fixer.ts`](./src/fixer.ts) — Descending-offset deterministic editor with TypeScript syntax validation safeguard and unified diff generator.
- [`src/scanner.ts`](./src/scanner.ts), [`src/formatters.ts`](./src/formatters.ts), [`src/cli.ts`](./src/cli.ts) — Orchestration, scoring, SARIF/Markdown/JSON/ANSI formatters, and CLI entry point.

---

## Programmatic Usage

```ts
import { runScan, applyFixes } from 'slopgate';

const report = runScan({ targets: ['src'], rootDir: process.cwd(), failOn: 'high' });
if (!report.passed) {
  const preview = applyFixes(process.cwd(), report.findings, { dryRun: true });
  console.log(`Score: ${report.score}/100, auto-fixable edits: ${preview.totalEdits}`);
}
```

---

## License

MIT License — see [LICENSE](./LICENSE). Copyright (c) 2026 md1qamar.
