---
name: bot-architecture
description: How Screeps-Cells structures engine-object behaviour and the tick — the three extension options (A prototype extension, B refreshed composition wrapper, C constrained subclassing) with code sketches and trade-offs, the known findings in the current code, the error-isolation policy options (O1) with the aggregate-rethrow sketch, heap-cache rules, and the rule that an architecture migration is a planned feature, never a refactor. Use when designing or reviewing code that wraps or extends Creep/Room/Structure, touches main.ts loop wiring or error handling, adds a heap cache, or proposes changing the architecture.
---

# Bot architecture

The engine rebuilds every game object from scratch each tick, and its objects carry accessors
that throw on stubs. Architecture here is mostly about **how you attach behaviour to objects you
don't own** without allocation churn, stale references, or shadowed accessors. Engine facts behind
these rules: `screeps-runtime` §4–§7.

## The options (O3) — reviewers weigh, the human decides

The repo today uses **C** (`BaseRoom extends Room`, `BaseCreep extends Creep`,
`WorkerCreep extends BaseCreep`, constructed fresh each tick). The user is **open to challenge**:
`game-mechanics-reviewer` may propose A or B with evidence (allocation, correctness). That's a
**Should-fix** unless the current shape causes a correctness bug. Project specifics records the
current direction.

### A. Prototype extension — reviewers' recommended default
Zero allocation; works directly on `Game.creeps[...]`, so there's no "raw `Creep` vs subclass"
split (which is exactly the `getCreepsByRole` bug class).
```ts
// creep.ext.ts — side-effect module; imported once from main.ts: import "./creep.ext";
declare global {
	interface CreepMemory { targetTask?: Id<Source | StructureController>; }
	interface Creep { cells_targetTask: Id<Source | StructureController> | undefined; }
}

const KEY = "cells_targetTask";
if (!Object.getOwnPropertyDescriptor(Creep.prototype, KEY)) {
	Object.defineProperty(Creep.prototype, KEY, {
		get(this: Creep) { return this.memory.targetTask; },
		set(this: Creep, v: Id<Source | StructureController> | undefined) { this.memory.targetTask = v; },
		configurable: true,
	});
}
export {};
```
Rules: install **once per global** at module load (prototypes survive ticks within a global; a
reset gives a fresh global, and the module re-runs); **prefix every name** (`cells_…`) so a future
engine property can't collide; `configurable: true`; store state in Memory or a heap map keyed by
id, never on the object instance. Unit tests install the extension against the real class stubs
from `bot-testing`.

### B. Composition wrapper, refreshed each tick (Overmind `Zerg` pattern)
Explicit and easy to test; costs one object per creep unless heap-cached.
```ts
export class Worker {
	private creep: Creep | undefined;
	constructor(readonly name: string) {}
	/** Re-resolve from Game every tick. False if the creep is gone, a stub, or still spawning. */
	refresh(): boolean {
		const c = Game.creeps[this.name];
		this.creep = c?.id && !c.spawning ? c : undefined;
		return this.creep !== undefined;
	}
	get targetTask(): Id<Source | StructureController> | undefined {
		return this.creep?.memory.targetTask;
	}
}
```
A heap map `name → Worker` is allowed **only** because the wrapper holds a name and refreshes;
delete entries for dead creeps. A wrapper that holds the `Creep` across ticks without `refresh()`
is the stale-object bug.

### C. Subclassing, constrained (status quo)
Allowed only with all of:
- construct **only** from `Game.*` objects that have an `id` and aren't `spawning`
  (`if (!creep.id || creep.spawning) continue;` — check `id` first, the stub's other accessors throw);
- **never** `new Room(name)` (unregistered, `energyAvailable` 0, resets `privateStore`) — wrap
  `Game.rooms[name]` by composition instead;
- narrow engine members with `declare memory: WorkerCreepMemory;` — **never** an initialized field
  (`public memory = this.memory` becomes an own property shadowing the accessor once
  `useDefineForClassFields` is true); `override` where TS requires it;
- expose wrappers under **new names** (`get baseRoom()`), never re-declare `room`;
- remember `instanceof WorkerCreep` never matches a `Game.creeps` object.

## Known findings in the current code (context, not yet fixed)
From engine-source reading, 2026-11-28; each is a `/fix` candidate with a regression test first:
1. `BaseRoom` is a `new Room(name)` → `energyAvailable` always 0, `storage` undefined →
   `isStockpilingEnergy()` true whenever capacity > 0.
2. **Spawn-tick crash (likely):** `tickCreeps` runs after `tickRooms`; the id-less stub becomes
   `new WorkerCreep(undefined)`; field initializers touch `memory`/`name` → throw → the rest of the
   loop aborts on every spawn tick. Confirm in a test (or sim).
3. `getCreepsByRole` returns raw `Creep`s cast to `BaseCreep` → the subclass `targetTask` accessor is
   absent: reads are `undefined`, writes are lost → allocators over-spawn.
4. Each `BaseCreep` builds `BaseRoom`(s) per tick — allocation plus `privateStore` churn.
5. `HarvesterAllocator.tick()` has `return` where `continue` is meant; a harvest ratio duplicated
   (and different) in `main.ts`; per-creep logs in hot paths; `${role}-${Game.time}` spawn names
   collide when two spawns fire in one tick.

## Error isolation (O1)
Decided at the first design that touches `main.ts`; recorded in Project specifics.
- **Default: isolate and rethrow.** Per-room and per-creep `try/catch`, collect errors, log each
  with its stack, **rethrow an aggregate at the end of `loop`** — one creep can't starve the tick,
  errors still show red in the console, and tests/sims still fail. Memory and earlier intents are
  committed even when the loop throws (`screeps-runtime` §6).
- **Alternative: let it throw.** Simpler, but one bad creep aborts everything after it.
```ts
export function loop(): void {
	const errors: string[] = [];
	const guard = (label: string, fn: () => void): void => {
		try { fn(); } catch (e) {
			const msg = `${label}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`;
			errors.push(msg);
			console.log(msg); // console.log escapes HTML; never logUnsafe here
		}
	};
	migrateMemory(); // first — see memory-schema
	for (const room of Object.values(Game.rooms)) guard(`room ${room.name}`, () => tickRoom(room));
	for (const creep of Object.values(Game.creeps)) {
		if (!creep.id || creep.spawning) continue; // id-less spawn stub / spawning
		guard(`creep ${creep.name}`, () => tickCreep(creep));
	}
	if (errors.length > 0) throw new Error(`${errors.length} error(s) this tick; first: ${errors[0]}`);
}
```
Creep names in the log line are untrusted input — fine for `console.log` (escaped), never for
`logUnsafe`.

## Heap-cache rules
- Cache only **derived, re-derivable** data: terrain, CostMatrix, room plans, id lists, per-tick
  memoized `find` results (keyed by `Game.time`).
- **Rebuild on miss**; key by TTL or a version (e.g. room structure count); tolerate a cold cache
  after any global reset; spread expensive rebuilds across ticks.
- Never store game objects — ids, names, packed positions only.
- A cache is behaviour: give it a unit test that starts cold, and one that survives
  `vi.resetModules()` (see `bot-testing`).

## Other structural rules
- **Build (O2):** multi-file `tsc` into `dist/` is the default (readable traces like
  `allocator.base:42`, no source-map runtime). An esbuild single bundle + ErrorMapper is the
  documented upgrade path when module count grows; adopting it is a planned feature with its own
  use-time verification of the esbuild flags and the `source-map` CPU cost.
- Keep tick logic in pure functions over plain data where possible (allocator math, body planning)
  so it's testable without globals; keep engine calls at the edges.
- Console/global debug helpers (`global.*`) are part of the `code-refactorer` contract: keep them
  under one prefixed namespace, and never rename one without a plan.

## A migration is a feature
Moving between A, B and C changes object identity, Memory access paths and the module graph. It
goes through `/plan` or `/feature` (design ⏸, plan, Memory compatibility, CPU budget, tests) —
**never** through `code-refactorer` or a "cleanup" commit. Reviewers may recommend it; only an
approved plan executes it.

## Sibling skills
`screeps-runtime` (engine semantics), `memory-schema` (where the state lives), `bot-testing`
(stubs that make A/B/C testable).
