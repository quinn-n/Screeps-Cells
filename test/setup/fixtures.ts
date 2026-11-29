/**
 * Fixture builders for engine-shaped worlds (installed by /setup as test/setup/fixtures.ts).
 * Records mirror the engine's room objects, so test/setup/screeps-globals.ts can hydrate real
 * class stubs from them. Ids are deterministic strings; cast them to Id<T> in tests if needed.
 */
import {
	commitMemory,
	type Intent,
	type LogEntry,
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
			x: 25,
			y: 5,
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
