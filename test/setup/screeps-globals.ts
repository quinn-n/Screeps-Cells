/**
 * Hand-built Screeps engine globals for unit and smoke tests (installed by /setup as
 * test/setup/screeps-globals.ts).
 *
 * Why hand-built: bot code does `class BaseRoom extends Room` / `extends Creep`, so every engine
 * class must be a real, extendable `class` (screeps-jest's plain-object stubs throw at module load).
 * The stubs follow the engine source (@screeps/engine src/game/*.js) where tests can observe it:
 *   - `new Room(name)` defines a non-writable `name`, sets energyAvailable/energyCapacityAvailable to 0
 *     and resets the room's private store; it is NOT the registered `Game.rooms[name]` (no controller).
 *   - Creep/structure data accessors read the tick's object record by `this.id`; with no id they throw
 *     a TypeError like the engine (an id-less stub creep crashes `new WorkerCreep(undefined)`).
 *   - `spawnCreep` follows the engine check order, does not decrement energyAvailable, writes
 *     Memory.creeps[name] and inserts an id-less, spawning stub creep into Game.creeps the same tick.
 *   - Store is a Proxy that returns 0 for absent resources; Memory's root object has a null prototype
 *     (so `Memory.hasOwnProperty` is a bug the tests catch).
 * Constants come from @screeps/common (never hand-copied), lodash is the server's 3.10.1.
 *
 * This file must stay free of Vitest imports: the smoke harness (test/smoke/screeps-vm.ts) passes
 * the same globals into a node:vm context. install-globals.ts does the Vitest wiring.
 *
 * Classes live in a ScreepsRuntime (one "global"), the world is rebuilt per tick. Pass the previous
 * tick's `runtime` to keep prototype extensions installed at module load (same global); create a new
 * runtime to simulate a global reset.
 */
import { createRequire } from "node:module";
import { join } from "node:path";

const requireFromRoot = createRequire(join(process.cwd(), "package.json"));

export type Constants = Readonly<Record<string, unknown>>;

let constantsCache: Constants | undefined;
let lodashCache: _.LoDashStatic | undefined;

/** Engine constants from @screeps/common/lib/constants (require-free CommonJS file). */
export function loadConstants(): Constants {
	if (constantsCache === undefined) {
		const loaded = requireFromRoot("@screeps/common/lib/constants") as Record<
			string,
			unknown
		>;
		constantsCache = Object.freeze({ ...loaded });
	}
	return constantsCache;
}

/** The server's lodash (3.10.x). Refuses a hoisted lodash 4, whose API differs. */
export function loadLodash(): _.LoDashStatic {
	if (lodashCache === undefined) {
		const loaded = requireFromRoot("lodash") as _.LoDashStatic;
		if (!String(loaded.VERSION).startsWith("3.")) {
			throw new Error(
				`test globals need lodash 3.10.x (the server's), found ${loaded.VERSION}. Install lodash@3.10.1 as a devDependency.`,
			);
		}
		lodashCache = loaded;
	}
	return lodashCache;
}

function k(name: string): number {
	const value = loadConstants()[name];
	if (typeof value !== "number") {
		throw new Error(`constant ${name} is not a number in @screeps/common`);
	}
	return value;
}

/** An engine-shaped object record (like runtimeData.roomObjects[id]). */
export interface ObjectRecord {
	id: string;
	type: string;
	room: string;
	x: number;
	y: number;
	user?: string;
	[field: string]: unknown;
}

export interface RoomRecord {
	name: string;
	/** Overrides the value computed from spawn + extension stores. */
	energyAvailable?: number;
	energyCapacityAvailable?: number;
	/** 50 rows of 50 chars: '#' or 'w' = wall, '~' or 's' = swamp, anything else = plain. */
	terrain?: readonly string[];
}

export interface WorldFixture {
	time?: number;
	userId?: string;
	username?: string;
	rooms?: readonly RoomRecord[];
	objects?: readonly ObjectRecord[];
	memory?: Record<string, unknown>;
	cpu?: {
		limit?: number;
		tickLimit?: number;
		bucket?: number;
		/** "private" (default) has no generatePixel/unlock/shardLimits, like a vanilla private server. */
		variant?: "private" | "official";
		/** getUsed() grows by this much per call (monotonic). Default 0.05. */
		usedPerCall?: number;
	};
	/** Force the return code of an action by method name, e.g. { harvest: ERR_NOT_IN_RANGE }. */
	actionResults?: Readonly<Record<string, number>>;
}

export interface Intent {
	id: string | undefined;
	name: string;
	args: unknown[];
}

export interface LogEntry {
	message: string;
	escape: boolean;
}

/** Deterministic cost proxies; assert these instead of wall-clock CPU. */
export interface CostCounters {
	find: number;
	findByType: Record<number, number>;
	getObjectById: number;
	pathFinderSearch: number;
	moveTo: number;
	findClosestByPath: number;
	lookForAtArea: number;
	getTerrain: number;
	/** `new Room(name)` calls made by bot code (each resets that room's private store). */
	roomConstructed: number;
	cpuGetUsed: number;
}

interface World {
	time: number;
	userId: string;
	username: string;
	fixture: WorldFixture;
	records: Map<string, ObjectRecord>;
	roomRecords: Map<string, RoomRecord>;
	instances: Map<string, object>;
	rooms: Map<string, object>;
	game: Record<string, unknown>;
	memory: Record<string, unknown>;
	intents: Intent[];
	logs: LogEntry[];
	calls: CostCounters;
	createdCreepNames: string[];
	privateStore: Record<string, object>;
	cpuUsed: number;
	registering: boolean;
}

export interface ScreepsRuntime {
	readonly classes: EngineClasses;
	world: World;
}

export interface ScreepsGlobals {
	runtime: ScreepsRuntime;
	constants: Constants;
	_: _.LoDashStatic;
	classes: EngineClasses;
	Game: Game;
	Memory: Memory;
	console: {
		log(...args: unknown[]): void;
		logUnsafe(...args: unknown[]): void;
	};
	PathFinder: PathFinder;
	RawMemory: RawMemory;
	intents: Intent[];
	logs: LogEntry[];
	calls: CostCounters;
}

/** JSON round-trip like the engine's end-of-tick commit; the parsed root has a null prototype. */
export function commitMemory(memory: unknown): Record<string, unknown> {
	const parsed = JSON.parse(JSON.stringify(memory ?? {})) as Record<
		string,
		unknown
	>;
	Object.setPrototypeOf(parsed, null);
	return parsed;
}

const ALWAYS_ALLOWED = new Set<PropertyKey>(["then", "toJSON"]);

/**
 * A Proxy over `partial` that throws on access to anything not provided, so a test fails loudly
 * when bot code touches an engine API the harness doesn't model. `in` reports honestly.
 * Don't use it for objects bot code feature-detects (Game.cpu): there, absent must read undefined.
 */
export function strictMock<T extends object>(
	partial: Partial<T>,
	label: string,
): T {
	return new Proxy(partial, {
		get(target, prop, receiver) {
			if (
				typeof prop === "symbol" ||
				ALWAYS_ALLOWED.has(prop) ||
				prop in target
			) {
				return Reflect.get(target, prop, receiver);
			}
			throw new Error(
				`strictMock(${label}): '${String(prop)}' is not modeled by the test harness; add it to the mock or fixture.`,
			);
		},
	}) as T;
}

function emptyCounters(): CostCounters {
	return {
		find: 0,
		findByType: {},
		getObjectById: 0,
		pathFinderSearch: 0,
		moveTo: 0,
		findClosestByPath: 0,
		lookForAtArea: 0,
		getTerrain: 0,
		roomConstructed: 0,
		cpuGetUsed: 0,
	};
}

function formatLogArgs(args: unknown[]): string {
	return args
		.map((item) => {
			if (item === undefined) {
				return "undefined";
			}
			if (item !== null && typeof item === "object" && "toString" in item) {
				return String(item);
			}
			if (item !== null && typeof item !== "object") {
				return String(item);
			}
			return JSON.stringify(item);
		})
		.join(" ");
}

type DataGetter = (record: ObjectRecord, id: string) => unknown;

const ACTIONS = [
	"attack",
	"attackController",
	"build",
	"cancelOrder",
	"claimController",
	"dismantle",
	"drop",
	"generateSafeMode",
	"harvest",
	"heal",
	"move",
	"moveByPath",
	"notifyWhenAttacked",
	"pickup",
	"pull",
	"rangedAttack",
	"rangedHeal",
	"rangedMassAttack",
	"repair",
	"reserveController",
	"say",
	"signController",
	"suicide",
	"transfer",
	"upgradeController",
	"withdraw",
] as const;

const STRUCTURE_TYPES = new Set([
	"spawn",
	"extension",
	"road",
	"constructedWall",
	"rampart",
	"keeperLair",
	"portal",
	"controller",
	"link",
	"storage",
	"tower",
	"observer",
	"powerBank",
	"powerSpawn",
	"extractor",
	"lab",
	"terminal",
	"container",
	"nuker",
	"factory",
	"invaderCore",
]);

function makeRuntimeClasses(rt: { world: World }) {
	const data = (id: string | undefined): ObjectRecord | undefined =>
		id === undefined ? undefined : rt.world.records.get(id);

	function defineDataProps(
		proto: object,
		props: Record<string, DataGetter>,
	): void {
		for (const [name, getter] of Object.entries(props)) {
			Object.defineProperty(proto, name, {
				configurable: true,
				enumerable: true,
				get(this: { id?: string }) {
					// Like the engine: a missing record throws a TypeError on property access.
					return getter(data(this.id) as ObjectRecord, this.id as string);
				},
			});
		}
	}

	function recordIntent(id: string | undefined, name: string, args: unknown[]) {
		rt.world.intents.push({ id, name, args });
		return rt.world.fixture.actionResults?.[name] ?? k("OK");
	}

	class RoomPosition {
		declare x: number;
		declare y: number;
		declare roomName: string;

		constructor(x: number, y: number, roomName: string) {
			this.x = x;
			this.y = y;
			this.roomName = roomName;
		}

		private static of(target: unknown): RoomPosition | undefined {
			if (target instanceof RoomPosition) {
				return target;
			}
			if (target !== null && typeof target === "object" && "pos" in target) {
				const pos = (target as { pos: unknown }).pos;
				return pos instanceof RoomPosition ? pos : undefined;
			}
			return undefined;
		}

		getRangeTo(target: unknown, y?: number): number {
			const other =
				typeof target === "number" && y !== undefined
					? new RoomPosition(target, y, this.roomName)
					: RoomPosition.of(target);
			if (other === undefined || other.roomName !== this.roomName) {
				return Number.POSITIVE_INFINITY;
			}
			return Math.max(Math.abs(other.x - this.x), Math.abs(other.y - this.y));
		}

		inRangeTo(target: unknown, range: number): boolean {
			return this.getRangeTo(target) <= range;
		}

		isNearTo(target: unknown): boolean {
			return this.getRangeTo(target) <= 1;
		}

		isEqualTo(target: unknown): boolean {
			return this.getRangeTo(target) === 0;
		}

		private candidates(source: unknown): unknown[] {
			if (Array.isArray(source)) {
				return source;
			}
			const room = rt.world.rooms.get(this.roomName) as
				| { find(type: number): unknown[] }
				| undefined;
			return room === undefined ? [] : room.find(source as number);
		}

		findInRange(
			source: unknown,
			range: number,
			opts?: { filter?: unknown },
		): unknown[] {
			const list = applyFilter(this.candidates(source), opts?.filter);
			return list.filter((item) => this.getRangeTo(item) <= range);
		}

		findClosestByRange(
			source: unknown,
			opts?: { filter?: unknown },
		): unknown | null {
			const list = applyFilter(this.candidates(source), opts?.filter);
			let best: unknown = null;
			let bestRange = Number.POSITIVE_INFINITY;
			for (const item of list) {
				const range = this.getRangeTo(item);
				if (range < bestRange) {
					best = item;
					bestRange = range;
				}
			}
			return best;
		}

		/** Approximated by range (no pathfinding in unit tests); counted as a cost proxy. */
		findClosestByPath(
			source: unknown,
			opts?: { filter?: unknown },
		): unknown | null {
			rt.world.calls.findClosestByPath++;
			return this.findClosestByRange(source, opts);
		}
	}

	function applyFilter(list: unknown[], filter: unknown): unknown[] {
		if (filter === undefined) {
			return list;
		}
		if (typeof filter === "function") {
			return list.filter((item, index) =>
				Boolean((filter as (o: unknown, i: number) => unknown)(item, index)),
			);
		}
		return loadLodash().filter(list, filter as object) as unknown[];
	}

	class RoomObject {
		declare room: unknown;
		declare pos: RoomPosition;

		constructor(x?: number, y?: number, roomName?: string) {
			if (roomName !== undefined) {
				initRoomObject(this, x as number, y as number, roomName);
			}
		}
	}

	function initRoomObject(
		target: object,
		x: number,
		y: number,
		roomName: string,
	): void {
		Object.assign(target, {
			room: rt.world.rooms.get(roomName),
			pos: new RoomPosition(x, y, roomName),
		});
	}

	function positionOf(id: string | undefined): [number?, number?, string?] {
		if (id === undefined) {
			return [];
		}
		const record = data(id) as ObjectRecord;
		return [record.x, record.y, record.room];
	}

	class Store {
		constructor(record: {
			store?: Record<string, number>;
			storeCapacity?: number;
			storeCapacityResource?: Record<string, number>;
		}) {
			const contents = record.store ?? {};
			const sum = () => Object.values(contents).reduce((a, b) => a + b, 0);
			const capacityFor = (resource: string | undefined): number => {
				const restricted = record.storeCapacityResource;
				const restrictedSum = restricted
					? Object.values(restricted).reduce((a, b) => a + b, 0)
					: 0;
				return (
					(resource !== undefined && restricted?.[resource]) ||
					Math.max(0, (record.storeCapacity ?? 0) - restrictedSum)
				);
			};
			for (const [resource, amount] of Object.entries(contents)) {
				if (amount) {
					(this as Record<string, unknown>)[resource] = amount;
				}
			}
			Object.defineProperties(this, {
				getCapacity: {
					value(resource?: string) {
						if (!resource) {
							return record.storeCapacityResource
								? null
								: record.storeCapacity || null;
						}
						return capacityFor(resource) || null;
					},
				},
				getUsedCapacity: {
					value(resource?: string) {
						if (!resource) {
							if (record.storeCapacityResource && capacityFor(resource) === 0) {
								return null;
							}
							return sum();
						}
						return (
							contents[resource] ||
							(record.storeCapacityResource && capacityFor(resource) === 0
								? null
								: 0)
						);
					},
				},
				getFreeCapacity: {
					value(this: Store, resource?: string) {
						const self = this as unknown as {
							getCapacity(r?: string): number | null;
							getUsedCapacity(r?: string): number | null;
						};
						if (capacityFor(resource) === 0) {
							return null;
						}
						const capacity = self.getCapacity(resource);
						if (!capacity) {
							return null;
						}
						if (record.storeCapacityResource) {
							return capacity - (self.getUsedCapacity(resource) ?? 0);
						}
						return capacity - sum();
					},
				},
				toString: { value: () => "[store]" },
			});
			const resources = new Set(
				(loadConstants().RESOURCES_ALL as string[] | undefined) ?? [],
			);
			// biome-ignore lint/correctness/noConstructorReturn: the engine's Store constructor returns this Proxy (store.js); mirroring it keeps `store[resource] === 0` semantics for absent resources.
			return new Proxy(this, {
				get(target, name, receiver) {
					const value = Reflect.get(target, name, receiver);
					if (value !== undefined) {
						return value;
					}
					return typeof name === "string" && resources.has(name)
						? 0
						: undefined;
				},
			});
		}
	}

	class RoomVisual {
		declare roomName: string | undefined;

		constructor(roomName?: string) {
			this.roomName = roomName;
		}
		circle(): this {
			return this;
		}
		line(): this {
			return this;
		}
		rect(): this {
			return this;
		}
		poly(): this {
			return this;
		}
		text(): this {
			return this;
		}
		clear(): this {
			return this;
		}
		getSize(): number {
			return 0;
		}
		export(): string {
			return "";
		}
		import(): this {
			return this;
		}
	}

	class Terrain {
		declare roomName: string;

		constructor(roomName: string) {
			this.roomName = roomName;
		}

		get(x: number, y: number): number {
			const row = rt.world.roomRecords.get(this.roomName)?.terrain?.[y] ?? "";
			const cell = row[x] ?? ".";
			if (cell === "#" || cell === "w") {
				return k("TERRAIN_MASK_WALL");
			}
			if (cell === "~" || cell === "s") {
				return k("TERRAIN_MASK_SWAMP");
			}
			return 0;
		}

		getRawBuffer(): Uint8Array {
			const buffer = new Uint8Array(2500);
			for (let y = 0; y < 50; y++) {
				for (let x = 0; x < 50; x++) {
					buffer[y * 50 + x] = this.get(x, y);
				}
			}
			return buffer;
		}
	}

	function selectForFind(type: number, world: World, roomName: string) {
		const me = world.userId;
		const inRoom = [...world.records.values()].filter(
			(r) => r.room === roomName,
		);
		const owned = (r: ObjectRecord) => r.user !== undefined;
		const mine = (r: ObjectRecord) => r.user === me;
		const isStructure = (r: ObjectRecord) => STRUCTURE_TYPES.has(r.type);
		const table: Record<number, (r: ObjectRecord) => boolean> = {
			[k("FIND_CREEPS")]: (r) => r.type === "creep",
			[k("FIND_MY_CREEPS")]: (r) => r.type === "creep" && mine(r),
			[k("FIND_HOSTILE_CREEPS")]: (r) => r.type === "creep" && !mine(r),
			[k("FIND_SOURCES")]: (r) => r.type === "source",
			[k("FIND_SOURCES_ACTIVE")]: (r) =>
				r.type === "source" && Number(r.energy) > 0,
			[k("FIND_STRUCTURES")]: isStructure,
			[k("FIND_MY_STRUCTURES")]: (r) => isStructure(r) && mine(r),
			[k("FIND_HOSTILE_STRUCTURES")]: (r) =>
				isStructure(r) && owned(r) && !mine(r),
			[k("FIND_MY_SPAWNS")]: (r) => r.type === "spawn" && mine(r),
			[k("FIND_HOSTILE_SPAWNS")]: (r) =>
				r.type === "spawn" && owned(r) && !mine(r),
			[k("FIND_CONSTRUCTION_SITES")]: (r) => r.type === "constructionSite",
			[k("FIND_MY_CONSTRUCTION_SITES")]: (r) =>
				r.type === "constructionSite" && mine(r),
			[k("FIND_DROPPED_RESOURCES")]: (r) => r.type === "energy",
			[k("FIND_MINERALS")]: (r) => r.type === "mineral",
			[k("FIND_TOMBSTONES")]: (r) => r.type === "tombstone",
			[k("FIND_RUINS")]: (r) => r.type === "ruin",
		};
		const predicate = table[type];
		if (predicate === undefined) {
			throw new Error(
				`Room.find(${type}) is not modeled by the test harness; extend selectForFind in test/setup/screeps-globals.ts.`,
			);
		}
		return inRoom.filter(predicate);
	}

	/** Object look types (LOOK_* values from @screeps/common) mapped to their records. */
	function lookPredicate(type: string): (r: ObjectRecord) => boolean {
		const c = loadConstants();
		const table: Record<string, (r: ObjectRecord) => boolean> = {
			[String(c.LOOK_STRUCTURES)]: (r) => STRUCTURE_TYPES.has(r.type),
			[String(c.LOOK_CREEPS)]: (r) => r.type === "creep",
			[String(c.LOOK_SOURCES)]: (r) => r.type === "source",
			[String(c.LOOK_CONSTRUCTION_SITES)]: (r) => r.type === "constructionSite",
			[String(c.LOOK_MINERALS)]: (r) => r.type === "mineral",
			[String(c.LOOK_ENERGY)]: (r) => r.type === "energy",
			[String(c.LOOK_TOMBSTONES)]: (r) => r.type === "tombstone",
			[String(c.LOOK_RUINS)]: (r) => r.type === "ruin",
		};
		const predicate = table[type];
		if (predicate === undefined) {
			throw new Error(
				`Room.lookForAtArea('${type}') is not modeled by the test harness; extend lookPredicate in test/setup/screeps-globals.ts.`,
			);
		}
		return predicate;
	}

	class Room {
		declare readonly name: string;
		declare energyAvailable: number;
		declare energyCapacityAvailable: number;
		declare visual: RoomVisual;
		declare controller: unknown;
		declare storage: unknown;
		declare terminal: unknown;

		static Terrain = Terrain;

		constructor(name: string) {
			Object.defineProperty(this, "name", { value: name, enumerable: true });
			this.energyAvailable = 0;
			this.energyCapacityAvailable = 0;
			this.visual = new RoomVisual(name);
			rt.world.privateStore[name] = {};
			if (!rt.world.registering) {
				rt.world.calls.roomConstructed++;
			}
		}

		find(type: number, opts?: { filter?: unknown }): unknown[] {
			const world = rt.world;
			world.calls.find++;
			world.calls.findByType[type] = (world.calls.findByType[type] ?? 0) + 1;
			const records = selectForFind(type, world, this.name);
			return applyFilter(
				records.map((r) => instanceFor(r)),
				opts?.filter,
			);
		}

		/**
		 * The asArray form only, like the engine's (docs.screeps.com Room.lookForAtArea):
		 * `[{ x, y, [type]: object }]` for each object of `type` with top <= y <= bottom and
		 * left <= x <= right (bounds inclusive). The nested `{ [y]: { [x]: [...] } }` form and
		 * LOOK_TERRAIN are not modeled and throw, so a test can't pass on an unmodeled shape.
		 */
		lookForAtArea(
			type: string,
			top: number,
			left: number,
			bottom: number,
			right: number,
			asArray?: boolean,
		): unknown[] {
			const world = rt.world;
			world.calls.lookForAtArea++;
			if (asArray !== true) {
				throw new Error(
					"Room.lookForAtArea without asArray=true is not modeled by the test harness; extend it in test/setup/screeps-globals.ts.",
				);
			}
			const predicate = lookPredicate(type);
			return [...world.records.values()]
				.filter(
					(r) =>
						r.room === this.name &&
						predicate(r) &&
						r.y >= top &&
						r.y <= bottom &&
						r.x >= left &&
						r.x <= right,
				)
				.map((r) => ({ x: r.x, y: r.y, [type]: instanceFor(r) }));
		}

		getTerrain(): Terrain {
			rt.world.calls.getTerrain++;
			return new Terrain(this.name);
		}

		getPositionAt(x: number, y: number): RoomPosition {
			return new RoomPosition(x, y, this.name);
		}
	}

	Object.defineProperty(Room.prototype, "memory", {
		configurable: true,
		get(this: Room) {
			const memory = rt.world.memory as { rooms?: Record<string, unknown> };
			if (memory.rooms === undefined) {
				memory.rooms = {};
			}
			memory.rooms[this.name] ??= {};
			return memory.rooms[this.name];
		},
		set(this: Room, value: unknown) {
			const memory = rt.world.memory as { rooms?: Record<string, unknown> };
			if (memory.rooms === undefined) {
				memory.rooms = {};
			}
			memory.rooms[this.name] = value;
		},
	});

	class Creep extends RoomObject {
		declare id: string;
		declare readonly name: string;
		declare readonly my: boolean;
		declare readonly spawning: boolean;
		declare readonly body: { type: string; hits: number }[];
		declare readonly store: Store;

		constructor(id?: string) {
			super(...positionOf(id));
			if (id) {
				this.id = id;
			}
		}

		getActiveBodyparts(type: string): number {
			return this.body.filter((part) => part.type === type && part.hits > 0)
				.length;
		}

		moveTo(...args: unknown[]): number {
			rt.world.calls.moveTo++;
			return recordIntent(this.id, "moveTo", args);
		}
	}

	defineDataProps(Creep.prototype, {
		name: (o) => o.name,
		body: (o) => o.body,
		my: (o) => o.user === rt.world.userId,
		owner: (o) => ({
			username: o.user === rt.world.userId ? rt.world.username : o.user,
		}),
		spawning: (o) => Boolean(o.spawning),
		ticksToLive: (o) =>
			typeof o.ageTime === "number" ? o.ageTime - rt.world.time : undefined,
		carryCapacity: (o) => o.storeCapacity,
		store: (o) => new Store(o as ConstructorParameters<typeof Store>[0]),
		carry: (o) => new Store(o as ConstructorParameters<typeof Store>[0]),
		fatigue: (o) => o.fatigue ?? 0,
		hits: (o) => o.hits,
		hitsMax: (o) => o.hitsMax,
	});

	Object.defineProperty(Creep.prototype, "memory", {
		configurable: true,
		get(this: Creep) {
			if (this.id && !this.my) {
				return undefined;
			}
			const memory = rt.world.memory as { creeps?: Record<string, unknown> };
			if (memory.creeps === undefined) {
				memory.creeps = {};
			}
			memory.creeps[this.name] ??= {};
			return memory.creeps[this.name];
		},
		set(this: Creep, value: unknown) {
			if (this.id && !this.my) {
				throw new Error("Could not set other player's creep memory");
			}
			const memory = rt.world.memory as { creeps?: Record<string, unknown> };
			if (memory.creeps === undefined) {
				memory.creeps = {};
			}
			memory.creeps[this.name] = value;
		},
	});

	for (const action of ACTIONS) {
		Object.defineProperty(Creep.prototype, action, {
			configurable: true,
			writable: true,
			value(this: Creep, ...args: unknown[]) {
				return recordIntent(this.id, action, args);
			},
		});
	}

	class Source extends RoomObject {
		declare id: string;

		constructor(id: string) {
			super(...positionOf(id));
			this.id = id;
		}
	}

	defineDataProps(Source.prototype, {
		energy: (o) => o.energy,
		energyCapacity: (o) => o.energyCapacity,
		ticksToRegeneration: (o) => o.ticksToRegeneration,
	});

	class Structure extends RoomObject {
		declare id: string;

		constructor(id: string) {
			super(...positionOf(id));
			this.id = id;
		}
	}

	defineDataProps(Structure.prototype, {
		structureType: (o) => o.type,
		hits: (o) => o.hits,
		hitsMax: (o) => o.hitsMax,
	});

	class OwnedStructure extends Structure {}

	defineDataProps(OwnedStructure.prototype, {
		my: (o) => o.user === rt.world.userId,
		owner: (o) =>
			o.user === undefined
				? undefined
				: {
						username: o.user === rt.world.userId ? rt.world.username : o.user,
					},
	});

	const storeProp: Record<string, DataGetter> = {
		store: (o) => new Store(o as ConstructorParameters<typeof Store>[0]),
	};

	class StructureController extends OwnedStructure {}
	defineDataProps(StructureController.prototype, {
		level: (o) => o.level ?? 0,
		progress: (o) => o.progress,
		progressTotal: (o) => o.progressTotal,
		ticksToDowngrade: (o) => o.ticksToDowngrade,
		safeModeAvailable: (o) => o.safeModeAvailable ?? 0,
	});

	class StructureSpawn extends OwnedStructure {
		spawnCreep(
			body: unknown,
			name: unknown,
			options: Record<string, unknown> = {},
		): number {
			const world = rt.world;
			const forced = world.fixture.actionResults?.spawnCreep;
			if (forced !== undefined) {
				world.intents.push({
					id: this.id,
					name: "spawnCreep",
					args: [body, name, options],
				});
				return forced;
			}
			if (!name || options === null || typeof options !== "object") {
				return k("ERR_INVALID_ARGS");
			}
			const creepName = String(name);
			if (creepName.length > 100) {
				return k("ERR_INVALID_ARGS");
			}
			const creeps = world.game.creeps as Record<string, unknown>;
			if (creeps[creepName] || world.createdCreepNames.includes(creepName)) {
				return k("ERR_NAME_EXISTS");
			}
			if (options.directions !== undefined) {
				const directions = options.directions;
				if (
					!Array.isArray(directions) ||
					directions.length === 0 ||
					!directions.every((d) => Number.isInteger(+d) && +d >= 1 && +d <= 8)
				) {
					return k("ERR_INVALID_ARGS");
				}
			}
			const self = this as unknown as { my: boolean; room: Room };
			if (!self.my) {
				return k("ERR_NOT_OWNER");
			}
			const record = data(this.id) as ObjectRecord;
			if (record.spawning) {
				return k("ERR_BUSY");
			}
			if (record.off) {
				return k("ERR_RCL_NOT_ENOUGH");
			}
			const parts = loadConstants().BODYPARTS_ALL as string[];
			if (
				!Array.isArray(body) ||
				body.length === 0 ||
				body.length > k("MAX_CREEP_SIZE") ||
				!body.every((part) => parts.includes(part as string))
			) {
				return k("ERR_INVALID_ARGS");
			}
			const costs = loadConstants().BODYPART_COST as Record<string, number>;
			const cost = (body as string[]).reduce(
				(sum, part) => sum + (costs[part] ?? 0),
				0,
			);
			if (self.room.energyAvailable < cost) {
				return k("ERR_NOT_ENOUGH_ENERGY");
			}
			if (options.dryRun) {
				return k("OK");
			}
			world.createdCreepNames.push(creepName);
			const memory = world.memory as { creeps?: Record<string, unknown> };
			if (memory.creeps === undefined) {
				memory.creeps = {};
			}
			memory.creeps[creepName] =
				options.memory ?? memory.creeps[creepName] ?? {};

			// The engine inserts an id-less, spawning stub creep the same tick (structures.js).
			const stub = new Creep();
			const spawnPos = (this as unknown as { pos: RoomPosition }).pos;
			initRoomObject(stub, spawnPos.x, spawnPos.y, spawnPos.roomName);
			const carryCapacity =
				(body as string[]).filter((part) => part === "carry").length *
				k("CARRY_CAPACITY");
			Object.defineProperties(stub, {
				name: { enumerable: true, get: () => creepName },
				spawning: { enumerable: true, get: () => true },
				my: { enumerable: true, get: () => true },
				body: {
					enumerable: true,
					get: () => (body as string[]).map((type) => ({ type, hits: 100 })),
				},
				owner: { enumerable: true, get: () => ({ username: world.username }) },
				ticksToLive: { enumerable: true, get: () => k("CREEP_LIFE_TIME") },
				carryCapacity: { enumerable: true, get: () => carryCapacity },
				carry: { enumerable: true, get: () => ({ energy: 0 }) },
				store: {
					enumerable: true,
					get: () => new Store({ store: {}, storeCapacity: carryCapacity }),
				},
			});
			creeps[creepName] = stub;
			world.intents.push({
				id: this.id,
				name: "spawnCreep",
				args: [body, creepName, options],
			});
			return k("OK");
		}
	}
	defineDataProps(StructureSpawn.prototype, {
		...storeProp,
		name: (o) => o.name,
		spawning: (o) => o.spawning ?? null,
	});

	class StructureExtension extends OwnedStructure {}
	defineDataProps(StructureExtension.prototype, storeProp);
	class StructureStorage extends OwnedStructure {}
	defineDataProps(StructureStorage.prototype, storeProp);
	class StructureTower extends OwnedStructure {}
	defineDataProps(StructureTower.prototype, storeProp);
	class StructureLink extends OwnedStructure {}
	defineDataProps(StructureLink.prototype, {
		...storeProp,
		cooldown: (o) => o.cooldown ?? 0,
	});
	class StructureContainer extends Structure {}
	defineDataProps(StructureContainer.prototype, storeProp);

	/** Engine decay countdown (structures.js): nextDecayTime, else decayTime, minus Game.time. */
	const decayProp: Record<string, DataGetter> = {
		ticksToDecay: (o) => {
			const at = Number(o.nextDecayTime) || Number(o.decayTime);
			return at ? at - rt.world.time : undefined;
		},
	};

	/** Owner-walkable; others may walk it only when isPublic (engine movement.js). */
	class StructureRampart extends OwnedStructure {}
	defineDataProps(StructureRampart.prototype, {
		...decayProp,
		isPublic: (o) => Boolean(o.isPublic),
	});
	/** Record type "constructedWall": an unowned Structure, not an OwnedStructure. */
	class StructureWall extends Structure {}
	defineDataProps(StructureWall.prototype, {
		ticksToLive: (o) => o.ticksToLive,
	});
	class StructureRoad extends Structure {}
	defineDataProps(StructureRoad.prototype, decayProp);

	class Mineral extends RoomObject {
		declare id: string;

		constructor(id: string) {
			super(...positionOf(id));
			this.id = id;
		}
	}
	defineDataProps(Mineral.prototype, {
		mineralType: (o) => o.mineralType,
		mineralAmount: (o) => o.mineralAmount,
		density: (o) => o.density,
		// Like the engine: undefined while the mineral still has an amount (no regen scheduled).
		ticksToRegeneration: (o) =>
			o.nextRegenerationTime
				? Number(o.nextRegenerationTime) - rt.world.time
				: undefined,
	});

	/** A RoomObject, not a Structure: FIND_STRUCTURES / LOOK_STRUCTURES never return it. */
	class ConstructionSite extends RoomObject {
		declare id: string;

		constructor(id: string) {
			super(...positionOf(id));
			this.id = id;
		}
	}
	defineDataProps(ConstructionSite.prototype, {
		my: (o) => o.user === rt.world.userId,
		owner: (o) => ({
			username: o.user === rt.world.userId ? rt.world.username : o.user,
		}),
		progress: (o) => o.progress,
		progressTotal: (o) => o.progressTotal,
		structureType: (o) => o.structureType,
	});

	class CostMatrix {
		declare _bits: Uint8Array;

		constructor() {
			this._bits = new Uint8Array(2500);
		}
		set(x: number, y: number, cost: number): void {
			this._bits[x * 50 + y] = cost;
		}
		get(x: number, y: number): number {
			return this._bits[x * 50 + y] ?? 0;
		}
		clone(): CostMatrix {
			const copy = new CostMatrix();
			copy._bits = new Uint8Array(this._bits);
			return copy;
		}
		serialize(): number[] {
			return [...this._bits];
		}
		static deserialize(data: number[]): CostMatrix {
			const matrix = new CostMatrix();
			matrix._bits = Uint8Array.from(data);
			return matrix;
		}
	}

	const byType: Record<string, new (id: string) => object> = {
		creep: Creep,
		source: Source,
		spawn: StructureSpawn,
		controller: StructureController,
		extension: StructureExtension,
		storage: StructureStorage,
		container: StructureContainer,
		tower: StructureTower,
		link: StructureLink,
		rampart: StructureRampart,
		constructedWall: StructureWall,
		road: StructureRoad,
		mineral: Mineral,
		constructionSite: ConstructionSite,
	};

	function instanceFor(record: ObjectRecord): object {
		const world = rt.world;
		const cached = world.instances.get(record.id);
		if (cached !== undefined) {
			return cached;
		}
		const Ctor = byType[record.type];
		if (Ctor === undefined) {
			throw new Error(
				`test harness has no class for object type '${record.type}' (id ${record.id}); add one in test/setup/screeps-globals.ts.`,
			);
		}
		const instance = new Ctor(record.id);
		world.instances.set(record.id, instance);
		return instance;
	}

	return {
		classes: {
			RoomObject,
			RoomPosition,
			Room,
			RoomVisual,
			Store,
			Creep,
			Source,
			Structure,
			OwnedStructure,
			StructureController,
			StructureSpawn,
			StructureExtension,
			StructureStorage,
			StructureContainer,
			StructureTower,
			StructureLink,
			StructureRampart,
			StructureWall,
			StructureRoad,
			Mineral,
			ConstructionSite,
			CostMatrix,
		},
		instanceFor,
	};
}

export type EngineClasses = ReturnType<typeof makeRuntimeClasses>["classes"];

const runtimeInternals = new WeakMap<
	ScreepsRuntime,
	ReturnType<typeof makeRuntimeClasses>
>();

function blankWorld(): World {
	return {
		time: 1,
		userId: "u1",
		username: "cells",
		fixture: {},
		records: new Map(),
		roomRecords: new Map(),
		instances: new Map(),
		rooms: new Map(),
		game: {},
		memory: commitMemory({}),
		intents: [],
		logs: [],
		calls: emptyCounters(),
		createdCreepNames: [],
		privateStore: {},
		cpuUsed: 0,
		registering: false,
	};
}

/** One Screeps "global": engine classes that persist across ticks until a global reset. */
export function createRuntime(): ScreepsRuntime {
	const holder = { world: blankWorld() };
	const internals = makeRuntimeClasses(holder);
	const runtime: ScreepsRuntime = {
		classes: internals.classes,
		get world() {
			return holder.world;
		},
		set world(value: World) {
			holder.world = value;
		},
	};
	runtimeInternals.set(runtime, internals);
	return runtime;
}

/**
 * Build one tick's globals from an engine-shaped fixture. Pass `runtime` from the previous tick
 * to stay on the same global; omit it to start a fresh global (a global reset).
 */
export function createScreepsGlobals(
	fixture: WorldFixture = {},
	runtime: ScreepsRuntime = createRuntime(),
): ScreepsGlobals {
	const internals = runtimeInternals.get(runtime);
	if (internals === undefined) {
		throw new Error(
			"createScreepsGlobals: runtime was not made by createRuntime()",
		);
	}
	const constants = loadConstants();
	const lodash = loadLodash();
	const { classes, instanceFor } = internals;
	const world = blankWorld();
	world.time = fixture.time ?? 1;
	world.userId = fixture.userId ?? "u1";
	world.username = fixture.username ?? "cells";
	world.fixture = fixture;
	world.memory = commitMemory(fixture.memory ?? {});
	for (const record of fixture.objects ?? []) {
		world.records.set(record.id, record);
	}
	for (const room of fixture.rooms ?? []) {
		world.roomRecords.set(room.name, room);
	}
	runtime.world = world;

	// Register visible rooms (like the engine's register.rooms), then attach their structures.
	world.registering = true;
	for (const roomRecord of world.roomRecords.values()) {
		world.rooms.set(roomRecord.name, new classes.Room(roomRecord.name));
	}
	world.registering = false;
	for (const roomRecord of world.roomRecords.values()) {
		const room = world.rooms.get(roomRecord.name) as InstanceType<
			typeof classes.Room
		>;
		let energy = 0;
		let capacity = 0;
		for (const record of world.records.values()) {
			if (record.room !== roomRecord.name) {
				continue;
			}
			if (record.type === "controller") {
				room.controller = instanceFor(record);
			} else if (record.type === "storage") {
				room.storage = instanceFor(record);
			} else if (record.type === "terminal") {
				room.terminal = instanceFor(record);
			}
			if (
				(record.type === "spawn" || record.type === "extension") &&
				record.user === world.userId
			) {
				const store =
					(record.store as Record<string, number> | undefined) ?? {};
				const cap =
					(record.storeCapacityResource as Record<string, number> | undefined)
						?.energy ?? 0;
				energy += store.energy ?? 0;
				capacity += cap;
			}
		}
		room.energyAvailable = roomRecord.energyAvailable ?? energy;
		room.energyCapacityAvailable =
			roomRecord.energyCapacityAvailable ?? capacity;
	}

	const creeps: Record<string, unknown> = {};
	const spawns: Record<string, unknown> = {};
	const structures: Record<string, unknown> = {};
	const constructionSites: Record<string, unknown> = {};
	for (const record of world.records.values()) {
		if (record.type === "creep" && record.user === world.userId) {
			creeps[String(record.name)] = instanceFor(record);
		} else if (record.type === "spawn" && record.user === world.userId) {
			spawns[String(record.name)] = instanceFor(record);
		} else if (
			record.type === "constructionSite" &&
			record.user === world.userId
		) {
			// Like the engine's register (game.js): only the player's own sites, keyed by id.
			constructionSites[record.id] = instanceFor(record);
		}
		if (STRUCTURE_TYPES.has(record.type) && record.user === world.userId) {
			structures[record.id] = instanceFor(record);
		}
	}

	const cpuFixture = fixture.cpu ?? {};
	const perCall = cpuFixture.usedPerCall ?? 0.05;
	const cpu: Record<string, unknown> = {
		limit: cpuFixture.limit ?? 20,
		tickLimit: cpuFixture.tickLimit ?? 500,
		bucket: cpuFixture.bucket ?? 10000,
		getUsed() {
			world.calls.cpuGetUsed++;
			world.cpuUsed += perCall;
			return world.cpuUsed;
		},
		getHeapStatistics() {
			return {
				total_heap_size: 0,
				total_heap_size_executable: 0,
				total_physical_size: 0,
				total_available_size: 0,
				used_heap_size: 0,
				heap_size_limit: 256 * 1024 * 1024,
				malloced_memory: 0,
				peak_malloced_memory: 0,
				does_zap_garbage: 0,
				externally_allocated_size: 0,
			};
		},
		halt() {
			world.intents.push({ id: undefined, name: "cpu.halt", args: [] });
		},
	};
	if (cpuFixture.variant === "official") {
		Object.assign(cpu, {
			shardLimits: {},
			unlocked: false,
			unlockedTime: undefined,
			generatePixel() {
				world.intents.push({ id: undefined, name: "generatePixel", args: [] });
				return world.fixture.actionResults?.generatePixel ?? constants.OK;
			},
			unlock() {
				return world.fixture.actionResults?.unlock ?? constants.OK;
			},
			setShardLimits() {
				return world.fixture.actionResults?.setShardLimits ?? constants.OK;
			},
		});
	}

	const game: Record<string, unknown> = {
		time: world.time,
		rooms: Object.fromEntries(world.rooms),
		creeps,
		spawns,
		structures,
		flags: {},
		constructionSites,
		powerCreeps: {},
		resources: {},
		shard: { name: "shard0", type: "normal", ptr: false },
		gcl: { level: 1, progress: 0, progressTotal: 1000000 },
		gpl: { level: 0, progress: 0, progressTotal: 1000 },
		cpu,
		map: strictMock<Record<string, unknown>>(
			{
				getRoomTerrain: (roomName: string) =>
					new classes.Room.Terrain(roomName),
			},
			"Game.map",
		),
		market: strictMock<Record<string, unknown>>({}, "Game.market"),
		getObjectById(id: string) {
			world.calls.getObjectById++;
			const record = world.records.get(id);
			return record === undefined ? null : instanceFor(record);
		},
		notify(message: string) {
			world.intents.push({ id: undefined, name: "notify", args: [message] });
		},
	};
	world.game = game;

	const consoleStub = {
		log(...args: unknown[]) {
			world.logs.push({ message: formatLogArgs(args), escape: true });
		},
		logUnsafe(...args: unknown[]) {
			world.logs.push({ message: formatLogArgs(args), escape: false });
		},
	};

	const rawMemory = strictMock<Record<string, unknown>>(
		{
			segments: {},
			foreignSegment: undefined,
			get: () => JSON.stringify(world.memory),
			set: (value: string) => {
				world.intents.push({
					id: undefined,
					name: "RawMemory.set",
					args: [value],
				});
			},
			setActiveSegments: (ids: number[]) => {
				if (ids.length > 10) {
					throw new Error(
						"Only 10 memory segments can be active at the same time",
					);
				}
				world.intents.push({
					id: undefined,
					name: "RawMemory.setActiveSegments",
					args: [ids],
				});
			},
			setPublicSegments: () => undefined,
			setDefaultPublicSegment: () => undefined,
			setActiveForeignSegment: () => undefined,
		},
		"RawMemory",
	);

	const pathFinder = strictMock<Record<string, unknown>>(
		{
			CostMatrix: classes.CostMatrix,
			search: (...args: unknown[]) => {
				world.calls.pathFinderSearch++;
				world.intents.push({ id: undefined, name: "PathFinder.search", args });
				return { path: [], ops: 0, cost: 0, incomplete: true };
			},
			use: () => undefined,
		},
		"PathFinder",
	);

	return {
		runtime,
		constants,
		_: lodash,
		classes,
		Game: game as unknown as Game,
		Memory: world.memory as unknown as Memory,
		console: consoleStub,
		PathFinder: pathFinder as unknown as PathFinder,
		RawMemory: rawMemory as unknown as RawMemory,
		intents: world.intents,
		logs: world.logs,
		calls: world.calls,
	};
}

/** Flatten to global names: constants, `_`, engine classes, Game, Memory, RawMemory, PathFinder, console. */
export function toGlobalScope(g: ScreepsGlobals): Record<string, unknown> {
	return {
		...g.constants,
		_: g._,
		...g.classes,
		Game: g.Game,
		Memory: g.Memory,
		RawMemory: g.RawMemory,
		PathFinder: g.PathFinder,
		console: g.console,
	};
}
