# Project: Screeps-Cells (a Screeps: World bot)

This repo is a **Screeps: World bot** written in TypeScript: one long-running program that exports `loop`, runs once per game tick inside the server's sandboxed JS VM, and is budgeted in CPU. The toolchain is **TypeScript 7** (native `tsc`) emitting **flat CommonJS** into `dist/`, **Biome 2.6** for formatting and linting (including runtime import cycles), **Vitest 5** for tests against hand-built Screeps globals plus a smoke harness that loads the real compiled modules under the engine's strict `require`, **`@types/screeps` 3.4**, the server's built-in **lodash 3.10**, **npm** with a committed lockfile, and **Node 24** for local tooling only. The repo root is itself a Steam-synced Screeps code branch (`Screeps-Cells`), which shapes several rules below. This file is your standing instructions. Treat it as binding.

## Golden workflow

Never jump straight to code for a non-trivial change. Follow: **design → plan → fact-check → implement (parallel tracks) ↔ review loop → simplify pass → simulation test → review board (quality, security, CPU performance, game mechanics) → fix → private-server pass (conditional) → summary + `## User Test Plan`.**

- `/feature` runs the whole pipeline. `/plan`, `/implement`, `/review`, `/fix` and `/harden` run pieces of it. `/setup` adapts this existing repo to the studio once, on its own branch in a separate worktree.
- `/features <file.md>` fans the whole pipeline out over many features at once: one git worktree per feature at `.worktrees/<slug>`, one PR per feature, or a **stack of small PRs** for a big feature that splits cleanly (see the `stacked-prs` skill). It forwards every pipeline's ⏸ gates and subagent questions to you, labeled by feature, serializes the private-server pass through the server lease, and checks each feature off in the source file as its PR (or its stack's top PR) opens.
- The **private-server pass** runs **after** review, on the final code, and only when the probe says ready, `game-mechanics-reviewer` certifies `SERVER-TEST: SAFE` for the current diff, and you confirm at a ⏸. `/server-test` runs it on demand.
- **Deploying is never part of a pipeline.** Only you run `/deploy`, from the main checkout.
- `/setup`, `/server-test` and `/deploy` carry `disable-model-invocation: true`: you type them; Claude never starts them on its own.
- Every `/feature`, `/implement` and `/setup` summary, and every PR body, ends with a section headed exactly **`## User Test Plan`**: what automation could not reach (the real engine on the live server, real time and tick rate, multi-player interactions, official-only APIs, long horizons, visual judgment), narrowed by whatever a private-server or sim tier licensed, or one explicit sentence saying nothing is needed and naming what covered it. It is never omitted and never contains credentials, hosts, ports, usernames or anything from `screeps-artifacts/`.

### Parallel implementation

When the plan's **Parallelization plan** marks tasks as independent (no shared dependency, disjoint `Owns` file sets), implement them **concurrently**: one `implementer` per task in the same batch. Batches run in order, and a batch integrates and passes its review loops before the next starts. Never run two tracks that touch the same file at once. These are **serialization points**, always in their own batch: `src/main.ts` (loop wiring), the Memory augmentation `src/types.d.ts`, `package.json` + `package-lock.json`, `test/setup/*`, `biome.json`, `tsconfig*.json`, `vitest.config.ts`, `scripts/screeps.mjs`. Correctness beats concurrency.

### Code must pass review (implement↔review loop)

Writing the code is not "done." Each track runs a loop: `implementer` produces code + Vitest tests with `nice -n 10 npm run check` green → `quality-reviewer` returns **VERDICT: APPROVED** or **VERDICT: CHANGES REQUESTED** → on changes, the same implementer addresses every Must-fix with a change log → re-review → repeat until **APPROVED**. Tracks touching `scripts/`, `.claude/`, CI, credentials or the network also go through `security-reviewer`. The feature-level board (`security-reviewer`, `cpu-performance-reviewer`, `game-mechanics-reviewer`, a final `quality-reviewer`) gates the same way. Loops are capped at ~3 rounds; unresolved disagreements escalate to you. Reviewers re-check their own prior Must-fix items, don't move the goalposts, and approve on "high quality, gate green, no real blockers," not unreachable perfection.

### Simplify before testing

After the last batch integrates green, **one** `code-refactorer` runs a behavior- and contract-preserving **simplify pass** over the feature's whole diff (cross-track duplication, single-use abstractions, dead code, the implementers' Deferred refactors). The bot's contract stays fixed: the `loop` export, the Memory shape (keys and types), flat module names, `global.*` console helpers, and no cost-proxy regression. Its changes loop through `quality-reviewer` to APPROVED; a change that can't win approval is reverted. "Nothing worth simplifying" is a valid result, and the pass never blocks a feature. It never migrates architecture: that's a feature.

### How the bot gets tested

- **Always:** `simulation-tester` builds the real `dist/` and runs **unit** tests (logic under mocked Screeps globals) and **smoke** tests (the compiled modules loaded in a `node:vm` context under a strict, engine-like `require`), then maps every acceptance criterion to the test that evidences it. A criterion with no covering test is a **coverage gap** to fix in the pipeline, never a user item.
- **Opt-in:** the headless-sim tier (`screeps-server-mockup`, native `isolated-vm`), installed with `/setup --with-sim`. Tiers per scenario × engine version: `sim-booted` → `sim-ticked` → `sim-asserted`. It never runs in `npm run check` or CI. See the `headless-simulation` skill.
- **Conditional:** the private-server pass on a declared **Server-test target**. Tiers per target: `reachable` → `uploaded` → `ticked-clean` → `outcome-asserted`. The target's isolation caps the tier. See the `private-server-testing` skill and hard rule 18.

## Everything runs through npm scripts

Run tools through `npm run <script>` (or the repo-local `./node_modules/.bin/<tool>`), never `npx`: without a TTY, `npm exec` assumes `--yes` and may download and run code. Manage dependencies with `npm install -D <pkg>@<version>` (versions from `npm view`, confirmed by `fact-checker`); `package.json` and `package-lock.json` travel together. **Never hand-edit `package-lock.json`**; repair it with `npm install --package-lock-only`. The shared task vocabulary (set up by `/setup` from `.claude/templates/setup/package.scripts.json`):

| Task                          | Command                                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| clean                         | `npm run clean` (`node -e "require('node:fs').rmSync('dist',{recursive:true,force:true})"`)                                               |
| build                         | `npm run build` (`npm run clean && tsc -p tsconfig.json`)                                                                                 |
| fmt                           | `npm run fmt` (`biome check --write .`)                                                                                                   |
| lint                          | `npm run lint` (`biome ci --error-on-warnings .`, incl. noImportCycles)                                                                   |
| typecheck                     | `npm run typecheck` (`tsc --noEmit -p tsconfig.test.json`)                                                                                |
| test / test:unit / test:smoke | `vitest run --project unit --project smoke` / `--project unit` / `--project smoke`                                                        |
| test:sim (opt-in)             | `vitest run --project sim` (spawns `node --no-node-snapshot`)                                                                             |
| coverage                      | `vitest run --coverage --project unit`                                                                                                    |
| cycles                        | `node scripts/cycles-canary.mjs`                                                                                                          |
| check (gate)                  | `npm run lint && npm run typecheck && npm run build && npm test && npm run cycles`                                                        |
| deploy:local (human)          | `npm run build && node scripts/sync-dist.mjs ../cells-dist`                                                                               |
| screeps (wrapper)             | `node scripts/screeps.mjs <probe\|branches\|code-get\|verify\|upload\|clone\|activate\|restore\|memory-get\|console-tail\|time\|session>` |

**The gate is `npm run check`.** Locally, run it (and every other compute-heavy script: `lint`, `typecheck`, `build`, `test`, `test:*`, `coverage`, the native `test/sim` install) at low OS priority: **`nice -n 10 npm run check`**. CI runs the same `npm run check` at full speed. See the `screeps-quality` and `low-priority-execution` skills.

## Specialized subagents (delegate proactively)

- **bot-designer**: turns an idea into a testable bot spec: acceptance criteria as observable game state, each tagged with its verification surface (`unit | smoke | sim | server:ticked-clean | server:outcome | human`), a per-tick CPU budget, a Memory schema delta, reset/respawn behavior, handled `ERR_*` codes, server-variant APIs to feature-detect, and edge cases. Flags architecture (O3) and error-policy (O1) questions for a ⏸. Read-only.
- **implementation-planner**: ordered plan with per-task `Owns` sets, parallel batches, PR slices, npm changes, a Memory migration & CPU budget section, a test plan, and every `[VERIFY]` assumption grouped into verification clusters. Read-only.
- **fact-checker**: confirms or refutes `[VERIFY]` items against the installed `node_modules` (`@types/screeps`, `@screeps/common/lib/constants.js`, `npm ls`, `<bin> --help`) first, then docs.screeps.com, engine source, the npm registry and tool docs. Never contacts the game server. The orchestrator fans these out, one per verification cluster; a refuted item sends the plan back to the planner. Read-only.
- **implementer**: executes its assigned task (TypeScript in `src/`, the Vitest tests the plan defines, npm changes) and `/setup`'s commits from the templates; stays inside its `Owns` set, reports cross-track needs as coordination points, keeps the gate green, and iterates until its reviewer APPROVES. Often one of several in parallel.
- **simulation-tester**: the **primary tester**. Builds the real `dist/`, runs unit + smoke (and the sim tier when tagged and ready), maps each acceptance criterion to evidence with Memory size, payload size, module count and cost proxies, and closes with "Could not verify from here." Never edits code.
- **private-server-tester**: the **conditional** tester. Probes a declared Server-test target through `scripts/screeps.mjs`, runs one scratch-branch session (lease, snapshot, upload, verify, activate, observe N ticks, restore), verifies the restore by reading it back, and reports a per-target tier. Read-only.
- **test-engineer**: backfills meaningful Vitest tests (fixture builders, multi-tick scenarios, fast-check properties, Memory round-trip and snapshot tripwires, return-code matrices, global-reset tests, cost-proxy assertions). Edits `test/**` only.
- **quality-reviewer**: runs the gate per step (lint, typecheck, build, test, cycles), then reviews correctness, TypeScript and Screeps conventions, test quality, mock fidelity and simplicity. Verdict. Read-only.
- **security-reviewer**: `npm audit signatures` (blocking) and `npm audit --audit-level=high` (advisory), then credentials, the wrapper's endpoint allow-list and refusals, the official-server path, hooks and settings, untrusted strings, supply chain, CI, PR bodies and artifacts. Verdict. Read-only.
- **cpu-performance-reviewer**: per-tick CPU, heap and Memory cost against the design's budget (memoized `find`, cached terrain/CostMatrix, pathing options, Memory growth, allocation churn, intent cost, hot-path logging, bucket throttling). Verdict. Read-only.
- **game-mechanics-reviewer**: the game's real rules (constants, return codes, intent conflicts, `spawnCreep` semantics, id-less spawn stubs, object lifetime, reset/respawn, feature detection, Memory-migration safety) plus the architecture challenge. Emits a verdict **and** `SERVER-TEST: SAFE | UNSAFE — <reason>` with a `Certified diff:` line. Read-only.
- **code-refactorer**: behavior- and contract-preserving cleanup with the gate green before and after. Runs as the post-integration simplify pass in `/feature` and `/implement`, and in `/harden`.
- **bug-fixer**: reproduces a bug as a failing test (unit with fixtures and a multi-tick loop, or a smoke scenario), finds the root cause, keeps the regression test, fixes minimally with Memory compatibility preserved, and proves it with the gate.

Delegate context-heavy or specialized work to keep the main session focused. Reviewers, testers, the designer, the planner and the fact-checker are read-only by design; only `implementer`, `test-engineer`, `code-refactorer` and `bug-fixer` edit files.

## Hard rules

1. **Flat CommonJS, zero runtime import cycles.** The engine throws on a circular `require` (no partial exports as in Node), so a runtime cycle kills the global at load. Three layers enforce this (decision D1): Biome `suspicious.noImportCycles` with `ignoreTypes: true` inside `npm run lint`; the smoke harness's strict `require`, which throws on re-entry exactly like the engine; and the cycle canary (`npm run cycles`), which proves the detector still catches a value-import cycle and still ignores a type-only one. Use `./` relative imports only, and `import type` for type-only imports. madge is not used: madge 8 crashes under TS 7 in this repo, and with a `.madgerc` it silently passed on 0 files. Any cycle tool ever added must assert a module count > 0.
2. **Never hold game objects across ticks.** Store ids, names or packed positions and re-fetch each tick. Never `new Room(name)` (not registered, energy 0, and it resets that room's path cache). Never construct an engine object from an id-less spawn stub or a spawning creep.
3. **Engine-object extension:** prefer prototype extension (A) or a refreshed composition wrapper (B); subclassing (C) only with its documented constraints. `declare` engine members, never initialize them as fields, and add `override` where TS requires it. The current direction is in Project specifics; an architecture migration is a planned **feature**, never a refactor. See the `bot-architecture` skill.
4. **Check every action's return code.** `OK` means "scheduled," not "done." Handle the `ERR_*` codes the design lists.
5. **Memory:** optional fields plus a versioned, idempotent initializer/migration that runs first in the loop; **backward-tolerant across branches**, because Memory is per user, not per branch (the live branch, the `/server-test` scratch branch and any restored branch all share it); bounded growth with dead-creep cleanup; well under 2 MB, with segments for bulk data; JSON round-trip-safe values only; no `Memory.hasOwnProperty` (the parsed root has a null prototype: use `in` or `Object.hasOwn`). Every Memory change ships a round-trip test. See the `memory-schema` skill.
6. **Every feature states a per-tick CPU budget.** Memoize derived `find` results per tick, heap-cache terrain and CostMatrix, and keep heap caches rebuild-on-miss, TTL- or version-keyed, and tolerant of a global reset.
7. **Lodash 3.10 API only; prefer native ES.** v4-only names (`_.sumBy`, `_.flatMap`, …) don't exist on the server. Constants come from the game globals (in tests, from `@screeps/common/lib/constants.js`), never hand-copied.
8. **Feature-detect server-variant APIs** (`Game.cpu.generatePixel`, `Game.cpu.unlock`, `Game.cpu.getHeapStatistics`, `console.logUnsafe`) and tolerate `Infinity` cpu/bucket on private servers. `@types/screeps` types several of these as always present; they aren't.
9. **Robust tick** per the error-isolation policy (O1) recorded in Project specifics. Never pass untrusted strings (creep names, signs, UI-edited Memory) to `console.logUnsafe`. Logs and RoomVisual output sit behind flags.
10. **No Node or DOM APIs in `src/`** (`process`, `Buffer`, `setTimeout`, `fetch`, `window`): the production tsconfig has `types: ["screeps","lodash"]` and Biome enforces `noNodejsModules`/`noCommonJs` there. Export the entry point as `export function loop`.
11. **The repo root is a synced branch.** Never create `*.js` directly at a repo or worktree root (it becomes a live module in `Screeps-Cells`), and never put credentials anywhere in the repo. Build cleanly to `dist/`; never emit into a watched folder. **Deploy only via `/deploy`**, which you run, from the main checkout: never from a worktree, never from CI. See the `steam-sync-layout` and `deployment` skills.
12. **Server safety.** Never touch the server CLI port (assumed game port + 1, see Project specifics) or a destructive endpoint (respawn, console or Memory POST, delete-branch, place-spawn, account endpoints); never change the tick rate; never install, start, stop or reset a server or mod. This is enforced three ways: `settings.json` deny rules, the `guard-screeps-commands` hook, and the wrapper's frozen endpoint allow-list. All server HTTP goes through `scripts/screeps.mjs`; every code upload passes an explicit `branch` (omitting it hits the active branch); credentials travel over plain http only to a loopback host (otherwise https), and redirects are refused. `/server-test` runs only on a declared scratch target, with a lease, a snapshot and a guaranteed restore. The official MMO is human-only: Claude prints the command, and you run it in your own terminal, where the wrapper asks y/N on a TTY.
13. **Verify, don't assume.** Engine facts, constants and API semantics are confirmed by `fact-checker` against installed files and current sources; tool and package versions come from `npm ls`/`npm view`/`--version`, never memory. If something can't be confirmed, verify it at use-time (see the list below).
14. **Green `npm run check` is the definition of done.** New behavior ships with tests. Never weaken a test, and never add `biome-ignore` or `@ts-expect-error` without a written justification. Run `security-reviewer` before committing anything that touches `scripts/`, `.claude/`, CI, credentials, dependencies or the network.
15. **Toolchain:** TypeScript 7 only, with no tool that needs the TS compiler JS API (ts-jest, ts-node, typescript-eslint, rollup TS plugins, madge `--ts-config`). Never install with `--omit=optional` (tsc 7 and Biome ship native binaries as optional dependencies). `npm run`, not `npx`. Never hand-edit a lockfile. Never install host tooling (global npm packages, system packages, build tools); detect, report what's missing, and degrade.
16. **Run compute-heavy commands at low OS priority locally**: `nice -n 10 npm run check`, `nice -n 10 npm test`, and so on (`taskpolicy -b` on macOS, a `BelowNormal` shell on Windows). **Never lower priority in CI, and never swallow the command's exit code.** Probes, `scripts/screeps.mjs` calls and `git` are not wrapped. See the `low-priority-execution` skill.
17. **Big features ship as a stack when they split cleanly.** Over the stacked-PR threshold (Project specifics) and with ≥ 2 approved PR slices, `/features` opens a stack of small, path-disjoint PRs, each green at its tip; otherwise one PR. Stacks never cross features. **The studio never merges**, and a restack (a force-push to your branches) happens only after you confirm it. See the `stacked-prs` skill.
18. **Conditional capability: the human hand-off narrows, never disappears.** On-server behavior is human-verified **except** what a private-server pass licensed for a named target at its tier: `ticked-clean` licenses "loads and runs without exceptions on that engine version"; `outcome-asserted` licenses the asserted criteria, only on `disposable`/`isolated-user` targets. Outcome criteria on a `shared-colony` target stay human (or sim-asserted with the engine version stated). Official-only APIs stay human (terminal). An unrun pass leaves its items in the User Test Plan with a retryable or terminal reason. Evidence that a run happened is never evidence the behavior is correct.

## Skills available

`screeps-quality` (the gate, what each step catches, the cycle layers, the definition of done), `screeps-runtime` (engine semantics: sandbox, strict `require`, CPU, intents, `spawnCreep`, Memory, resets, lodash 3.10 traps), `bot-architecture` (engine-object extension options A/B/C, the known findings, error isolation, heap caches), `memory-schema` (typing, versioned migrations, backward tolerance, bounded growth, round-trip tests), `typescript-toolchain` (TS 7 `tsc`, the tsconfigs, Biome 2.6, npm discipline, worktree scoping), `bot-testing` (Vitest projects, the hand-built globals, fixtures, multi-tick loops, the smoke harness contract), `headless-simulation` (the opt-in sim tier: probe, tiers, scenarios), `private-server-testing` (targets and isolation, probe, session, tiers, degrade reasons, safety), `deployment` (credentials, the wrapper, API upload vs file-drop, the human-only official path), `steam-sync-layout` (why the repo root is a synced branch, where worktrees go, the P2 probe), `low-priority-execution` (running heavy commands at low OS priority locally), `stacked-prs` (splitting a big feature into a stack of small PRs, and restacking after a merge). Consult them when relevant.

## Commands

`/setup [--with-sim]` (one-time adaptation of this repo; human-invoked), `/feature <description>`, `/features <path/to/features.md>`, `/plan <description>`, `/implement <approved plan>`, `/review [diff range]`, `/fix <bug>`, `/harden [area]`, `/server-test [target-name] [ticks=N]` (human-invoked), `/deploy [--api|--file] [--official]` (human-invoked).

## Hooks (`.claude/hooks/`, wired in `.claude/settings.json`)

- `protect-sensitive-files.sh` (PreToolUse `Write|Edit`): blocks credential files, `package-lock.json`, `.github/workflows/actions.lock`, any `*.js` directly in a git toplevel, and writes into a Steam scripts folder outside this checkout (e.g. `../cells-dist`).
- `guard-screeps-commands.sh` (PreToolUse `Bash`): blocks the server CLI port (21026 plus the port recorded below), CLI verbs and tooling, destructive endpoints, raw mutating `curl`/`wget`, the official-server path, `git clean -x/-X`, out-of-repo `--outDir`, copies into `cells-dist`, host installs, and reading credential files. Best-effort, not a boundary: permission prompts and the wrapper's own refusals back it up.
- `biome-check.sh` (PostToolUse `Write|Edit`): runs the repo's Biome on the edited file at low priority and feeds diagnostics back.
- `diff-leak-scan.sh` (SubagentStop and Stop): scans `git diff HEAD` plus untracked files for likely credentials and Screeps credential files.

## Conventions

- Match existing patterns: flat dotted module names (`creep.worker.ts`), tabs and double quotes (Biome defaults), `import type` for types. Read neighbors before writing.
- Small, reviewable diffs. Note out-of-scope improvements (Deferred refactors, coordination points) for the right agent rather than doing them inline.
- Let Biome own formatting and import order: run `npm run fmt`, then re-read the file.
- Never cite a game constant or API behavior from memory: point at `@types/screeps`, `@screeps/common/lib/constants.js`, docs.screeps.com or engine source.
- Artifacts from server passes go to `screeps-artifacts/<UTC-ts>/` only (gitignored and in `info/exclude`); they may hold Memory contents, so never paste them anywhere.

## Verify at use-time (never hardcode these)

- **Server version → ES target** (`/setup` P1): `packageVersion` from `GET /api/version`, else ask the human for `typeof Object.groupBy` in the game console. Re-check after a server update.
- **Steam sync behavior** (`/setup` P2): whether the client ignores subfolders (`.worktrees/`, `dist/`, `node_modules/`, `.git`) and non-`.js` files, and whether local deletions propagate. Re-check after a Steam client update.
- **Server CLI port and mods** (`/setup` P6): the CLI port comes from the server's own config (the studio only assumes game port + 1); screepsmod-auth via `/api/authmod`; admin-utils via `/stats`.
- **Installed versions**: `npm ls`, `./node_modules/.bin/tsc --version`, `./node_modules/.bin/biome --version`; new dependency versions via `npm view` through `fact-checker`. `@vitest/coverage-v8` is pinned exactly to the installed vitest.
- **Toolchain behaviors proven by tests, not assumed**: Oxc honoring `useDefineForClassFields: false` (`test/unit/toolchain-invariants.test.ts`); Biome using the canary fixture's own `biome.json` root (`npm run cycles`); whether `biome migrate` keeps the local `$schema` path.
- **Headless sim** (only with `--with-sim`): the `isolated-vm` major the mockup resolves on the installed Node, whether `--no-node-snapshot` is still needed, whether the root `.npmrc` applies under `--prefix test/sim`, and how the mockup derives its storage port.
- **Server API details the wrapper owns**: whether the `user:<id>/cpu` websocket channel exists, the exact `world-status` values, and the `activeName` values `set-active-branch` accepts. If the installed wrapper's output differs from the skills, the wrapper and its unit test are the source of truth.
- **Engine module system**: flat CommonJS with no ESM or folder modules today; re-check before relying on anything else. The binary (`.wasm`) module wire format is unconfirmed and out of scope until needed.
- **Node LTS phase**: `.nvmrc` stays `24` (Maintenance LTS); before moving to 26, check `isolated-vm` support for it.
- **Claude Code formats**: agent `skills:` frontmatter syntax, ask-over-allow rule precedence (check with `/permissions`), and the native worktree surface. Hooks deliberately don't depend on PostToolUse `tool_response` fields.
- **PR tooling**: `gh --version`, `gh auth status`, the GitHub remote, and stack tools (`gh stack`, Graphite, git-spice), probed at use-time and never installed.

## Project specifics (fill in; `/setup` fills the probed ones)

- Repo path: `~/.var/app/com.valvesoftware.Steam/.config/Screeps/scripts/127_0_0_1___21025/Screeps-Cells/` (the repo root is the `Screeps-Cells` branch folder)
- Steam server scripts dir: `~/.var/app/com.valvesoftware.Steam/.config/Screeps/scripts/127_0_0_1___21025/`
- Live branch: `cells-dist` (folder `../cells-dist`)
- Local SS3 server name: `private` (host `127.0.0.1:21025`; the entry lives in `~/.config/screeps/config.yaml`)
- Server CLI port (assumed 21026, confirmed: no, unknown for this Steam-hosted server, so the assumed port stays blocked; add a disposable server's port before the semicolon as `, <port>`: the guard hook and the wrapper block every number there)
- Mods (probed at `/setup`, 2026-11-28): screepsmod-auth absent (`/api/authmod` returns 404; `/api/version` reports `useNativeAuth: true` and no `packageVersion`); admin-utils `/stats` unprobed. The wrapper probe stops at `unusable / no-credentials`, so every token-auth subcommand (`branches`, `code-get`, `verify`, `memory-get`, `upload`, `session`) and the `steam-local` server-test pass are unavailable until you install screepsmod-auth and add SS3 credentials yourself
- Server-test targets (`<name>: server=<SS3 server name> branch=<scratch branch> isolation=<shared-colony|disposable|isolated-user>`; the default target is `steam-local`):
  - `steam-local: server=private branch=cells-test isolation=shared-colony` (tier cap `ticked-clean`; the scratch code runs against your real colony)
  - `# lab: server=<SS3 name of a throwaway server you run yourself> branch=cells-test isolation=disposable` (commented example, inactive; tier cap `outcome-asserted`. Start it yourself with screeps-launcher/Docker or `npx screeps` on this machine (the wrapper sends credentials over plain http only to a loopback host, 127.0.0.0/8, ::1 or localhost; a remote server needs an https `secure: true` SS3 entry), add its SS3 entry, add its server-CLI port number to the line above, then delete the leading `# `. The studio probes it but never installs, starts, stops or resets it.)
- Default ticks per server-test pass (N): 20
- Observation timeout: (N × the probe's `tickMs`) + 120 s, capped at 600 s
- Execution evidence: the `user:<id>/cpu` channel if the server offers it; heartbeat Memory path: <none — set one (passed to `session --heartbeat`) if the bot writes `Game.time` to Memory each tick>
- ES target: ES2022 (P1 evidence, 2026-11-28: `/api/version` has no `packageVersion`; the human ran `typeof Object.groupBy` in the game console and got `'function'`)
- Steam subfolder premise: verified 2026-11-29, human visual check (`.worktrees/probe/zz_probe.js` created in the main checkout did not appear as a module of the `Screeps-Cells` branch in the client's script editor; the wrapper's `code-get` was unavailable: no credentials, no screepsmod-auth)
  - `/setup` P2 replaces the value above with `verified <date>, <method>` or `refuted`. `/features` requires it verified before creating worktrees inside the repo.
- Deletion propagation: unverified (the root-file check needs `code-get` or a human check in the client; not run at `/setup`)
- Worktree root: `.worktrees/` (the subfolder premise is verified; the `/setup` worktree itself was created earlier under `${XDG_DATA_HOME:-$HOME/.local/share}/screeps-bot-studio/worktrees/`)
- Cycle gate (D1): Biome `noImportCycles` (`ignoreTypes: true`) + strict-`require` smoke harness + cycle canary
- madge devDependency (O6): removed at `/setup`
- Headless sim (O7): off (`/setup` ran without `--with-sim`; `/setup --with-sim` turns it on, then record the isolated-vm and engine versions here)
- Error isolation (O1): <undecided — default proposal: per-room/per-creep try/catch with an end-of-loop aggregate rethrow; decided at the first design that touches `src/main.ts`>
- Engine-object architecture (O3): C, constrained subclassing (the current code); reviewers recommend A (prototype extension); a migration is a planned feature
- Build (O2): multi-file `tsc` into `dist/` (esbuild single bundle + ErrorMapper is the upgrade path if the module count grows)
- Deploy mode (O4): file-drop only into `../cells-dist` (`npm run deploy:local`, chosen at `/setup`; API upload is unused, and the server has no screepsmod-auth anyway)
- CI action pinning (O5): major tags + Dependabot (chosen at `/setup`; Dependabot holds lodash at 3.10.1, ignores `@types/node` and `@types/lodash` majors, groups vitest with `@vitest/coverage-v8`, and waits 7 days to match `min-release-age`; SHA pins or `.github/workflows/actions.lock` are the hardened option)
- Official MMO: out of scope; human-only via `/deploy --official`; official SS3 server name: <fill in if ever used>; limited token (code POST plus branches/code GET) kept in `~/.config/screeps/config.yaml`
- Base branch: `master` (confirmed at `/setup`; `studio/setup` itself branches from `Class-Refactor-Claude-Assisted` at `c9bdd41`)
- GitHub remote: `origin` → `github.com:quinn-n/Screeps-Cells` (SSH)
- Stacked-PR threshold: 400 changed lines (excluding lockfiles, snapshots and `test/fixtures/**`); set `never` to always open one PR
