---
description: Run the gate and the full review board (quality, security, CPU performance, game mechanics) on the current diff or a given range, and consolidate the verdicts. Makes no edits.
argument-hint: "[diff range, e.g. master..HEAD; default: the working tree vs HEAD]"
---

Review the changes in **$ARGUMENTS** (default: `git diff HEAD`, i.e. staged + unstaged). Give every reviewer the same range.

1. Run the gate once and report it per step: `nice -n 10 npm run check` (lint, typecheck, build, test, cycles). A red step is a Must-fix.
2. Run these **in parallel**, each returning a verdict:
   - `quality-reviewer`: correctness, TS conventions (`declare` engine fields, `override`, no stray `any`/`!`, `import type`), flat `./` imports, no Node/DOM in `src/`, lodash 3.10 only, test quality and mock fidelity, simplicity.
   - `security-reviewer`: `npm audit signatures` (blocking) and `npm audit --audit-level=high` (advisory), then credentials, the `scripts/screeps.mjs` endpoint allow-list, the official-server path, hooks/settings not weakened, untrusted strings never reaching `console.logUnsafe`, supply chain, CI, PR bodies and artifacts.
   - `cpu-performance-reviewer`: per-tick cost (memoized `find`, heap-cached terrain/CostMatrix, pathing options, Memory size and growth, per-tick allocation, intent cost, logging, bucket throttling) against the design's CPU budget.
   - `game-mechanics-reviewer`: rules and constants, return codes, intent conflicts, `spawnCreep` semantics, id-less spawn stubs, never caching game objects, reset/respawn resilience, feature detection, Memory-migration safety, and the architecture challenge. It also emits `SERVER-TEST: SAFE | UNSAFE — <reason>` and its `Certified diff:` line.
3. Consolidate into one prioritized list (**Must fix**, **Should fix**, **Nits**) with file:line and a concrete fix, noting which reviewer flagged each. Show each verdict and the `SERVER-TEST:` certification (and the diff it covers).

Don't change code unless I ask. If I do, route the fixes through `implementer` (or `bug-fixer` for defects) and re-review to APPROVED.

Run the heavy commands at low OS priority locally, e.g. `nice -n 10 npm run check`. Never in CI, never swallowing the exit code. See the `low-priority-execution` skill.
