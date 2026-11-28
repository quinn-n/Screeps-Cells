---
name: bot-testing
description: How Screeps-Cells is tested with Vitest 5 — the unit/smoke(/sim) projects, the hand-built Screeps globals (real class stubs, constants from @screeps/common, lodash 3.10.1, strictMock, fresh Game/Memory per test), fixture builders and the multi-tick loop, global-reset simulation, deterministic cost proxies instead of wall-clock CPU, fast-check properties, return-code tests, the smoke/load-order harness contract that emulates the engine's strict require, the first regression tests, and the rejected alternatives. Use when writing, reviewing or debugging any test, mapping acceptance criteria to evidence, or reproducing a bug.
---

# Bot testing

Three layers, cheapest first: **unit** (logic under mocked globals), **smoke** (the real compiled
modules loaded the way the engine loads them), and the opt-in **sim** tier (a headless server — see
`headless-simulation`). `npm test` runs unit + smoke and is part of the gate; the sim never is.

## 1. Runner: Vitest 5
- Vitest 5.1.2 at fact-check time (5.0 released 2026-09-03; Node `^22.12 || ^24 || >=26`; peer vite
  `^6.4 || ^7 || ^8`). Vite 8 strips TS with **Oxc** — no TS API needed, **no type-checking**
  (`isolatedModules` semantics). Types are checked by `npm run typecheck`, never `vitest --typecheck`.
  Confirm installed versions with `npm ls vitest vite @vitest/coverage-v8`.
- **Projects** (`vitest.config.ts`): `unit` (`test/unit/**/*.test.ts`,
  `setupFiles: ["test/setup/install-globals.ts"]`, `unstubGlobals: true`); `smoke`
  (`test/smoke/**/*.test.ts`, `globalSetup: ["test/smoke/global-setup.ts"]`); `sim`
  (`test/sim/**/*.test.ts`, `fileParallelism: false`, long `testTimeout`) — present only when
  `test/sim/package.json` exists. Always explicit `include`/`exclude`; the exclude list adds
  `.worktrees/**`, `.claude/**`, `dist/**`, `test/fixtures/**`.
- **Vitest 5 behaviours to remember:** `clearMocks` is on by default; no config lookup in parent
  dirs; outputs live under `.vitest/` (gitignored); an un-awaited `expect(...).resolves/rejects`
  fails the test; a nested `vi.mock` throws; projects `extends: true` by default. Tags exist since
  4.1 (CLI `--tagsFilter`, kebab form accepted). `injectCjsGlobals` and `-p, --project` exist but
  weren't 5.0 changes.
- Coverage: `npm run coverage` (unit project, v8). `@vitest/coverage-v8` is pinned to **exactly**
  the vitest version (its peer is exact).

## 2. The hand-built globals (`test/setup/`)
Existing mock libraries are the wrong shape: `screeps-jest` stubs engine classes as plain objects
(`{prototype:{}}`), so `class BaseRoom extends Room` throws at module load. The studio's harness:
- **`screeps-globals.ts`** — `createScreepsGlobals(fixture)` returns
  `{constants, _, classes, Game, Memory, console, PathFinder, RawMemory}`:
  - **real `class` stubs** for every engine class the code extends or `instanceof`-checks
    (RoomObject, Room, Creep, Structure + the subclasses used, StructureSpawn, Source, RoomPosition,
    Room.Terrain, PathFinder.CostMatrix), hydrated from a per-test fixture registry (a stub
    `Creep(id)` copies its data from the registry, like the engine reads `data(id)`);
  - **constants from `@screeps/common`** (`lib/constants.js` is a require-free CommonJS file). The
    package ships no types, so a static `import` would hit TS7016 under `typecheck`; load it with a
    root-anchored `createRequire`, as the template does:
    ```ts
    import { createRequire } from "node:module";
    import { join } from "node:path";
    const requireFromRoot = createRequire(join(process.cwd(), "package.json"));
    const constants = requireFromRoot("@screeps/common/lib/constants") as Record<string, unknown>;
    ```
    then spread them onto the globals — never hand-typed values;
  - **`lodash@3.10.1`** (exact devDependency) as `_`, so v4-only calls fail in tests as they would
    on the server;
  - **`strictMock<T>()`** — a Proxy whose unmocked property access throws, so a test can't pass by
    reading `undefined`;
  - a **monotonic `Game.cpu.getUsed`** mock, only to exercise bucket/throttle branches.
- **`install-globals.ts`** applies it with `vi.stubGlobal` in `beforeEach`; `unstubGlobals: true`
  removes it after each test. **Fresh `Game` and `Memory` per test.** Set `Game.time` explicitly.
- **Determinism:** inject an RNG or `vi.spyOn(Math, "random").mockReturnValue(…)`; no real clock.
- **Mock fidelity is reviewed.** A stub that behaves unlike the engine (e.g. `spawnCreep`
  decrementing `energyAvailable`, a stub creep that doesn't throw without an id) makes tests lie.
  Engine behaviour reference: `screeps-runtime`.

## 3. Fixtures and the multi-tick loop (`test/setup/fixtures.ts`)
Illustrative shape — read `test/setup/fixtures.ts` for the exact signatures and terrain encoding:
```ts
const room = makeRoom({
	name: "W1N1",
	sources: [{ x: 10, y: 10 }],
	spawn: { x: 25, y: 25 },
	controllerLevel: 2,
	terrain: [/* 50×50 string grid → Room.Terrain stub */],
});
const creep = makeCreep({ name: "h1", room, body: [WORK, CARRY, MOVE], memory: { role: "harvester" } });
runTicks(20, loop); // for t in 1..N: Game.time = t; rebuild Game from the registry; loop()
```
- Rebuild `Game` every tick, keep `Memory` — exactly the engine's lifetime model. A test that keeps
  an object across ticks and passes is modelling a bug.
- **Global reset:** keep `Memory`, `vi.resetModules()`, re-import `main`, continue ticking. Heap
  caches must come back cold and correct.
- **Memory lifecycle:** seed with `Memory = JSON.parse(JSON.stringify(seed))`; after the run assert
  the JSON round-trip deep-equals (recipe in `memory-schema`).

## 4. What to assert
- **Behaviour as observable state:** creep counts, assignments in Memory, intents called (spies on
  `harvest`/`transfer`/`spawnCreep` with arguments), Memory keys — the same surfaces the
  `bot-designer` acceptance criteria name.
- **Return-code tests:** stub an action to return each `ERR_*` the design handles and assert the
  handling (retarget, back off, log once).
- **Cost proxies, never wall-clock:** count `room.find`, `PathFinder.search`, `Game.getObjectById`
  calls with `vi.fn` spies and measure `JSON.stringify(Memory).length`. Assert the per-tick
  ceilings the design's CPU budget implies; `cpu-performance-reviewer` reads these.
- **Properties (fast-check 4.x):** never assign more workers to a source than its access tiles;
  body cost ≤ `energyCapacityAvailable`; spawn requests monotone in the deficit; idempotent within
  a tick. Pure allocator math over plain data is the best target.
- **Snapshot tripwire** for Memory shape (`toMatchSnapshot`) — a diff is a schema change.

## 5. Smoke / load-order harness (the contract)
`test/smoke/` proves the **emitted** code loads and runs the way the engine runs it — no native
code, so it's always in the gate.
1. **`global-setup.ts`** cleans `.vitest/smoke-dist`, then runs
   `./node_modules/.bin/tsc -p tsconfig.json --outDir .vitest/smoke-dist` (the production config).
2. **`screeps-vm.ts`** — `loadModules(modules, globals, entry = "main")`: a `node:vm` context with
   **only** Screeps globals (no `process`, `Buffer`, `setTimeout`, `require`). Its `require`:
   strips `./`; `lodash` → `_`; unknown → throws `Unknown module '<n>'`; a `-1` cache sentinel makes
   re-entry throw `Circular reference to module '<n>'`; a failed eval deletes the cache entry.
   Modules are wrapped as `(function (module, exports, require) { … })`.
3. **`load-order.test.ts`** asserts:
   - the emitted set equals `src/*.ts` minus `.d.ts`, count > 0, flat, no `$`-prefixed names (no
     stale modules, no silent empty build);
   - the JSON payload is < 5 MB;
   - `typeof exports.loop === "function"` (a missing `loop` silently skips ticks on the server);
   - **every module loads as the entry** in a fresh context (latent cycles show up in some orders);
   - `loop()` runs 3 ticks on a minimal fixture without throwing;
   - Memory JSON round-trips;
   - **harness canary:** synthetic `{a: require('./b'), b: require('./a')}` throws `/Circular/` —
     the harness itself can't go soft.
New scenarios (a `main.ts` wiring change, a new module) get a smoke case in the same slice.

## 6. Toolchain invariants (`test/unit/toolchain-invariants.test.ts`)
- Class fields don't define own properties under the test transform (see
  `typescript-toolchain`, `useDefineForClassFields`).
- `@screeps/common` constants load; `_.sumBy === undefined` (lodash 3 really is in use).
A failure here invalidates the suite's model of the engine — stop and report, don't patch around it.

## 7. First regression tests
`/setup` seeds these as `test.todo` entries; `bug-fixer` turns each into a failing test, then fixes:
1. `getCreepsByRole` task persistence across ticks (assignment written in tick 1 is read in tick 2).
2. `HarvesterAllocator.tick()` with **two** rooms (`return` → `continue`).
3. A single source of truth for the harvest ratio (`main.ts` vs the allocator).
4. The spawn-tick id-less stub creep doesn't crash `tickCreeps`.
5. `BaseRoom.energyAvailable` reflects the real room (it's always 0 today).
6. Two spawns in one tick don't collide on `${role}-${Game.time}` names.

## 8. Rejected options (don't re-propose without new evidence)
- **node:test + Node type stripping** — mandatory import extensions, CJS/ESM ambiguity,
  enum/namespace/parameter-property errors; too invasive for this codebase.
- **ts-jest / ts-node** — need the TS JS API (absent in TS 7).
- **Jest (+SWC/esbuild)** — no advantage over Vitest here.
- **screeps-jest** — plain-object class stubs break `extends`.

## Sibling skills
`screeps-quality` (gate and test integrity), `memory-schema` (Memory test recipe),
`headless-simulation` (the sim tier), `screeps-runtime` (what the stubs must imitate).
