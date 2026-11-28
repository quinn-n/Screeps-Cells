---
name: memory-schema
description: How Screeps-Cells types, versions, migrates and bounds its Memory — declare-global augmentation of Memory/CreepMemory/RoomMemory with optional fields and Id<T> ids, the idempotent versioned migration that runs first in the loop, backward tolerance across code branches (Memory is per user, not per branch), bounded growth and dead-creep cleanup, segments, JSON round-trip safety, the test recipe, and when MemHack is allowed. Use whenever adding, renaming or removing a Memory field, writing a migration, reviewing Memory-touching code, or certifying a change SERVER-TEST safe.
---

# Memory schema

Memory is the bot's only durable state, it is parsed and re-serialized every tick you touch it,
and — the fact that drives most rules here — **it is shared by every code branch of the user**.
The live branch, the `/server-test` scratch branch and any branch you restore all read and write
the same JSON. Engine facts: `screeps-runtime` §6.

## 1. Typing
Augment the `@types/screeps` interfaces in **one** file (`src/types.d.ts`, a planner serialization
point):
```ts
declare global {
	interface Memory {
		cells?: { schema: number };
	}
	interface CreepMemory {
		role?: "harvester" | "upgrader";
		targetTask?: Id<Source | StructureController>;
	}
	interface RoomMemory {
		sources?: Id<Source>[];
	}
}
export {};
```
- **Every field optional.** Old Memory, a fresh respawn and another branch's writes all produce
  objects missing your field; the type should force you to handle that.
- **Ids are `Id<T>`** (string ids are deprecated in `@types/screeps` 3.4 → `unknown`).
- Store ids, names, packed positions, numbers, short strings. Never game objects.

## 2. Initializer / migration
One module (e.g. `memory.migrate.ts`), called **first** in `loop()`, idempotent, versioned:
```ts
const SCHEMA = 2;

export function migrateMemory(): void {
	const root = (Memory.cells ??= { schema: 0 });
	if (root.schema >= SCHEMA) return; // cheap steady state; also tolerates a NEWER schema
	if (root.schema < 1) {
		for (const name in Memory.creeps) {
			const m = Memory.creeps[name];
			if (m.role === undefined) m.role = "harvester"; // additive default
		}
	}
	if (root.schema < 2) {
		// additive step 2 …
	}
	root.schema = SCHEMA;
}
```
- `>=`, not `===`: an **older** branch must not "migrate down" Memory a newer branch wrote.
- Each step is additive and safe to re-run. Migration work that is large spreads across ticks
  (do N rooms per tick, record progress in `Memory.cells`).
- Never hasOwnProperty on Memory: the parsed root has a null prototype. Use `key in obj` (or
  `Object.hasOwn` on an ES2022 lib).

## 3. Backward tolerance across branches (the `/server-test` rule)
During a `/server-test` the scratch branch runs your **new** code against the colony's real Memory,
then the session restores the **old** live branch, which then reads whatever the new code wrote.
So both directions must hold:
- **Old code survives the new shape.** Only *add* keys or *widen* values the old code ignores. Don't
  rename, remove, or change the type/meaning of any key the live code reads, and don't write
  Memory root keys the live code depends on.
- **New code survives the old shape.** Never assume the migration ran; read with fallbacks; treat
  every field as possibly missing.
- **Renames are two-phase:** phase 1 writes both keys and reads new-with-fallback-to-old; phase 2
  (a later feature, after phase 1 is live via `/deploy`) drops the old key.
- `game-mechanics-reviewer` certifies this as part of `SERVER-TEST: SAFE`. A change that can't meet
  it is `UNSAFE` and its on-server checks stay in the User Test Plan.
- Restoring Memory itself is **a human act** outside the studio; the session only keeps a forensic
  copy (see `private-server-testing`).

## 4. Bounded growth
- Memory limit **2 MB**; stringify cost is paid every tick. Every map keyed by something that
  churns (creep names, tick numbers, room names you once saw) needs a deletion path.
- Dead-creep cleanup each tick (cheap):
  ```ts
  for (const name in Memory.creeps) if (!(name in Game.creeps)) delete Memory.creeps[name];
  ```
  `spawnCreep` writes `Memory.creeps[name]` immediately, and the spawning creep is present in
  `Game.creeps`, so this never deletes a creep that is being born.
- Logs/history in Memory are ring buffers with a fixed cap.
- `moveTo` with `serializeMemory: true` writes `_move` into creep memory — count it in size budgets.
- Bulk or cold data → **segments**: ids 0–99, ≤ 100 KB each, ≤ 10 active via
  `RawMemory.setActiveSegments` (data arrives **next tick**), ≤ 10 saved per tick. Design for the
  one-tick latency.

## 5. JSON round-trip safety
Only values that survive `JSON.parse(JSON.stringify(x))` unchanged:
- **no** `Map`, `Set`, class instances, functions, game objects, cycles;
- **no** `undefined` values (the key silently disappears), `Infinity`/`NaN` (become `null`) —
  remember private-server `Game.cpu.bucket`/`limit` can be `Infinity`;
- dates as `Game.time` numbers.

## 6. Test recipe (every Memory change)
1. **Round-trip:** seed `Memory = JSON.parse(JSON.stringify(seed))`, run `loop()` for N ticks,
   assert `JSON.parse(JSON.stringify(Memory))` deep-equals `Memory`.
2. **Snapshot tripwire:** `expect(memoryAfterNTicks).toMatchSnapshot()` — a diff means a schema
   change; updating it needs a stated reason (`screeps-quality`).
3. **Migration from old shapes:** keep each historical shape as a typed fixture object under
   `test/unit/` (not `test/fixtures/`, which is excluded from typecheck, lint and Vitest for the
   cycle canary); assert the migration upgrades it, is idempotent (run twice), and leaves a newer
   schema untouched.
4. **Backward tolerance:** run the *old* entry points (or a fixture of what they read) against the
   *new* shape and assert no throw.
5. **Size:** assert `JSON.stringify(Memory).length` stays under the design's budget after N ticks.

Fixture builders and the multi-tick loop live in `bot-testing`.

## 7. MemHack — documented, not a default
MemHack caches the parsed Memory in heap via the undocumented `RawMemory._parsed` to skip the
per-tick parse. Only adopt it **after profiling shows parse cost matters**, behind one module that
runs **first** in `loop`. Costs: it's untyped in `@types/screeps`, and it can overwrite
out-of-band Memory edits made via the UI or API. Adoption is a planned feature.

## Sibling skills
`screeps-runtime` (Memory semantics), `bot-testing` (fixtures, multi-tick loop),
`private-server-testing` (why backward tolerance gates the server pass).
