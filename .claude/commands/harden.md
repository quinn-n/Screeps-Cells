---
description: Improve existing bot code without changing behavior. Backfills tests, surfaces security, CPU and game-mechanics issues, refactors, and routes logic fixes to the implementer or bug-fixer.
argument-hint: "[file/area to harden; default: the current diff/changed files]"
---

Harden the target: **$ARGUMENTS** (default: the current diff/changed files).

Run in order. Each step starts from a green `nice -n 10 npm run check` baseline; if the baseline is red, stop and offer `/fix` first.
1. `test-engineer`: backfill meaningful tests so refactors are safe. That means fixture builders, fast-check properties, a Memory snapshot tripwire, a return-code matrix, `vi.resetModules()` global-reset tests and cost-proxy assertions. It edits `test/**` only and reports any `src/` seam it needs as a coordination item.
2. `security-reviewer`, `cpu-performance-reviewer` and `game-mechanics-reviewer` surface issues (in parallel, read-only), each with a verdict.
3. `code-refactorer`: improve readability and structure with the gate green before and after. It keeps the `loop` export, the Memory shape, flat module names, `global.*` helpers and the cost proxies unchanged, and never migrates architecture (an O3 migration is a `/plan` feature). Its diff loops through `quality-reviewer` until **APPROVED** (cap ~3 rounds); revert what can't win approval.
4. Route the step 2 findings that change logic to `implementer` (improvements) or `bug-fixer` (defects), each looping with `quality-reviewer` (plus the reviewer that raised it) until APPROVED.
5. Re-run `nice -n 10 npm run check` and summarize: tests added, issues found and fixed, refactors, verdicts, and what was left out of scope (with the reason).

Give a one-paragraph status after each step. Stop and ask on any blocker or a loop that won't converge.

Run the heavy commands at low OS priority locally, e.g. `nice -n 10 npm run check`. Never in CI, never swallowing the exit code. See the `low-priority-execution` skill.
