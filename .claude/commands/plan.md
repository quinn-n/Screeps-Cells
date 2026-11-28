---
description: Design, plan and fact-check a Screeps bot feature, stopping before implementation so you can review the spec, plan, PR slices, Memory migration and CPU budget.
argument-hint: <feature description>
---

Produce a verified, ready-to-build plan for: **$ARGUMENTS**

1. `bot-designer` → the bot spec: acceptance criteria as observable state, each with its verification-surface tag (`unit | smoke | sim | server:ticked-clean | server:outcome | human`); the per-tick CPU budget; the Memory schema delta (optional fields, initializer/migration, backward tolerance across branches, bounded growth); reset/respawn behavior; handled `ERR_*` codes; server-variant APIs to feature-detect; edge cases. ⏸ Present it and wait for approval or edits. Decide here any architecture (O3) or error-policy (O1) question it flags that Project specifics don't already answer.
2. `implementation-planner` → the step-by-step plan: approach; dependency and npm-script changes (`npm install -D`, never a hand-edited lockfile); per-task `Owns` sets and a Parallelization plan of execution batches (serialization points in their own batches); **PR slices** (or `Single PR — <reason>`, see the `stacked-prs` skill); the test plan (including `test/server/<slug>.json` for any `server:outcome` criteria); **Memory migration & CPU budget**; rollout and risk; and every `[VERIFY]` assumption grouped into verification clusters.
3. Fan out `fact-checker`s: one per verification cluster, in parallel (multiple Task calls in one turn), each given only its cluster's items. They check installed files first (`@types/screeps`, `@screeps/common/lib/constants.js`, `npm ls`, `<bin> --help`), then current docs and engine source, and never contact the game server. For anything refuted, loop back to `implementation-planner` to revise, then re-check only the affected items, until the plan rests only on confirmed facts.
4. Present the final spec, plan, test plan, parallelization plan, PR slices, Memory migration, CPU budget and the merged fact-check report (✅/❌/⚠ per item with its source). Do NOT implement; stop here for my review. `/implement` builds it once approved.

Give a one-paragraph status after each step. Stop and ask on any blocker.
