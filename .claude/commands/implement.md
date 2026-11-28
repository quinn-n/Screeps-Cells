---
description: Implement an already-approved bot plan with parallel tracks and per-track review loops, run a simplify pass, then the simulation tester, the four-reviewer board, fixes, and an optional private-server pass.
argument-hint: <plan file path or description of the approved plan>
---

Execute the approved plan: **$ARGUMENTS**

1. **Read the plan's Parallelization plan** (execution batches + per-task `Owns` sets). If it's absent, derive batches from dependencies and file ownership: two tasks may share a batch only if they're independent and file-disjoint, and neither touches a serialization point (`src/main.ts`, the Memory augmentation `src/types.d.ts`, `package.json` + `package-lock.json`, `test/setup/*`, `biome.json`, `tsconfig*.json`, `vitest.config.ts`, `scripts/screeps.mjs`). If everything is interdependent, run a single sequential batch.
2. **Per batch, in order:** launch **one `implementer` per independent task in parallel** (multiple Task calls in one turn), each scoped to its `Owns` files. For each track run the **implement↔review loop**:
   - `implementer` writes code + the Vitest tests the plan specifies and gets `nice -n 10 npm run check` green.
   - `quality-reviewer` returns **APPROVED** or **CHANGES REQUESTED** (Must-fix list). Tracks touching `scripts/`, `.claude/`, CI, credentials or the network also go through `security-reviewer`.
   - On CHANGES REQUESTED, the same `implementer` addresses them with a change log; re-review. Loop until APPROVED (cap ~3 rounds, then surface the disagreement to me).
   - When all tracks in the batch are APPROVED, integrate (serialize the shared touch-points), run `nice -n 10 npm run check`, then start the next batch.
2b. **Simplify pass**: after the last batch integrates green, run **one** `code-refactorer` in pipeline mode over the feature's whole diff. Give it the list of changed files, the implementers' **Deferred refactors** lists, and any simplicity/duplication/dead-code Should-fix items from the track reviews.
   - It keeps behavior and the bot's contract unchanged (the `loop` export, the Memory shape, flat module names, `global.*` console helpers, no cost-proxy regression) and `nice -n 10 npm run check` green. It never migrates architecture.
   - If it changed anything, loop its diff through `quality-reviewer` until **APPROVED** (cap ~3 rounds). Revert any change that can't win approval rather than escalating.
   - "Nothing worth simplifying" is a valid result. Report what it changed and what it deferred in the step 6 summary.
3. `simulation-tester`: build the real `dist/`, run unit + smoke (and the sim tier when the plan tags `sim` and the `headless-simulation` probe says ready), and map every acceptance criterion to its evidence in a `## Simulation pass result` block. Coverage gaps go to `test-engineer` (or the owning `implementer`), then re-test; they never become user items.
4. In parallel: `security-reviewer`, `cpu-performance-reviewer`, `game-mechanics-reviewer` (with its `SERVER-TEST:` and `Certified diff:` lines) and a final `quality-reviewer` pass, each with a verdict. Loop any CHANGES REQUESTED back through `implementer` until APPROVED; re-run `simulation-tester` after. Any later code change voids the `SERVER-TEST:` certification.
5. Route remaining defects to `bug-fixer` (loop through `quality-reviewer` until APPROVED, plus `game-mechanics-reviewer` when the fix touches engine objects or Memory).
5b. **Private-server pass (offered, conditional)**: exactly as `/feature` step 8 and the `private-server-testing` skill. Probe the default target from Project specifics with `node scripts/screeps.mjs probe --server <ss3 server name>`. If it's ready and a **fresh** `SERVER-TEST: SAFE` covers the current diff, ⏸ ask me (target, isolation, tier cap, scratch branch and `--create`, N, the active branch to restore). On yes, delegate to `private-server-tester` with the target, N, gate-green confirmation, the SAFE certification and my approval, plus the `test/server/<slug>.json` assertion file on a `disposable` target. Otherwise record why it didn't run (retryable or terminal). Defects go back through step 5, then at most one re-pass.
6. **Summary**: parallel tracks, review rounds per track, the simplify pass, results per gate step, the sim tier, the private-server tier per target (or why not), new npm deps/scripts, the Memory migration and CPU budget as built, and follow-ups. Close with a `## User Test Plan` section built exactly as in `/feature` step 9: always present, derived from what the simulation-tester didn't mark passing and its "Could not verify from here" list, narrowed by what each private-server tier licensed, with no credentials, hosts or ports.

Give a one-paragraph status at each batch/loop. Stop and ask on any blocker or a loop that won't converge.

Run the heavy commands at low OS priority locally, e.g. `nice -n 10 npm run check`. Never in CI, never swallowing the exit code. See the `low-priority-execution` skill.
