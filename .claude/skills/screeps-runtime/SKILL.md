---
name: screeps-runtime
description: Screeps engine semantics the bot must respect — the isolated-vm sandbox, the engine's strict flat require, CPU and bucket limits, private-server Game.cpu differences, intents and their CPU cost, spawnCreep check order and the id-less spawn stub, Room/Creep constructor pitfalls, Memory parsing and limits, global resets, object lifetime, lodash 3.10 traps, find/terrain/pathing costs, console safety, and where constants come from. Use whenever designing, writing, reviewing or debugging code that runs inside the game loop, or fact-checking an engine claim.
---

# Screeps runtime semantics

What the engine actually does, from engine/driver source and docs.screeps.com (fact-checked
2026-11-28). Where a fact can drift with the server version, the rule says **verify at use-time**
and gives the probe. Engine source of truth: `github.com/screeps/{engine,driver,common}`; for
spec questions cite `@screeps/common/lib/constants.js` or the docs page, never memory.

## 1. The sandbox
- Player code runs in **isolated-vm**, heap ~256 MB (plus the terrain allocation). Read the real
  numbers with `Game.cpu.getHeapStatistics?.()` — it's optional (absent on some servers).
- **No** `process`, `Buffer`, `setTimeout`/`setInterval`, `fetch`, DOM. `global` and `WebAssembly`
  exist. Biome `noNodejsModules` and the production tsconfig (`types: ["screeps","lodash"]`) enforce
  this for `src/`; the smoke harness's `node:vm` context enforces it at load.
- **Runtime:** the official MMO runs Node 24 on all runtime servers since 2026-04-01; the `screeps`
  4.3.3 private-server package requires Node ≥ 22.9. **The Steam-bundled server may lag** — the ES
  target is chosen by `/setup` probe P1 and recorded in CLAUDE.md Project specifics:
  ```sh
  curl -fsS -m 3 http://127.0.0.1:21025/api/version     # parse packageVersion (field is optional)
  ```
  plus, asked of the human in the game console: `typeof Object.groupBy` → `"function"` means
  ES2022 is safe; otherwise fall back to ES2018. Re-check after a server update.

## 2. Modules and `require`
The engine's `require` (driver `requireFn`) is **not** Node's:
- Strips a leading `./` and looks the rest up as a **flat key** in the uploaded module map. Dots in
  names work (`allocator.base`); `../` never resolves; there are no folders or `index` lookup.
  Missing → throws `Unknown module '<name>'`.
- **Circular reference throws** — during load the cache entry is `-1`; re-entry throws
  `Circular reference to module '<name>'`. No partial exports. → zero runtime cycles (see
  `screeps-quality`, D1).
- A module whose evaluation throws is **removed from the cache** and re-evaluated on the next
  `require`.
- `lodash` is pre-seeded in `require.cache` (server lodash 3.10.1) and is also the global `_`.
- The engine calls `require('main')`. Missing `main` throws; **`main` without a `loop` function
  silently skips the tick** — no error, nothing runs. The smoke test asserts
  `typeof exports.loop === "function"`. The cache is rebuilt when the code timestamp changes or
  `main.loop` isn't a function.
- Upload limit: the backend rejects `JSON.stringify(modules).length > 5 MB`.
- **Flat CommonJS today — re-check at use-time.** The fact-check found no ESM/folder-module support
  in current engine code, but absence can't be sourced as permanent. Before relying on it either
  way, read `driver` `requireFn` on master. Keep output flat regardless.
- Binary (`.wasm`) modules: wire format unconfirmed — out of scope until needed (see `deployment`).

## 3. CPU
- Official: limit **20** without unlock (more with CPU unlock/subscription), **bucket ≤ 10,000**,
  `Game.cpu.tickLimit` up to **500** with a full bucket. `Game.cpu.getUsed()` reads 0 in the
  Simulation room.
- **Private server `Game.cpu`** has only `getUsed`, `tickLimit`, `limit`, `bucket`,
  `getHeapStatistics` (optional), `halt` — **no `generatePixel`, `unlock`, `shardLimits`**. If the
  user has no `cpu` field, `limit` and `bucket` are **`Infinity`**. Bucket-aware throttles must
  tolerate `Infinity` (no `bucket / limit` ratios that become `NaN`, no `Infinity` written into
  Memory — it serializes as `null`).
- `@types/screeps` 3.4.0 types `generatePixel` and `unlock` as **always present** — the type system
  won't save you. Feature-detect:
  ```ts
  if (typeof Game.cpu.generatePixel === "function" && Game.cpu.bucket >= PIXEL_CPU_COST) {
    const rc = Game.cpu.generatePixel();
    if (rc !== OK) console.log(`generatePixel returned ${rc}`);
  }
  ```
  `PIXEL_CPU_COST` is 10,000 (9,000 with the Pixelization Deluxe DLC) — read the global,
  don't hard-code. The current repo's `bucket + limit >= 10000` heuristic is suspect.
- Same pattern for `Game.cpu.unlock`, `getHeapStatistics`, `console.logUnsafe`.
- Profiling: **screeps-profiler 3.1.0** (TS standard decorators) is available but not a default —
  wrapping costs CPU even when disabled; gate it behind a Memory flag (toggling needs a global reset).

## 4. Intents and return codes
- Actions **record intents**; state changes after the tick. `OK` means **scheduled**, not done.
  **Check every return code**; handle the `ERR_*` set the design names.
- Intent CPU: `0.2` per intent, charged **once per (object id, intent name) via `intents.set`** (the
  normal action path — repeating the same action on the same object overwrites without a new
  charge). `intents.push`/`pushByName` paths charge **per call**. Don't assume any other action is
  free without reading the engine source.
- Same method twice on one object → **the last call wins**. Conflicting actions in one tick follow
  the pipeline in docs.screeps.com "Simultaneous actions" — re-read that page when an ordering
  question matters. CARRY-using methods see **start-of-tick** energy.
- Actions return `ERR_BUSY` while `spawning`; `move` can return `ERR_TIRED`.

### `spawnCreep` (engine `structures.js`, check order confirmed)
1. bad name/opts or name > 100 chars → `ERR_INVALID_ARGS`
2. `ERR_NAME_EXISTS` (includes names reserved earlier **this tick**)
3. `directions` validation
4. `ERR_NOT_OWNER` → `ERR_BUSY` → `ERR_RCL_NOT_ENOUGH`
5. bad body / more than 50 parts → `ERR_INVALID_ARGS`
6. `ERR_NOT_ENOUGH_ENERGY`
7. `dryRun` → returns `OK` here, before reserving anything
8. then: `Memory.creeps[name]` is set **immediately**, and `Game.creeps[name] = new Creep()`
   **with no id** is inserted for the rest of the tick.

Consequences:
- `spawnCreep` checks `room.energyAvailable` but **doesn't decrement it** — two same-tick spawns in
  one room can both pass the check. Track spent energy yourself within a tick.
- Names like `${role}-${Game.time}` **collide** when two spawns fire in one tick → `ERR_NAME_EXISTS`.
  Add a per-tick counter or spawn name.
- **The id-less stub:** iterating `Game.creeps` after spawning in the same tick yields a creep with
  `id === undefined` whose accessors (`name`, `store`, `memory`, …) **throw**. Guard on `creep.id`
  first, then `creep.spawning`.

## 5. Engine object constructors — don't
- `new Creep(id)`: `room` is set as a plain data property to the registered `Room`; accessors read
  the object's data by `this.id` and **throw** when the id is missing; `memory` is an accessor over
  `Memory.creeps[name]`.
- `new Room(name)`: **not** registered in `Game.rooms`; initializes `energyAvailable = 0` and
  `energyCapacityAvailable = 0`; allocates a `RoomVisual`, a path finder and look caches; and
  **overwrites the module-level `privateStore[name]`** (resetting that room's legacy `findPath`
  cache). Controller/storage/terminal wiring is attached to the registered room only — *observed via
  code reading; confirm in tests* before relying on that detail.
- **Rule: never `new Room(...)`.** Never construct engine objects from id-less or spawning stubs.
  Use `Game.rooms[name]`, `Game.creeps[name]`, `Game.getObjectById(id)`. See `bot-architecture`.

## 6. Memory
- `Memory` is `JSON.parse`d **lazily on first access** each tick (CPU charged to you) and
  re-stringified at end of tick if accessed — cost ∝ size, **every tick**.
- The parsed root has **`__proto__ === null`**: `Memory.hasOwnProperty` doesn't exist. Use
  `key in obj` (or `Object.hasOwn` when the ES2022 lib is in use).
- Limits: **2 MB** Memory; segments 0–99, ≤ 100 KB each, ≤ 10 active via
  `RawMemory.setActiveSegments` (data arrives **next tick**), ≤ 10 saved per tick.
- **Exceptions don't lose state:** the driver catches a thrown user exception, then commits Memory
  and the intents issued before the throw. (Persistence on a CPU **timeout** is unverified — don't
  rely on it.)
- Memory is **per user, not per branch** (`GET /api/user/memory` has no branch parameter). Every
  code branch on the server reads and writes the same Memory. Schema rules: `memory-schema`.

## 7. Global resets and heap
- Causes: code upload, `set-active-branch`, `Game.cpu.halt()`, isolate disposal/heap overflow,
  server restart; **private servers sweep an idle VM after ~3 minutes** unused.
- Detect with a module-top-level `const GLOBAL_BORN = Game.time;` and log it once.
- Heap (module-level) caches are fine for static or slow-changing derived data — terrain,
  CostMatrix, room plans, id lists — **rebuild on miss, TTL/version-keyed, cold-cache tolerant**.
- **Never cache game objects across ticks.** "The Game object is created from scratch … at each
  tick." Cache ids, names, packed positions; re-resolve each tick.

## 8. Lodash 3.10.1 (server-provided)
**v4-only — absent at runtime:** `_.sumBy`, `_.maxBy`, `_.minBy`, `_.uniqBy`, `_.flatMap`,
`_.fromPairs`, `_.toPairs`, `_.keyBy`, `_.orderBy`, `_.head`, `_.tail`, `_.padStart`, `_.truncate`,
`_.pickBy`, `_.omitBy`.

**v3 equivalents:** `_.sum(c, it)`, `_.max(c, it)`, `_.min(c, it)`, `_.uniq(a, it)`, `_.indexBy`,
`_.sortByOrder`, `_.first`, `_.pairs`, `_.zipObject`, `_.pluck`, `_.where`, `_.contains`.

**Traps:** `_.max([])` → `-Infinity`, `_.min([])` → `Infinity` (v4 returns `undefined`).

**Prefer native ES** (`filter/map/some/includes/flat/flatMap`, `Object.values/entries`,
`Object.groupBy` on an ES2022 target). Keep lodash for collection-over-object helpers like
`_.filter(Game.creeps, …)`. `@types/lodash ~3.10` turns v4-only calls into type errors, and the
unit suite runs against real `lodash@3.10.1` (the toolchain-invariants test asserts
`_.sumBy === undefined`).

## 9. Finding, terrain, pathing
- `Room.find(type)` is cached per room+type per tick **before** filters — filtered/derived results
  are not. Memoize them per tick, keyed by `Game.time`.
- `room.getTerrain()` allocates a new `Room.Terrain` each call — cache one per room in heap.
- `moveTo` defaults: `reusePath: 5`, `serializeMemory: true` (writes `_move` into creep memory).
  PathFinder defaults: `maxOps` 2000, `maxRooms` 16, `plainCost` 1, `swampCost` 5,
  `heuristicWeight` 1.2. `CostMatrix.serialize()/deserialize()` exist; keep live matrices in heap.
- **screeps-cartographer 1.8.16** is the maintained movement library (Traveler is unmaintained);
  documented, not a default. Never mix it with `moveTo` on the same creep.
- RoomVisual has no CPU cost beyond serialization, capped at 500 KB per room — still gate it behind
  a debug flag.

## 10. Console and logging
- Since 2026-01-25 `console.log` output is **HTML-escaped** server-side. `console.logUnsafe` is raw,
  and the client can execute HTML/JS from it (hostile creep names and room signs were an attack
  vector). **Never pass untrusted strings to `logUnsafe`** — creep names, signs, Memory edited via
  the UI, other players' anything. Feature-detect it; `src/globals.d.ts` types it optional.
- Logging costs CPU: log levels, rate limits, **no per-creep-per-tick logs** in hot paths.

## 11. Constants
Read constants from the **game globals** in code and from `@screeps/common` constants in tests —
**never hand-copy values** into code or tests. For spec questions cite `constants.js`. Reference
values (fact-checked, for reading designs only): `SOURCE_ENERGY_CAPACITY` 3000 (neutral 1500,
keeper 4000), `ENERGY_REGEN_TIME` 300, `HARVEST_POWER` 2, `CREEP_LIFE_TIME` 1500 (claim 600),
`CREEP_SPAWN_TIME` 3, `BODYPART_COST` move 50 / work 100 / attack 80 / carry 50 / heal 250 /
ranged_attack 150 / tough 10 / claim 600, `MAX_CREEP_SIZE` 50, `CARRY_CAPACITY` 50,
`PIXEL_CPU_COST` 10000.

## 12. Typings gaps (`@types/screeps` 3.4.0)
- No `console` / `console.logUnsafe` → `src/globals.d.ts`.
- `generatePixel`/`unlock` typed as always present → feature-detect anyway.
- `getHeapStatistics` optional; no `RawMemory._parsed` (MemHack, see `memory-schema`).
- Ids: `Id<T>` (string ids are deprecated → `unknown`).

## Sibling skills
`bot-architecture` (how to extend engine objects safely), `memory-schema` (Memory shape and
migrations), `bot-testing` (how these semantics are mocked), `typescript-toolchain` (emit details).
