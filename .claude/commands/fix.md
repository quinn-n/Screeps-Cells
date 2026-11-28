---
description: Diagnose and fix a bot bug with a regression test (unit fixture, multi-tick loop, or smoke scenario) proving the fix, reviewed to APPROVED, with an optional private-server re-check.
argument-hint: <bug description / repro / console error / failing test>
---

Fix this bug: **$ARGUMENTS**

1. Delegate to `bug-fixer`. It reproduces the bug as a failing test (a unit test with fixtures and a multi-tick loop, or a smoke scenario for load-order/`require` problems), finds the root cause, writes the regression test, fixes minimally, and proves it with the now-passing test plus `nice -n 10 npm run check`. Memory compatibility must be preserved: an old shape still loads, and the live branch still works after a `/server-test` restore.
2. **Review loop.** `quality-reviewer` reviews the fix → **APPROVED** or **CHANGES REQUESTED**. On CHANGES REQUESTED the same `bug-fixer` addresses the Must-fix items with a change log; re-review. Cap ~3 rounds, then ⏸ surface the disagreement to me.
   - If the fix touches engine objects (creeps, rooms, structures, spawning, intents) or Memory, run `game-mechanics-reviewer` in the same loop. Its `SERVER-TEST:` line decides whether a `/server-test` is possible.
   - If it touches `scripts/`, `.claude/`, CI, credentials or the network, run `security-reviewer` in the same loop.
3. Confirm `nice -n 10 npm run check` is green after the last round.
4. Report symptom → root cause → fix → regression-test evidence, the review rounds, and any Memory-compatibility note. Then offer `/server-test` (I run it; it's human-invoked) if `game-mechanics-reviewer` certified `SERVER-TEST: SAFE` and the bug was visible on the server.

Give a one-paragraph status after each round. Stop and ask on any blocker or a surprise (a refuted engine assumption, a fix that would change the `loop` export or Memory shape beyond the bug).

Run the heavy commands at low OS priority locally, e.g. `nice -n 10 npm run check`. Never in CI, never swallowing the exit code. See the `low-priority-execution` skill.
