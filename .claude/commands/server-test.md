---
description: Run the conditional private-server pass on demand. Gate, Memory-safety certification, read-only probe, a human-confirmed scratch-branch session (lease, snapshot, upload, verify, activate, observe N ticks, restore), and a per-target tier report that shrinks the User Test Plan.
argument-hint: "[target-name] [ticks=N]"
disable-model-invocation: true
---

Run the private-server pass: **$ARGUMENTS** (default target `steam-local`, default N from Project specifics, usually 20). Follow the `private-server-testing` skill exactly; it holds the probe fields, tiers, session flags and exit codes. This works from the main checkout or a worktree (it tests whatever this checkout builds). It never deploys to the live branch, never changes the tick rate, and never installs, starts, stops or resets a server or mod.

1. **Resolve the target.** Read CLAUDE.md → *Project specifics* → `Server-test targets`. Each target is a name with an SS3 server name, a scratch branch and an isolation. Parse `ticks=N` from the arguments.
   - Unknown target name: list the declared ones and stop.
   - Isolation sets the **tier cap**: `shared-colony` → `ticked-clean`; `disposable` → `outcome-asserted`; `isolated-user` (future) → `outcome-asserted` only for criteria that don't depend on world interaction.
   - An official server (`main`, `season`, `ptr` or an official host) is never a target. Refuse.
   - If `scripts/screeps.mjs` doesn't exist, stop: "wrapper not installed — run /setup and merge studio/setup" (retryable).
2. **Gate.** Run `nice -n 10 npm run check` in this checkout. It also builds the `dist/` that will be uploaded. Red means stop and offer `/fix`.
3. **Memory-safety certification.** Use the latest `game-mechanics-reviewer` output from this session only if it's **fresh**: its `Certified diff: <base>..<HEAD>, working tree <…>` line has `<HEAD>` equal to `git rev-parse HEAD` now, and its working-tree part matches `git status --porcelain -- src/`. Otherwise run `game-mechanics-reviewer` on the current diff now.
   - `SERVER-TEST: UNSAFE — <reason>`: stop and report the reason (retryable after a fix). Offer `/fix`.
   - `SERVER-TEST: SAFE — <reason>`: keep both lines for step 6.
4. **Probe** (read-only): `node scripts/screeps.mjs probe --server <ss3 server name>`. Parse the JSON fields, never substrings, and show the state:
   - **absent**: server not running or Steam client closed (exit 4);
   - **present-but-unusable**, with its reason (exit 5): no screepsmod-auth, no credentials, auth rejected, no room, paused, scratch branch missing, branch limit, or a pending restore. For a pending restore, offer `node scripts/screeps.mjs restore --server <ss3 server name>` first;
   - **ready**.

   Anything but ready (other than a missing scratch branch, which step 5 can approve creating) ends here: report the reason, tagged retryable or terminal, and what would fix it.
5. ⏸ **Confirm with me**, showing:
   - the target name, isolation and **tier cap**;
   - the scratch branch, and whether it must be created (`--create` needs my explicit yes);
   - N ticks, and the estimated observation time from the probe's tick duration;
   - the **currently active branch** the session will restore.

   On `shared-colony`, state plainly that the scratch code runs against my real colony, because Memory and game state are per user, not per branch. The certification covers backward-tolerant Memory and no destructive intents, but the spawns, energy and migrations are real.
6. **Run** `private-server-tester`, passing all of:
   - the target and N;
   - confirmation that step 2's gate is green on this tree;
   - the `SERVER-TEST: SAFE` line and its `Certified diff:` line;
   - my ⏸ approval (and `--create` if I approved it);
   - on a `disposable` target, the feature's `test/server/<slug>.json` assertion file if one exists (never on `shared-colony`).

   It refuses without them. It runs the single ask-prompted `node scripts/screeps.mjs session …` command, then verifies the restore itself with `branches`.
7. **Report** its `## Private-server pass result` block per target: the tier reached (never above the cap), the licensed vs not-licensed criteria with their retryable/terminal reasons, the restore read-back, and the local artifacts path. Then show how the **User Test Plan shrinks**: each subtraction names the target and tier that licensed it, and everything else stays with its reason. Outcome criteria on a `shared-colony` target stay (terminal for this target, retryable on a disposable one). Official-only APIs, long horizons, multi-player interactions and visual judgment always stay.
   - Exit codes: `0` ok; `2` usage (fix the invocation, don't retry blindly); `3` refused by a safety rule (report verbatim; never work around it); `4` absent; `5` present-but-unusable; `6` test failure (exceptions or failed assertions, which are defects: offer `/fix`); `75` lease timeout (another pass holds the server; retryable).
   - **If the restore read-back failed**, say so first and loudly: the scratch branch may still be active. Recovery is `node scripts/screeps.mjs restore --server <ss3 server name>`, or switching the active branch in the Steam client yourself.
   - Never retry a failed session destructively. A re-run is a fresh `/server-test` after the cause is fixed.

Host, port and username may appear in this local report only. Anything you'd paste into a PR body or User Test Plan names the target alone. Never paste anything from `screeps-artifacts/` (it can hold Memory contents).

Give a one-paragraph status after each step. Stop and ask on any blocker.

The gate runs at low OS priority locally (`nice -n 10 npm run check`). The probe and the session are not wrapped, since they're timing-sensitive network calls. See the `low-priority-execution` skill.
