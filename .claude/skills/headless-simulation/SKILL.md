---
name: headless-simulation
description: The opt-in headless Screeps simulation tier (screeps-server-mockup in test/sim, native isolated-vm) — how to install it with /setup --with-sim, the three-state probe, the sim-booted / sim-ticked / sim-asserted tiers and exactly what each licenses, how to run scenarios (own process, node --no-node-snapshot, explicit port that is not 21025, tolerant assertions), the report shape, and retryable vs terminal degrade reasons. Use when a plan or acceptance criterion is tagged sim, when simulation-tester runs its sim tier, when writing a sim scenario, or when deciding whether a sim result can shrink the User Test Plan.
---

# Headless simulation

A real Screeps engine running in-process against your compiled bot, for N ticks, with no Steam
server involved. It is **conditional**: it compiles a native module, so it may be absent or broken
on a given machine. It is **never** part of `npm run check` or CI. When it isn't ready, the pass is
a no-op that **reports why** — it never blocks the pipeline.

## What it is (fact-checked 2026-11-28)
- `screeps-server-mockup`: npm `latest` is still 1.5.1 (2020); the studio pins **master SHA
  `703645f408dbe770cbe8cb640c5ed8995f5e1c44`** (2026-05-19, builds on Node 24, depends
  `screeps ^4.3.0`). A git install runs its `prepare` (its own nested tsc ^6 — fine, it's isolated).
- `screeps@4.3.3` → engine 4.3.0, driver 5.3.0, `@screeps/common` 2.16.0 (exact pin), Node ≥ 22.9.
- driver 5.3.0 pins **isolated-vm from a git commit** → **node-gyp native compile** on install
  (needs Python, make, a C++ compiler). The latest isolated-vm release is 7.0.2 (engines ≥ 24), but
  what the mockup actually resolves is decided at install — **never hardcode a major; read it.**
- Lives in its own `test/sim/package.json` + lockfile, so the root `npm ci` and CI stay native-free.

## Install (opt-in, `/setup --with-sim`, human-approved)
```sh
# FIRST install: no test/sim/package-lock.json exists yet, so npm ci can't run
nice -n 10 npm install --prefix test/sim --ignore-scripts=false   # ask prompt; native compile; creates the nested lockfile
# every install after that (lockfile committed)
nice -n 10 npm ci --prefix test/sim --ignore-scripts=false        # ask prompt; native compile
```
- The first install creates `test/sim/package-lock.json`. Commit it together with
  `test/sim/package.json` (the same "dependencies travel together" rule as the root). From then
  on, use `npm ci`.
- `--ignore-scripts=false` is required in both forms. The root `.npmrc` sets `ignore-scripts=true`,
  and isolated-vm needs its build script.
  **Whether the root `.npmrc` applies under `--prefix` is unverified** — don't reason about it,
  check the outcome with the probe below (if isolated-vm loads, its build ran).
- **Never install build tools.** If the compile fails, report the first error line and tell the
  human what's missing (e.g. a compiler or Python); they install it, then re-run `/setup --with-sim`.

## Probe (cheapest first; fields, not substrings)
```sh
test -f test/sim/package.json                        # absent → not installed
npm ls --prefix test/sim isolated-vm screeps         # record both resolved versions
node --no-node-snapshot test/sim/probe.mjs           # loads isolated-vm + screeps-server-mockup; JSON state
```
Equivalent manual load check (run with cwd `test/sim`):
`node --no-node-snapshot -e "require('isolated-vm');require('screeps-server-mockup')"`.

**States:**
- **absent** — `test/sim/package.json` missing or `node_modules` not installed. Normal default
  (O7: sim is off at first setup).
- **present-but-unusable** — installed but the native load fails; report the **first error line**
  and classify it (ABI/Node-version mismatch, missing compiler at install, missing
  `--no-node-snapshot`).
- **ready** — both modules load.

Also record, per run: whether `--no-node-snapshot` is still required by the resolved isolated-vm
major (try once without it when diagnosing; never assume), and the `screeps` engine version.

## Running scenarios
```sh
nice -n 10 npm run test:sim      # vitest run --project sim; Bash timeout generous (up to 600000 ms)
```
`test:sim` is **timing-sensitive** under load — give it generous timeouts rather than dropping the
`nice` (see `low-priority-execution`).

How a scenario runs (`test/sim/sim.test.ts` spawns `test/sim/run-scenario.mjs`):
- **Own process, started as `node --no-node-snapshot run-scenario.mjs …`.** `NODE_OPTIONS` does
  **not** reach the mockup's children (it forks with a small explicit `env`), but `execArgv` is
  inherited — so the flag goes on the node command line. The mockup also **mutates
  `process.env`** (`MODFILE`, `DRIVER_MODULE`, `STORAGE_PORT`), another reason for a separate
  process.
- **A temp `path` per run and an explicit free port that is not 21025.** `ScreepsServer`'s
  defaults are `./server` and port 21025 — the default would collide with the Steam server. How
  `STORAGE_PORT` is derived from the chosen port is **unverified**: check the mockup source at the
  pinned SHA before picking ports, and never let a sim bind the Steam server's ports.
- API (pinned SHA): `new ScreepsServer({ path, logdir, port, modfile })`; `world.reset()` /
  `world.stubWorld()` / `addRoom` / `setTerrain` / `addRoomObject`;
  `addBot({ username, room, x, y, modules })` → a `User` with `memory` (Promise of raw JSON),
  `lastUsedCpu`, `console(cmd)`, `on('console', …)`; `start()`, `await tick()`, `stop()`. `addBot`
  defaults to `cpu = 100`, `cpuAvailable = 10000`.
- `modules` are the compiled flat modules from `.vitest/sim-dist` — a clean build of `src/`, the
  same `{name: source}` map an upload sends. If the mockup rejects a module key the engine accepts
  (e.g. dotted names), that's a present-but-unusable reason to report, not something to rename
  around.
- `stop()` is not clean: kill child processes on exit; `fileParallelism: false`.
- **No RNG seed** exists, and `world.reset()` adds invader/keeper users → assert **tolerant
  outcomes** ("≥ 2 harvesters by tick 300", "no exceptions in console", "RCL ≥ 2 by tick N"),
  never exact state.
- Emit JSON per scenario: `lastUsedCpu` samples, final Memory, console errors, engine version.

## Tiers — per scenario × engine version, never global
| Tier | Reached when | Licenses |
|---|---|---|
| `sim-booted` | server up, bot added | **nothing** |
| `sim-ticked` | N ticks ran, zero bot exceptions | "loads and runs without throwing **in simulation, engine `<v>`**" |
| `sim-asserted` | the scenario's tolerant outcome assertions held | exactly those asserted criteria, **"in simulation, engine `<v>`"** |

Evidence that ticks ran is not evidence the behaviour is right — only `sim-asserted` licenses an
outcome, and only the outcome asserted.

**Fidelity caveat — always stated.** The simulated engine is the `screeps` version resolved in
`test/sim`, which may differ from the Steam server's `packageVersion` and from the official MMO.
A sim result never licenses "on the live server".

## Report shape (simulation-tester, sim tier)
`simulation-tester` reports the sim tier inside its **`## Simulation pass result`** block:
```text
## Simulation pass result
Sim tier — engine screeps@<v>, isolated-vm@<v>, --no-node-snapshot: required|not required
  scenario "bootstrap-rcl2"  → sim-asserted (300 ticks) · lastUsedCpu p50 <x> / max <y> · Memory <n> B
     licensed: AC2 ("≥2 harvesters by tick 300", in simulation, engine <v>)
  scenario "two-spawns-one-tick" → sim-ticked (50 ticks, 0 exceptions) · assertion failed: … → defect
```
p50/max come from the per-tick `lastUsedCpu` samples; `cpu-performance-reviewer` reads them as
evidence, not as a wall-clock assertion.

## Degrade reasons
- **Retryable:** not installed (`/setup --with-sim`); native build failed (install the build tools
  yourself, then `/setup --with-sim`); ABI mismatch after a Node upgrade (reinstall `test/sim`);
  port in use.
- **Terminal:** exact-state assertions (no RNG seed, invaders present); multi-player interactions;
  official-only APIs; behaviour beyond the simulated horizon; anything about the live server.

Unlicensed criteria stay in the `## User Test Plan` with their reason, or go to the private-server
pass (`private-server-testing`) where a target can license them.

## Sibling skills
`bot-testing` (unit + smoke, the always-on tiers), `private-server-testing` (the live-server
capability), `low-priority-execution` (running the native install and `test:sim`).
