---
description: Adapt the existing Screeps-Cells repo to the studio in place, on its own studio/setup branch inside a separate worktree, never touching uncommitted work. Probes the server and toolchain, installs the reviewed templates commit by commit (toolchain, compile fixes, test harness, wrapper, CI, formatting, optional headless sim), and leaves npm run check green.
argument-hint: "[--with-sim]"
disable-model-invocation: true
---

Adapt this repo to the studio: **$ARGUMENTS** (`--with-sim` also installs the opt-in headless simulation, O7; default off).

Everything `/setup` installs ships as reviewed templates under `.claude/templates/` (`setup/…` and `sim/…`). Copy them and adapt only what a probe or decision requires; never write these files from memory. Nothing ships as `.js`: the repo root is a Steam-synced branch folder (see the `steam-sync-layout` skill), so tooling is `.mjs` and tests/configs are `.ts`.

**Never touch the current checkout's work.** Don't stash, switch, commit, reset or format in the checkout you started in. All edits happen in a separate setup worktree on branch `studio/setup`. Uncommitted changes in the main checkout are excluded from the base and stay exactly as they are.

## 0. Preflight (read-only)
- Report the current branch (`git rev-parse --abbrev-ref HEAD`) and dirty state (`git status --porcelain`). Dirty is fine; report it, never act on it.
- Record versions: `node --version`, `npm --version`, `./node_modules/.bin/tsc --version`, `./node_modules/.bin/biome --version`, `gh --version`, and `git remote get-url origin`. A missing `gh` or remote only changes step 8.
- **Refuse unless this is the studio copy.** `CLAUDE.md`, `.claude/agents/`, `.claude/skills/`, `.claude/commands/` and `.claude/templates/setup/` must all exist. If `CLAUDE.md` or anything under `.claude/` is already **tracked** at `HEAD` (`git ls-files -- CLAUDE.md .claude`) but the setup markers below are absent, stop and ask me. A fresh studio install leaves them untracked, so tracked copies without setup having run mean something else lives there. Tracked copies together with the setup markers are a normal re-run (next bullet).
- If `scripts/screeps.mjs`, `biome.json` or `vitest.config.ts` already exist at `HEAD`, setup has run before. Stop and ask which path to take:
  - **Probes only:** re-run the probes (step 1) and the Project-specifics update (step 6).
  - **C8 only (add headless sim)**, offered when `--with-sim` was passed and `test/sim/package.json` doesn't exist at `HEAD`. This applies just C8, on its own branch `studio/sim`, in its own worktree:
    1. Create the worktree as in step 3, on branch `studio/sim` (at `.worktrees/studio-sim` if P2 is verified, otherwise under `${XDG_DATA_HOME:-$HOME/.local/share}/screeps-bot-studio/worktrees/`), then run `npm ci` there.
    2. Apply C8 below: the `sim/*` templates go to `test/sim/`, the first install is `nice -n 10 npm install --prefix test/sim --ignore-scripts=false`, then the P4 probe.
    3. `quality-reviewer` and `security-reviewer` review it to APPROVED (the nested install enables native install scripts).
    4. Gate the worktree with `nice -n 10 npm run check` (the sim stays out of the gate), and `nice -n 10 npm run test:sim` when the probe says ready.
    5. Commit a docs-only Project-specifics update: `Headless sim (O7)` set to on, plus the isolated-vm and engine versions, or off with the degrade reason. Update the main checkout's copy too.
    6. Finish with steps 7–8, scoped to this one slice.

    A native-build failure drops the sim commit and keeps only the Project-specifics note, as C8 describes.

## 1. Probes (record every result with its evidence)
- **P1, server version → ES target (O8).** `curl -fsS -m 3 http://127.0.0.1:21025/api/version` and parse `packageVersion` (it's optional; absent means unknown). ≥ 4.3 means ES2022 (the template default). Older, or unknown, means ask me to type `typeof Object.groupBy` in the game console and report the answer, since the studio never posts to the console. `'function'` means ES2022; anything else means ES2018. Connection refused means the server isn't running: keep ES2022 provisionally, mark the target "unprobed", and say so.
- **P2, Steam subfolder premise + deletion propagation.** This needs the wrapper, so it runs **after C5**, in the setup worktree. Follow the `steam-sync-layout` recipe exactly: the agent creates `.worktrees/probe/zz_probe.js` in the main checkout and checks `code-get` for it; the root-file deletion check needs a ⏸ because I create and delete the root file myself (the hook blocks root `*.js` for agents). Skip that part if `Screeps-Cells` is the active branch. Until P2 is verified, worktrees must live outside the Steam scripts dir (step 3).
- **P3, alternative cycle tool:** not run. The cycle gate is decided (D1(a)): Biome `noImportCycles` plus the strict-`require` smoke harness plus the cycle canary.
- **P4, headless sim:** only with `--with-sim`, after C8 (see below).
- **P5, Oxc class fields:** proven by `test/unit/toolchain-invariants.test.ts` in C4 (a field initializer must not create an own property that shadows an engine accessor).
- **P6, server CLI port and mods.** Ask me for the CLI port (the assumption is the game port + 1, i.e. 21026; the real value lives in the server's own config, which the studio doesn't read). Record it on the `CLI port` line in Project specifics, because the guard hook reads that line and blocks the port. Probe mods read-only: `curl -fsS -m 3 http://127.0.0.1:21025/api/authmod` (screepsmod-auth present?). After C5, `node scripts/screeps.mjs probe --server <local SS3 name>` reports the rest (stats, credentials, auth, room, branches, ticking). Never install a mod.

## 2. ⏸ Present the plan
Show the probe results, the commit plan below, and the pending decisions:
- the ES target (P1);
- deploy mode O4 (API upload when credentials exist, which is the default, or file-drop into `../cells-dist`);
- CI pinning O5 (tags + Dependabot by default, or SHA pins / `.github/workflows/actions.lock`);
- O6: remove the now-dead `madge` devDependency (default yes). madge 8 crashes under TS 7 here and is replaced by the D1(a) cycle gate;
- O7: the headless sim (on only with `--with-sim`);
- the **base commit**: default `HEAD` of the current branch. Say plainly that uncommitted changes are not included.

Wait for my answers.

## 3. Create the setup worktree
- Append each of `.worktrees/`, `.claude/worktrees/`, `screeps-artifacts/`, `.vitest/` and `.claude/settings.local.json` to `"$(git rev-parse --git-common-dir)/info/exclude"`, skipping lines already present. `git worktree add` checks out committed trees only, so an uncommitted `.gitignore` entry would never reach a worktree.
- If P2 is **not** verified (the first run): `git worktree add -b studio/setup "${XDG_DATA_HOME:-$HOME/.local/share}/screeps-bot-studio/worktrees/<repo>-setup" <base>`. That path is outside the Steam scripts dir, whatever P2 turns out to be.
- If P2 is already verified (a re-run): `git worktree add -b studio/setup .worktrees/studio-setup <base>`.
- In the worktree: `npm ci` before anything runs there.

## 4. Commits: `implementer` edits in the worktree, one commit each
Each commit is reviewed by `quality-reviewer` to **APPROVED** before the next starts (and also by `security-reviewer` for C1, C5 and C6). It's the usual loop: CHANGES REQUESTED → the same `implementer` fixes with a change log → re-review, cap ~3 rounds, then ⏸ to me. The full gate can't be green until C7 (the gate's scripts arrive in C2, its harness in C4, and `biome ci` enforces formatting until C7), so each commit has its own **Done when** check, and the full gate runs in step 5.

**Template → repo mapping.** Paths under `.claude/templates/setup/` copy to the same relative path in the worktree, with these exceptions:

| Template | Lands as |
|---|---|
| `setup/npmrc` | `.npmrc` |
| `setup/nvmrc` | `.nvmrc` |
| `setup/github/**` | `.github/**` |
| `setup/gitignore.additions` | appended (missing lines only) to `.gitignore` |
| `setup/package.scripts.json` | its `scripts` merged into `package.json`; its `devDependencies` names installed with `npm install -D` |
| `sim/*` | `test/sim/*`, only with `--with-sim` |

The `scripts/*.d.mts` declaration files copy beside their `.mjs` files.

**Order matters:** C3 (the `src/` compile fixes) lands before C4, because C4's smoke global-setup builds the real `src/` with `tsc`, and the build fails until C3's fixes are in.

- **C1, studio files.** Copy the main checkout's `.claude/` (minus `settings.local.json` and `worktrees/`) and `CLAUDE.md` into the worktree. Append the missing lines of `.claude/templates/setup/gitignore.additions` to `.gitignore`, keeping the existing `*.js`, `dist/` and `**/config.cell.*`. *Done when:* `git status` in the worktree shows only these files, and `security-reviewer` approves the hooks and settings as shipped.
- **C2, toolchain.**
  - `fact-checker` reads current versions with `npm view` for vitest, vite, `@vitest/coverage-v8` (it must be pinned **exactly** to the vitest version), `lodash@3.10.1`, `@screeps/common`, `fast-check` and `yaml`.
  - Copy `.claude/templates/setup/npmrc` → `.npmrc` and `.claude/templates/setup/nvmrc` → `.nvmrc` first, so installs run with `ignore-scripts=true`.
  - Move `@types/screeps`, `@types/lodash` and `@types/node` to devDependencies (`npm install -D <name>@<installed version>`; `@types/node` is for tests and scripts only). Add the new packages with `npm install -D <pkg>@<version>`, adding vite only if `npm ls vite` shows the vitest peer unmet. Never hand-edit `package-lock.json`.
  - Remove madge if O6 was accepted: `npm uninstall madge`.
  - Merge the `scripts` block from `.claude/templates/setup/package.scripts.json` into `package.json`.
  - Copy `.claude/templates/setup/tsconfig.json`, `tsconfig.test.json` and `biome.json`. Set `target`/`lib` from P1 (ES2022 or ES2018). Keep `useDefineForClassFields: false` either way.
  - Run `./node_modules/.bin/biome migrate --write`, then confirm `$schema` is still the local `./node_modules/@biomejs/biome/configuration_schema.json` (whether migrate preserves a local path is unverified; restore it if it changed).
  - After the last `package.json` change, run `./node_modules/.bin/biome format --write package.json`. npm writes 2-space JSON and Biome wants tabs, so without this every later tip fails `npm run lint` on `package.json` alone. Repeat it whenever a later commit runs `npm install` (C8 does, for `test/sim/package.json`).

  *Done when:* `npm ls` is clean, `./node_modules/.bin/tsc --showConfig -p tsconfig.json` shows the intended options, `package.json` is Biome-formatted, and `./node_modules/.bin/biome ci .` runs on a non-zero file count. `src/` format findings are expected until C7, which stays **required**.
- **C3, the 16 compile fixes** (behavior-preserving). First run `./node_modules/.bin/tsc --noEmit -p tsconfig.json` and compare against the fact-checked list. The line numbers are from the fact-check and must be re-located if the base differs:
  - copy `.claude/templates/setup/src/globals.d.ts` → `src/globals.d.ts` (10× TS2584 `console`);
  - add `override` at `creep.base.ts:22,23`, `creep.worker.ts:240,241` and `room.ts:256` (5× TS4114);
  - change `main.ts:86` `module.exports = { loop }` to `export function loop` (1× TS2591).

  Any error beyond these 16 is a surprise: stop and report it. *Done when:* `nice -n 10 npm run typecheck` and `nice -n 10 npm run build` are green.
- **C4, test harness.** Copy from `.claude/templates/setup/`: `vitest.config.ts`; `test/setup/screeps-globals.ts`, `install-globals.ts` and `fixtures.ts`; `test/smoke/screeps-vm.ts`, `global-setup.ts` and `load-order.test.ts`; `test/unit/toolchain-invariants.test.ts` and `harness-look.test.ts`; `test/fixtures/cycle-canary/**` (its own `biome.json`, `cycle/a.ts`, `cycle/b.ts`, `types/a.ts` and `types/b.ts`); and `scripts/cycles-canary.mjs`. Add `test.todo` entries naming the known bugs (from the README's suggested `/fix` targets). **[VERIFY at use-time]** that running Biome inside `test/fixtures/cycle-canary/` uses that folder's own `biome.json`. `npm run cycles` must exit 0, meaning the canary saw the value-import cycle exit 1 and the type-only pair exit 0. If it doesn't, stop and report. *Done when:* `nice -n 10 npm test` and `npm run cycles` are green, and the P5 assertion passes.
- **C5, wrapper and sync script.** Copy from `.claude/templates/setup/`: `scripts/screeps.mjs` with its declaration file `scripts/screeps.d.mts`, `scripts/sync-dist.mjs` with `scripts/sync-dist.d.mts`, and `test/unit/screeps-wrapper.test.ts`. The `.d.mts` files ship beside the `.mjs` files; without them the wrapper test fails `npm run typecheck` with TS7016. The test travels with the wrapper, so the C4 tip doesn't import a file that doesn't exist yet. *Done when:* `nice -n 10 npm test` is green and `security-reviewer` approves the endpoint allow-list and the refusals. **Then run P2** (step 1) from this worktree.
- **C6, CI.** Copy `.claude/templates/setup/github/workflows/ci.yml` → `.github/workflows/ci.yml` and `.claude/templates/setup/github/dependabot.yml` → `.github/dependabot.yml`, applying O5. *Done when:* both parse as YAML and `security-reviewer` approves (`permissions: contents: read`, `persist-credentials: false`, no deploy, no sim).
- **C7, formatting (required).** `npm run fmt` over the repo. This commit is **required**: `npm run lint` is `biome ci`, which fails on format drift, so the setup branch can't pass the gate without it. It may be folded into an earlier commit, but keep it reviewable as a **pure-format diff** (`quality-reviewer` checks that it changes whitespace/formatting only). The README explains how to re-run `npm run fmt` after merging work from other branches. *Done when:* `nice -n 10 npm run lint` is green.
- **C8, headless sim (only with `--with-sim`).** Follow the `headless-simulation` skill:
  - copy `.claude/templates/sim/package.json`, `run-scenario.mjs`, `probe.mjs` and `sim.test.ts` into `test/sim/`;
  - the first install creates the nested lockfile, so run `nice -n 10 npm install --prefix test/sim --ignore-scripts=false` (an ask prompt; it compiles isolated-vm natively). Later runs use `npm ci --prefix test/sim --ignore-scripts=false`. **[VERIFY at use-time]** whether the root `.npmrc` applies under `--prefix`; judge by the probe's outcome, not by reasoning;
  - run the P4 probe (`npm ls --prefix test/sim isolated-vm screeps`, then `node --no-node-snapshot test/sim/probe.mjs`) and record the state, the isolated-vm and engine versions, and whether `--no-node-snapshot` is still needed.

  **Never install build tools.** On a native-build failure, report the first error line and what's missing; the sim stays off (present-but-unusable, retryable) and C8 is dropped. *Done when:* the probe reports ready and `nice -n 10 npm run test:sim` passes, or C8 is dropped with its reason.

## 5. Gate the setup branch
In the worktree: `npm ci`, then `nice -n 10 npm run check` must be green, reported per step (lint, typecheck, build, test, cycles). Then delegate to `simulation-tester` to run unit + smoke (and the sim tier if C8 landed) and report with its `## Simulation pass result` block. Failures route to `implementer` (or `bug-fixer`) through the same review loop.

## 6. Record Project specifics
Write the probe results into CLAUDE.md → *Project specifics* in **both** the setup branch's `CLAUDE.md` and the main checkout's untracked copy: ES target + evidence, the CLI port line, mods, the Steam subfolder premise (`verified <date, method>` or `unverified`), deletion propagation, the cycle gate (D1(a)), the headless sim (off/on + versions), O4/O5/O6 decisions, the base branch and the GitHub remote. Commit it on `studio/setup` as the final commit (C9, docs only, reviewed by `quality-reviewer`).

## 7. Summary + `## User Test Plan`
Report the commits, the review rounds per commit, the probe table, the gate per step and the simulation-tester result. Then the `## User Test Plan` section, **always present** (same rules as `/feature` step 9; never credentials, hosts, ports or usernames). Typical items:
- confirm the Steam client still shows its branches and `Screeps-Cells` is unchanged;
- the behavior change: `npm run build` no longer emits to `../cells-dist`, so the first live update is `/deploy` (or `npm run deploy:local`), which you run;
- the merge order relative to `Class-Refactor-Claude-Assisted` (and re-running `npm run fmt` after that merge);
- deleting the untracked studio copies in the main checkout before merging `studio/setup` into it (they're identical).

## 8. Offer a PR (never merge)
Ask whether to push `studio/setup` and open a PR against the base branch.
- Treat the commits as slices under the `stacked-prs` skill (its "`/setup`'s optional PR" section). Gate every lower tip: `git switch --detach <tip>`, then `npm ci` (C2 changes the lockfile), then `nice -n 10 npm run check`, then switch back and `npm ci` again.
- **Expect folding.** The gate's scripts arrive in C2, its harness in C4, and formatting is enforced until C7, so tips before C7 fail the gate and fold upward. That's the rule working, not a failure. The realistic result is one PR, or C1–C7 plus a separate sim slice. Report the slice count honestly.
- Push first (`git push -u origin <branch>`; `gh pr create` won't push for you), then `gh pr create`. Without `gh` or a GitHub remote, push and print the compare URL(s) instead. The PR body ends with the step 7 `## User Test Plan` (for a stack, on the top PR; lower PRs carry the explicit empty case).
- The studio never merges and never restacks without asking.

**Ask before removing the setup worktree** (`git worktree remove <path>`, then `git worktree prune`), and before removing `.worktrees/probe/`.

Give a one-paragraph status after each probe batch and each commit (current commit, verdicts, round counts). Stop and ask on any blocker, any surprise compile error, a failed canary, or a loop that won't converge.

Run the heavy commands at low OS priority locally: `nice -n 10 npm run check`, `nice -n 10 npm test`, `nice -n 10 npm install --prefix test/sim …`. Never in CI, never swallowing the exit code. See the `low-priority-execution` skill.
