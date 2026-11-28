---
description: Run the full bot-feature pipeline (design, plan, fact-check, parallel implement+review loops, simplify, simulation test, review board, fix, conditional private-server pass) for the Screeps feature described in the argument, ending with a User Test Plan.
argument-hint: <feature description>
---

Build the following Screeps bot feature end to end: **$ARGUMENTS**

Orchestrate the specialized subagents in order, pausing for my approval at each ⏸ gate. Do not skip gates. This runs in the current working tree (the main checkout or a worktree); everything builds into this checkout's own `dist/`. **Deploying is never part of this pipeline**: only I run `/deploy`.

1. **Design**: delegate to `bot-designer`. Present the spec:
   - acceptance criteria as observable state, each with its verification-surface tag (`unit | smoke | sim | server:ticked-clean | server:outcome | human`);
   - the per-tick CPU budget;
   - the Memory schema delta (optional fields, initializer/migration, backward tolerance, bounded growth);
   - behavior across a global reset and a fresh respawn;
   - handled `ERR_*` codes and server-variant APIs to feature-detect;
   - edge cases.

   ⏸ Wait for approval or edits. If the designer flags an architecture question (engine-object extension, O3) or the error-isolation policy (O1) and Project specifics don't already record the answer, decide it here.
2. **Plan**: delegate to `implementation-planner` with the approved spec. It must list:
   - dependency and npm-script changes (`npm install -D`, never a hand-edited lockfile; `package.json` and `package-lock.json` travel together);
   - every `[VERIFY]` assumption, grouped into **verification clusters** (typically engine API/constants, toolchain flags/versions, server HTTP API);
   - per-task `Owns` file sets and a **Parallelization plan** of ordered execution batches;
   - **PR slices** (or `Single PR — <reason>`, see the `stacked-prs` skill);
   - the test plan (unit with fixtures, multi-tick, properties, Memory round-trip, cost proxies, smoke additions, sim scenarios if the sim is on, and a `test/server/<slug>.json` outcome-assertion file for any `server:outcome` criteria, per the `private-server-testing` skill);
   - the **Memory migration & CPU budget** section.
3. **Fact-check (fan out)**: the `[VERIFY]` items are independent lookups, so resolve them in parallel. Launch **one `fact-checker` per verification cluster** in a single turn (multiple Task calls), giving each only its cluster's items. They check installed files first (`node_modules/@types/screeps/index.d.ts`, `@screeps/common/lib/constants.js`, `npm ls`, `<bin> --help`), then current docs and engine source; they never contact the game server. If the plan lists no clusters, split the items into disjoint groups yourself, or use one fact-checker for a couple of items. Merge their verdicts into one report.
   - If anything is **refuted**, send the plan back to `implementation-planner` to revise the affected steps, then re-run only the relevant `fact-checker`(s). Repeat until the plan rests only on confirmed facts.
   - ⏸ Present the final plan, test plan, parallelization plan, **PR slices**, Memory migration and CPU budget for approval. The slices decide how the feature is reviewed if it's later opened as PRs: `/features` stacks them when the diff is over the threshold (see the `stacked-prs` skill). Approve or edit them here alongside the batches.
4. **Implement in parallel batches, each track gated by a review loop.** Work through the plan's execution batches **in order**. For each batch:
   - Launch **one `implementer` subagent per independent task in the batch, in parallel** (multiple Task calls in a single turn). Give each implementer only its task(s) and its `Owns` file set, and tell it to stay strictly within that scope.
   - Never put two tasks in one batch if their `Owns` sets overlap or a dependency hasn't completed. The planner's **serialization points** always go in separate batches: `src/main.ts` (loop wiring), the Memory augmentation (`src/types.d.ts`), `package.json` + `package-lock.json`, `test/setup/*`, `biome.json`, `tsconfig*.json`, `vitest.config.ts`, `scripts/screeps.mjs`.
   - **Run an implement↔review loop per track.** Code must *pass* review, not just be written once:
     a. The `implementer` writes code plus the Vitest tests the plan specifies and gets `nice -n 10 npm run check` green.
     b. Delegate that track's diff to `quality-reviewer`, which returns **VERDICT: APPROVED** or **VERDICT: CHANGES REQUESTED** with Must-fix items. If the track touches `scripts/`, `.claude/`, CI or anything credential- or network-related, run `security-reviewer` on it too.
     c. If CHANGES REQUESTED, send the Must-fix list back to the **same** track's `implementer` to address (with a change log), then re-review.
     d. Repeat b–c until **APPROVED**. Cap at ~3 rounds; if not converged, or implementer and reviewer disagree on a Must-fix, ⏸ surface it to me instead of looping further.
   - Review loops for different tracks run concurrently. When every track in the batch is APPROVED, **integrate the batch**: resolve shared touch-points (loop wiring in `main.ts`, the Memory augmentation) serially, run `nice -n 10 npm run check`, and only then start the next batch.
4b. **Simplify pass**: once every batch is integrated and green, delegate to **one** `code-refactorer` in pipeline mode. Use one refactorer, not one per track, because duplication *across* tracks is what this pass is for. Give it:
   - **Scope:** the feature's whole diff, as the list of files the tracks changed. It edits only those files.
   - **Inputs:** the implementers' **Deferred refactors** lists, plus any simplicity, duplication or dead-code **Should-fix** items from the track reviews.
   - **Bar:** behavior and the bot's contract stay unchanged: the `loop` export, the Memory shape (keys and types), flat module names (a rename changes the require graph and the deployed module set), `global.*` console helpers, and no cost-proxy regression. `nice -n 10 npm run check` stays green before and after. It never migrates architecture (that's a feature). **"Nothing worth simplifying"** is a valid result and ends the step.
   - **Review loop:** if it changed anything, run that diff through `quality-reviewer` until **APPROVED**, with the refactorer in the implementer's seat (cap ~3 rounds). If a change can't win approval, revert that change instead of escalating; the pass is optional polish, never a blocker.
   - **Hand-offs:** carry anything it deferred (bugs, contract-changing simplifications) into step 9 as follow-ups.
5. **Simulation test**: delegate to `simulation-tester` on the integrated, simplified feature. It builds the real `dist/`, runs unit + smoke (`nice -n 10 npm test`), runs the headless-sim tier only when the plan tags criteria `sim` and its probe says ready (`headless-simulation` skill), and maps every acceptance criterion to the test that evidences it. It ends with a `## Simulation pass result` block and a "Could not verify from here" list. A criterion with no covering test is a **coverage gap**: route it to `test-engineer` (or back to the `implementer` that owns the code) now, then re-run this step. It never becomes a user item.
6. **Feature-level review board**: run `security-reviewer`, `cpu-performance-reviewer`, `game-mechanics-reviewer` and a final `quality-reviewer` pass on the integrated feature, **in parallel**. Each returns a verdict. `game-mechanics-reviewer` also returns a `SERVER-TEST: SAFE | UNSAFE — <reason>` line and a `Certified diff: <base>..<HEAD>, working tree <clean|dirty>` line; keep both for step 8. For any **CHANGES REQUESTED**, run the same implement↔review loop (route to `implementer`) until that reviewer APPROVES, then re-run `simulation-tester`. A code change after the certification invalidates it: re-run `game-mechanics-reviewer` for a fresh `SERVER-TEST:` line before step 8.
7. **Fix**: route remaining defects from testing to `bug-fixer`; loop its fixes back through `quality-reviewer` until APPROVED (cap ~3, then ⏸), and through `game-mechanics-reviewer` too when a fix touches engine objects or Memory.
8. **Private-server pass (conditional)**. It runs **after** review, on the final code. Follow the `private-server-testing` skill.
   - Resolve the target: the default from CLAUDE.md → Project specifics → `Server-test targets` (a name with an SS3 server name, a scratch branch and an isolation), plus the default tick count N. If Project specifics have no target, or `scripts/screeps.mjs` doesn't exist (setup not merged), record "not run — <reason> (retryable)" and go to step 9.
   - Probe: `node scripts/screeps.mjs probe --server <ss3 server name>`. Parse its JSON fields, never substrings. If the state is not ready, record the state and reason and go on. Never install, start or reset a server, including a user-run `disposable` one.
   - Check the certification: the latest `SERVER-TEST:` line must be **SAFE** and its `Certified diff` must be fresh: `<HEAD>` equals `git rev-parse HEAD` now and the working-tree part matches `git status --porcelain -- src/`. If the diff moved, re-run `game-mechanics-reviewer` first. If **UNSAFE**, record its reason (retryable after a fix) and keep the server items in the user plan.
   - If ready and SAFE: ⏸ show me the target, its isolation and **tier cap** (`shared-colony` → `ticked-clean`; `disposable` → `outcome-asserted`), the scratch branch (and whether it must be created with `--create`), N ticks, and the currently active branch the session will restore. On `shared-colony`, say plainly that the scratch code runs against my real colony, because Memory and game state are per user, not per branch.
   - On yes, delegate to `private-server-tester`, passing all of: the target, N, confirmation that `npm run check` is green on this tree, the SAFE certification with its `Certified diff` line, and my ⏸ approval (including `--create` if approved). On a `disposable` (or `isolated-user`) target, also pass the feature's `test/server/<slug>.json` assertion file if it has one; on `shared-colony` there is none, since the tier cap is `ticked-clean`. It refuses without the preconditions and runs the single `session` subcommand (an ask prompt).
   - Read its `## Private-server pass result` block. The wrapper's exit codes mean: `0` ok, `2` usage, `3` refused by a safety rule (report it verbatim, never work around it), `4` absent, `5` present-but-unusable, `6` test failure (a defect), `75` lease timeout (retryable). Defects go back through step 7, then **one** re-pass at most (with a fresh certification and a fresh ⏸). If the tester reports the active branch was not restored, stop and tell me at once; `node scripts/screeps.mjs restore --server <ss3 server name>` is the recovery.
9. **Summary & user test plan**: report what was built, which tasks ran in parallel, review rounds per track, what the simplify pass changed (or that it found nothing) and what it deferred, gate/test results, the sim tier per scenario (if it ran), the private-server tier per target (or why it didn't run), new npm dependencies and scripts, the Memory migration and CPU budget as built, and outstanding Should-fix/Nit items. Then close with a section headed exactly `## User Test Plan`, **always present, never omitted** (an absent section is ambiguous between "considered, nothing needed" and "forgotten").
   - **Why it exists, and why it matters for a bot:** the gate and the simulation tester run the bot against mocked globals and a strict-`require` harness (and, when it's on, a headless mockup at a stated engine version). Out of their reach: the real engine on the live server, real time and tick rate, multi-player interactions, official-only APIs (`generatePixel`, `unlock`), long horizons beyond the simulated N ticks, and visual RoomVisual judgment.
   - **Derive it; don't brainstorm it.** Sources:
     - acceptance criteria the `simulation-tester` did **not** mark passing, and its "Could not verify from here" list;
     - the private-server tier per target: **what each tier licensed is subtracted**, naming the tier and target that licensed it. `ticked-clean` licenses "loads and runs without exceptions on engine `<packageVersion>`"; `outcome-asserted` licenses exactly the asserted criteria, and only on `disposable`/`isolated-user` targets. Outcome criteria on a `shared-colony` target stay here (terminal for that target, retryable on a disposable one). An unrun pass leaves its items here with the reason tagged retryable or terminal. The hand-off narrows; it never disappears;
     - anything settled at a ⏸ gate, and reviewer items left as judgment calls.

     Never restate what the gate already asserted.
   - **Shape: five parts, the last optional:**
     1. One line on *why*: what automation couldn't reach, and why.
     2. **Get it running**: a copy-pasteable block in the studio's real vocabulary, with names read from CLAUDE.md → *Project specifics* **at use-time** (target name, live branch, N). Emit `<fill in: …>` for any specific that is still a placeholder; never invent a path, port or branch. No checkout step, since this ran in the current working tree:
        ```
        npm ci
        nice -n 10 npm run check
        # then yourself: /server-test <target> (scratch branch)  or  /deploy (live branch)
        # watch the Steam client console for <N> ticks
        ```
     3. **Check these**: numbered `do X → expect Y`, ≤ ~5, highest-risk first, each traceable to an acceptance criterion, a gate decision, or a reviewer note.
     4. **Already verified, don't redo**: one line naming the gate (`npm run check`), what the `simulation-tester` covered, and what the private-server pass licensed (target + tier).
     5. *(optional)* **You may notice**: outstanding Should-fix/Nit items.
   - **When nothing is needed, write one explicit sentence naming what covered it**, never a bare "N/A". For example: *"Nothing required — `npm run check` green, the simulation-tester verified all 4 acceptance criteria in unit and smoke tests, and the private-server pass on `<target>` reached ticked-clean; this feature has no outcome criteria and no visuals."*
   - **Not an escape hatch.** An item belongs here only if it's genuinely outside automation's reach. Testable-but-untested is a **coverage gap to fix in the pipeline**; flag it as a follow-up, don't hand it to me. If the honest list runs past ~5 items, say so: the feature needed more automated coverage.
   - **Never include credentials, tokens, hosts, ports, usernames or real endpoints.** Name the server-test target only. Never paste anything from `screeps-artifacts/` (it can hold Memory contents). This block travels into PR bodies that the `diff-leak-scan` hook never sees.
   - **If this work is later committed and pushed, this block is the PR's `## User Test Plan` verbatim** (for a stack, the top PR's; see the `stacked-prs` skill). If the repo has a PR template (`.github/pull_request_template.md` or `.github/PULL_REQUEST_TEMPLATE/`), fold the section into it rather than fighting it.

Give a one-paragraph status at each batch/loop (which tracks are running, current verdicts, round counts). Stop and ask if any agent reports a blocker or a loop fails to converge.

Run the heavy commands at low OS priority locally, e.g. `nice -n 10 npm run check`. Never in CI, never swallowing the exit code. See the `low-priority-execution` skill.
