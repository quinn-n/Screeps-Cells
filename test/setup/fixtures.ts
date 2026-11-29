/**
 * Fixture builders for engine-shaped worlds (installed by /setup as test/setup/fixtures.ts).
 * Records mirror the engine's room objects, so test/setup/screeps-globals.ts can hydrate real
 * class stubs from them. Ids are deterministic strings; cast them to Id<T> in tests if needed.
 */
import {
	commitMemory,
	type Intent,
	type LogEntry,
	loadConstants,
	type ObjectRecord,
	type RoomRecord,
	type ScreepsGlobals,
	type WorldFixture,
} from "./screeps-globals";

export const DEFAULT_USER = "u1";

/** A 50x50 terrain grid: '.' plain, '#' wall, '~' swamp. `overrides` maps "x,y" to a cell char. */
export function terrainGrid(overrides: Record<string, string> = {}): string[] {
	const rows: string[] = [];
	for (let y = 0; y < 50; y++) {
		let row = "";
		for (let x = 0; x < 50; x++) {
			const edge = x === 0 || y === 0 || x === 49 || y === 49;
			row += overrides[`${x},${y}`] ?? (edge ? "#" : ".");
		}
		rows.push(row);
	}
	return rows;
}

export interface SourceSpec {
	x: number;
	y: number;
	energy?: number;
	energyCapacity?: number;
}

export interface SpawnSpec {
	name?: string;
	x?: number;
	y?: number;
	energy?: number;
	spawning?: { name: string; needTime: number; remainingTime: number } | null;
}

export interface RoomSpec {
	name?: string;
	/** A count (placed at fixed spots) or explicit positions. Default 2. */
	sources?: number | SourceSpec[];
	/** `false` for no spawn. Default: one spawn "Spawn1" at (25,25) with 300 energy. */
	spawn?: boolean | SpawnSpec;
	/** 0 = an unowned controller; `null` = no controller at all. Default 1 (owned). */
	controllerLevel?: number | null;
	/** Controller position. Default (25,5). Its level still comes from `controllerLevel`. */
	controller?: { x: number; y: number };
	my?: boolean;
	terrain?: string[];
	energyAvailable?: number;
	energyCapacityAvailable?: number;
	userId?: string;
}

export interface BuiltRoom {
	room: RoomRecord;
	objects: ObjectRecord[];
}

const SOURCE_SPOTS: ReadonlyArray<[number, number]> = [
	[10, 10],
	[40, 40],
	[10, 40],
	[40, 10],
];

export function makeRoom(spec: RoomSpec = {}): BuiltRoom {
	const name = spec.name ?? "W1N1";
	const user = spec.userId ?? DEFAULT_USER;
	const my = spec.my ?? true;
	const objects: ObjectRecord[] = [];

	const sources: SourceSpec[] =
		typeof spec.sources === "object"
			? spec.sources
			: SOURCE_SPOTS.slice(0, spec.sources ?? 2).map(([x, y]) => ({ x, y }));
	sources.forEach((source, index) => {
		objects.push({
			id: `${name}-source-${index}`,
			type: "source",
			room: name,
			x: source.x,
			y: source.y,
			energy: source.energy ?? source.energyCapacity ?? 3000,
			energyCapacity: source.energyCapacity ?? 3000,
			ticksToRegeneration: 300,
		});
	});

	const level = spec.controllerLevel === undefined ? 1 : spec.controllerLevel;
	if (level !== null) {
		objects.push({
			id: `${name}-controller`,
			type: "controller",
			room: name,
			x: spec.controller?.x ?? 25,
			y: spec.controller?.y ?? 5,
			level,
			user: level > 0 && my ? user : undefined,
			progress: 0,
			progressTotal: 200,
			ticksToDowngrade: 20000,
			hits: 0,
			hitsMax: 0,
		});
	}

	if (spec.spawn !== false) {
		const spawn: SpawnSpec =
			spec.spawn === true || spec.spawn === undefined ? {} : spec.spawn;
		const spawnName = spawn.name ?? "Spawn1";
		objects.push({
			id: `${name}-spawn-${spawnName}`,
			type: "spawn",
			room: name,
			x: spawn.x ?? 25,
			y: spawn.y ?? 25,
			name: spawnName,
			user: my ? user : "u-hostile",
			store: { energy: spawn.energy ?? 300 },
			storeCapacityResource: { energy: 300 },
			hits: 5000,
			hitsMax: 5000,
			spawning: spawn.spawning ?? null,
		});
	}

	return {
		room: {
			name,
			terrain: spec.terrain ?? terrainGrid(),
			energyAvailable: spec.energyAvailable,
			energyCapacityAvailable: spec.energyCapacityAvailable,
		},
		objects,
	};
}

/** Structure types the engine never gives an owner (records carry no `user`). */
const UNOWNED_STRUCTURE_TYPES: ReadonlySet<string> = new Set([
	"road",
	"constructedWall",
	"container",
]);

export interface StructureSpec {
	/** A STRUCTURE_* value, e.g. STRUCTURE_RAMPART ("rampart"). */
	type: string;
	x: number;
	y: number;
	room?: string;
	/**
	 * Owner id. Defaults to DEFAULT_USER for owned types and to none for road, constructedWall
	 * and container. Pass `user: undefined` explicitly for an unowned instance of an owned type.
	 */
	user?: string;
	store?: Record<string, number>;
	storeCapacity?: number;
	storeCapacityResource?: Record<string, number>;
	/** Ramparts only: whether other players may walk through it. */
	isPublic?: boolean;
	/** Default 1. */
	hits?: number;
	/** Default: hits (an undamaged structure). */
	hitsMax?: number;
}

/** A structure record with the deterministic id `${room}-${type}-${x}-${y}`. */
export function makeStructure(spec: StructureSpec): ObjectRecord {
	const room = spec.room ?? "W1N1";
	const user =
		"user" in spec
			? spec.user
			: UNOWNED_STRUCTURE_TYPES.has(spec.type)
				? undefined
				: DEFAULT_USER;
	const record: ObjectRecord = {
		id: `${room}-${spec.type}-${spec.x}-${spec.y}`,
		type: spec.type,
		room,
		x: spec.x,
		y: spec.y,
		hits: spec.hits ?? 1,
		hitsMax: spec.hitsMax ?? spec.hits ?? 1,
	};
	if (user !== undefined) {
		record.user = user;
	}
	if (spec.store !== undefined) {
		record.store = spec.store;
	}
	if (spec.storeCapacity !== undefined) {
		record.storeCapacity = spec.storeCapacity;
	}
	if (spec.storeCapacityResource !== undefined) {
		record.storeCapacityResource = spec.storeCapacityResource;
	}
	if (spec.isPublic !== undefined) {
		record.isPublic = spec.isPublic;
	}
	return record;
}

export interface ConstructionSiteSpec {
	x: number;
	y: number;
	room?: string;
	/** Default "road" (not an obstacle type, so it never blocks movement). */
	structureType?: string;
	progress?: number;
	/** Default CONSTRUCTION_COST[structureType] from @screeps/common. */
	progressTotal?: number;
	/** Owner id. Default DEFAULT_USER. */
	user?: string;
}

/** A construction site record with the id `${room}-constructionSite-${x}-${y}`. */
export function makeConstructionSite(spec: ConstructionSiteSpec): ObjectRecord {
	const room = spec.room ?? "W1N1";
	const structureType = spec.structureType ?? "road";
	const costs = loadConstants().CONSTRUCTION_COST as Record<string, number>;
	const progressTotal = spec.progressTotal ?? costs[structureType];
	if (progressTotal === undefined) {
		throw new Error(
			`makeConstructionSite: no CONSTRUCTION_COST for '${structureType}'; pass progressTotal`,
		);
	}
	return {
		id: `${room}-constructionSite-${spec.x}-${spec.y}`,
		type: "constructionSite",
		room,
		x: spec.x,
		y: spec.y,
		user: "user" in spec ? spec.user : DEFAULT_USER,
		structureType,
		progress: spec.progress ?? 0,
		progressTotal,
	};
}

export interface MineralSpec {
	x: number;
	y: number;
	room?: string;
	/** Default RESOURCE_HYDROGEN from @screeps/common. */
	mineralType?: string;
}

/** A full mineral record (moderate density) with the id `${room}-mineral-${x}-${y}`. */
export function makeMineral(spec: MineralSpec): ObjectRecord {
	const room = spec.room ?? "W1N1";
	const c = loadConstants();
	const density = c.DENSITY_MODERATE as number;
	return {
		id: `${room}-mineral-${spec.x}-${spec.y}`,
		type: "mineral",
		room,
		x: spec.x,
		y: spec.y,
		mineralType: spec.mineralType ?? (c.RESOURCE_HYDROGEN as string),
		density,
		mineralAmount: (c.MINERAL_DENSITY as Record<number, number>)[density],
	};
}

export interface CreepSpec {
	name: string;
	room?: string;
	x?: number;
	y?: number;
	/** Body part types, e.g. [WORK, CARRY, MOVE]. Default ["work","carry","move"]. */
	body?: string[];
	store?: Record<string, number>;
	memory?: Record<string, unknown>;
	spawning?: boolean;
	my?: boolean;
	ticksToLive?: number;
	userId?: string;
}

export interface BuiltCreep {
	object: ObjectRecord;
	memory: Record<string, unknown> | undefined;
}

export function makeCreep(spec: CreepSpec): BuiltCreep {
	const body = spec.body ?? ["work", "carry", "move"];
	const user = spec.my === false ? "u-hostile" : (spec.userId ?? DEFAULT_USER);
	return {
		object: {
			id: `creep-${spec.name}`,
			type: "creep",
			room: spec.room ?? "W1N1",
			x: spec.x ?? 20,
			y: spec.y ?? 20,
			name: spec.name,
			user,
			body: body.map((type) => ({ type, hits: 100 })),
			store: spec.store ?? {},
			storeCapacity: body.filter((part) => part === "carry").length * 50,
			hits: body.length * 100,
			hitsMax: body.length * 100,
			fatigue: 0,
			spawning: spec.spawning ?? false,
			ageTime: spec.ticksToLive === undefined ? undefined : spec.ticksToLive,
		},
		memory: spec.memory,
	};
}

export interface WorldSpec {
	time?: number;
	rooms?: BuiltRoom[];
	creeps?: BuiltCreep[];
	objects?: ObjectRecord[];
	memory?: Record<string, unknown>;
	cpu?: WorldFixture["cpu"];
	actionResults?: WorldFixture["actionResults"];
}

/** Assemble a WorldFixture; creep memory seeds land in Memory.creeps[name]. */
export function makeWorld(spec: WorldSpec = {}): WorldFixture {
	const time = spec.time ?? 1;
	const rooms = spec.rooms ?? [makeRoom()];
	const memory = commitMemory(spec.memory ?? {}) as Record<string, unknown> & {
		creeps?: Record<string, unknown>;
	};
	const creepObjects: ObjectRecord[] = [];
	for (const creep of spec.creeps ?? []) {
		const object = { ...creep.object };
		// ticksToLive in the spec is relative to the world's time.
		if (typeof object.ageTime === "number") {
			object.ageTime = time + object.ageTime;
		}
		creepObjects.push(object);
		if (creep.memory !== undefined) {
			memory.creeps ??= {};
			memory.creeps[String(object.name)] = creep.memory;
		}
	}
	return {
		time,
		userId: DEFAULT_USER,
		rooms: rooms.map((r) => r.room),
		objects: [
			...rooms.flatMap((r) => r.objects),
			...creepObjects,
			...(spec.objects ?? []),
		],
		memory,
		cpu: spec.cpu,
		actionResults: spec.actionResults,
	};
}

export interface TickReport {
	time: number;
	intents: Intent[];
	logs: LogEntry[];
	memoryBytes: number;
	globals: ScreepsGlobals;
}

export interface RunTicksOptions {
	/** The world for every tick (its memory is only the seed for the first tick). */
	world?: WorldFixture;
	/** Game.time of the first tick. Default world.time ?? 1. */
	start?: number;
	/** Installs one tick's world and returns its globals (unit tests: installScreepsGlobals). */
	install: (world: WorldFixture) => ScreepsGlobals;
	/** Read Memory after the tick (default: globalThis.Memory). */
	readMemory?: () => unknown;
}

/**
 * Multi-tick loop: each tick gets a fresh Game from the same world records plus the previous
 * tick's committed Memory (JSON round-trip, like the engine). Bot-made world changes (spawned
 * creeps, moved creeps) are NOT simulated; build per-tick worlds yourself for that, or use the sim.
 */
export function runTicks(
	n: number,
	loop: () => void,
	options: RunTicksOptions,
): TickReport[] {
	const world = options.world ?? makeWorld();
	const start = options.start ?? world.time ?? 1;
	const readMemory =
		options.readMemory ?? (() => (globalThis as { Memory?: unknown }).Memory);
	let memory: unknown = world.memory ?? {};
	const reports: TickReport[] = [];
	for (let i = 0; i < n; i++) {
		const time = start + i;
		const globals = options.install({
			...world,
			time,
			memory: commitMemory(memory),
		});
		loop();
		const after = readMemory();
		const json = JSON.stringify(after ?? {});
		memory = JSON.parse(json);
		reports.push({
			time,
			intents: globals.intents,
			logs: globals.logs,
			memoryBytes: json.length,
			globals,
		});
	}
	return reports;
}

/**
 * The shared "populated world": W1N1 at RCL 2 with 300/300 energy, two sources, a spawn holding
 * 300 energy, two harvesters, two upgraders, one constructor, one own construction site, one
 * container holding 50 energy, and one recorded collection time for the room. The spawn can
 * afford a creep, so the spawn tick (spawnCreep's id-less stub in Game.creeps) is exercised.
 */
export function populatedWorld(
	time: number,
	memory?: Record<string, unknown>,
): WorldFixture {
	return makeWorld({
		time,
		rooms: [makeRoom({ name: "W1N1", sources: 2, controllerLevel: 2 })],
		creeps: [
			makeCreep({
				name: "h1",
				x: 11,
				y: 11,
				memory: {
					role: "worker",
					targetTask: "harvesting",
					targetSource: "W1N1-source-0",
				},
			}),
			makeCreep({
				name: "h2",
				x: 39,
				y: 39,
				memory: {
					role: "worker",
					targetTask: "harvesting",
					targetSource: "W1N1-source-1",
				},
			}),
			makeCreep({
				name: "u1",
				x: 24,
				y: 7,
				memory: { role: "worker", targetTask: "upgrading" },
			}),
			makeCreep({
				name: "u2",
				x: 26,
				y: 7,
				memory: { role: "worker", targetTask: "upgrading" },
			}),
			makeCreep({
				name: "b1",
				x: 27,
				y: 27,
				memory: { role: "worker", targetTask: "building" },
			}),
		],
		objects: [
			makeConstructionSite({ x: 28, y: 28 }),
			makeStructure({
				type: "container",
				x: 24,
				y: 27,
				store: { energy: 50 },
				storeCapacity: 2000,
			}),
		],
		memory: memory ?? {
			allocator: {
				_sourceDepositTimes: {},
				_collectionTimes: { W1N1: [60] },
			},
		},
	});
}

/**
 * The shared "damaged world" for the repair feature: W1N1 at RCL 2 with 300/300 energy, two
 * sources, a spawn holding 300 energy, two harvesters (h1, h2), one upgrader (u1) and one repairer
 * (r1, targetTask "repairing", holding 50 energy at 25,26), plus four damaged structures:
 * - a container at (24,27) holding 50 energy, at CONTAINER_HITS / 2 of CONTAINER_HITS;
 * - a road at (30,30), at ROAD_HITS / 2 of ROAD_HITS;
 * - a fresh rampart at (26,27), at RAMPART_HITS of RAMPART_HITS_MAX[2];
 * - a fresh constructedWall at (35,35), at WALL_HITS of WALL_HITS_MAX.
 * Every value comes from the @screeps/common constants. The repair backlog is >= 50,000 hits
 * (the container alone is 125,000), its energy (hits × REPAIR_COST) is above the 200-energy
 * [WORK, CARRY, MOVE] body cost, and the spawn can afford a creep, so a spawn tick happens.
 * test/unit/harness-structures.test.ts checks these claims against src/room.repair.
 */
export function damagedWorld(
	time: number,
	memory?: Record<string, unknown>,
): WorldFixture {
	const c = loadConstants();
	const num = (name: string): number => {
		const value = c[name];
		if (typeof value !== "number") {
			throw new Error(`damagedWorld: constant ${name} is not a number`);
		}
		return value;
	};
	const level = 2;
	return makeWorld({
		time,
		rooms: [makeRoom({ name: "W1N1", sources: 2, controllerLevel: level })],
		creeps: [
			makeCreep({
				name: "h1",
				x: 11,
				y: 11,
				memory: {
					role: "worker",
					targetTask: "harvesting",
					targetSource: "W1N1-source-0",
				},
			}),
			makeCreep({
				name: "h2",
				x: 39,
				y: 39,
				memory: {
					role: "worker",
					targetTask: "harvesting",
					targetSource: "W1N1-source-1",
				},
			}),
			makeCreep({
				name: "u1",
				x: 24,
				y: 7,
				memory: { role: "worker", targetTask: "upgrading" },
			}),
			makeCreep({
				name: "r1",
				x: 25,
				y: 26,
				store: { energy: 50 },
				memory: { role: "worker", targetTask: "repairing" },
			}),
		],
		objects: [
			makeStructure({
				type: c.STRUCTURE_CONTAINER as string,
				x: 24,
				y: 27,
				store: { energy: 50 },
				storeCapacity: num("CONTAINER_CAPACITY"),
				hits: num("CONTAINER_HITS") / 2,
				hitsMax: num("CONTAINER_HITS"),
			}),
			makeStructure({
				type: c.STRUCTURE_ROAD as string,
				x: 30,
				y: 30,
				hits: num("ROAD_HITS") / 2,
				hitsMax: num("ROAD_HITS"),
			}),
			makeStructure({
				type: c.STRUCTURE_RAMPART as string,
				x: 26,
				y: 27,
				hits: num("RAMPART_HITS"),
				hitsMax: (c.RAMPART_HITS_MAX as Record<number, number>)[level],
			}),
			makeStructure({
				type: c.STRUCTURE_WALL as string,
				x: 35,
				y: 35,
				hits: num("WALL_HITS"),
				hitsMax: num("WALL_HITS_MAX"),
			}),
		],
		memory: memory ?? {
			allocator: {
				_sourceDepositTimes: {},
				_collectionTimes: { W1N1: [60] },
			},
		},
	});
}
