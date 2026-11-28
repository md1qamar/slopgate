---
name: slopgate
description: Audit TypeScript, JavaScript, and Python diffs for AI code slop, silent failures, structural clones, and past regression scars before committing or opening PRs. Use when reviewing coding-agent output, enforcing diff quality gates, safely cleaning dead imports/debuggers, or recording zero-repeat-regression scars.
---

# slopgate Workflow

Run `slopgate` as a deterministic, zero-LLM quality gate before committing changes or merging coding-agent patches.

## 1. Gate Uncommitted or Branch Diffs

Scope findings strictly to modified/added hunks in your working tree or branch diff while still analyzing full file ASTs for unused imports and cross-function clones:

```bash
npx slopgate scan --diff main --fail-on high
```

For staged pre-commit checks or machine-readable output:

```bash
npx slopgate scan --staged --json
```

## 2. Clean Provably Safe Slop Deterministically

Preview unified diffs for safe AST-verified fixes (unused imports, `debugger` statements, and obvious-restatement comments):

```bash
npx slopgate fix --dry-run
npx slopgate fix --apply
```

## 3. Record Zero-Repeat-Regression Scars

Whenever a bug escapes review, encode it as a deterministic scar in `.slopgate/scars.json` so neither humans nor coding agents repeat the same class of mistake:

```bash
npx slopgate scar add \
  --id SCAR-AUTH-01 \
  --title "Ban Math.random() for auth tokens" \
  --severity high \
  --kind ast-member \
  --pattern "Math.random" \
  --ticket INC-42 \
  --fix "Use node:crypto randomBytes() or randomUUID()."
npx slopgate scar validate
```

## 4. Ratchet Legacy Codebases

Capture existing debt once, then fail CI only on newly introduced slop or regressions:

```bash
npx slopgate baseline --out .slopgate/baseline.json
npx slopgate scan --baseline .slopgate/baseline.json --sarif > slopgate.sarif
```

## Exit Codes

- `0`: Cleanliness score >= `--min-score` and zero findings at or above `--fail-on`.
- `1`: Gate failed (findings at/above `--fail-on`, score below `--min-score`, or scar validation failure).
- `2`: Invalid CLI flags, missing target/baseline file, or git diff error.
