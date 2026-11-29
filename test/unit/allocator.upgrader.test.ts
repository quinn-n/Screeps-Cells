/**
 * UpgraderAllocator (src/allocator.upgrader.ts): the upgrader count cap.
 *
 * AC8 pins the upgrader body sizing as it was before the upgrader cap (characterization, written
 * and run green against the unmodified allocator first). The other cases cover the cap itself:
 * refilling and max-level rooms (AC1, AC2), the BaseRoom energy trap (AC3), the case-(b) cap table
 * (AC4), which creeps count (AC6), never retasking (AC7), the heap caches (AC10), logging (AC12),
 * per-call cost proxies and the Memory shape.
 *
 * Every test re-imports the allocator and src/room after vi.resetModules(), so the heap caches in
 * src/room.slots start cold and no test depends on cache state another test left behind (static
 * imports are not reset; the helpers imported statically below are pure and hold no state).
 * Expected caps are recomputed from the allocator's own slot helpers and the room.slots formula,
 * never copied decimals.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mean } from "../../src/misc";
import {
	constructorSlotOccupancy,
	countControllerSlots,
	upgraderCap,
} from "../../src/room.slots";
import {
	type BuiltCreep,
	makeCreep,
	makeRoom,
	makeStructure,
	makeWorld,
	type RoomSpec,
	terrainGrid,
} from "../setup/fixtures";
import {
	currentGlobals,
	type InstallOptions,
	installScreepsGlobals,
} from "../setup/install-globals";
import type { ObjectRecord, WorldFixture } from "../setup/screeps-globals";

type UpgraderModule = typeof import("../../src/allocator.upgrader");
type RoomModule = typeof import("../../src/room");

let UpgraderAllocator: UpgraderModule["default"];
let BaseRoom: RoomModule["BaseRoom"];

/** Fresh copies of the bot modules: cold heap caches, classes built on the installed Room. */
async function importBot(): Promise<void> {
	vi.resetModules();
	UpgraderAllocator = (await import("../../src/allocator.upgrader")).default;
	BaseRoom = (await import("../../src/room")).BaseRoom;
}

beforeEach(async () => {
	await importBot();
});

const SOURCE_0 = "W1N1-source-0";

/** A [WORK, CARRY, MOVE] harvester assigned to source 0 of W1N1. */
function harvester(index: number): BuiltCreep {
	return makeCreep({
		name: `h${index}`,
		x: 11,
		y: 11,
		memory: {
			role: "worker",
			targetTask: "harvesting",
			targetSource: SOURCE_0,
		},
	});
}

/** A [WORK, CARRY, MOVE] upgrader in `room`. */
function upgrader(index: number, room = "W1N1"): BuiltCreep {
	return makeCreep({
		name: `u${index}`,
		room,
		x: 24,
		y: 7,
		memory: { role: "worker", targetTask: "upgrading" },
	});
}

/** A [WORK, CARRY, MOVE] constructor (target task building) in `room`. */
function constructorCreep(
	index: number,
	room = "W1N1",
	targetSource?: string,
): BuiltCreep {
	return makeCreep({
		name: `c${index}`,
		room,
		x: 30,
		y: 20,
		memory: {
			role: "worker",
			targetTask: "building",
			...(targetSource === undefined ? {} : { targetSource }),
		},
	});
}

/**
 * Terrain overrides walling every tile within Chebyshev `radius` of (cx, cy) except the centre
 * and the `open` tiles.
 */
function wallsExcept(
	cx: number,
	cy: number,
	radius: number,
	open: [number, number][],
): Record<string, string> {
	const overrides: Record<string, string> = {};
	for (let x = cx - radius; x <= cx + radius; x++) {
		for (let y = cy - radius; y <= cy + radius; y++) {
			const isOpen = open.some(([ox, oy]) => ox === x && oy === y);
			if (!(x === cx && y === cy) && !isOpen) {
				overrides[`${x},${y}`] = "#";
			}
		}
	}
	return overrides;
}

/** Deposit history for source 0: every harvester there records `time` ticks away per trip. */
function depositTime(time: number): Record<string, unknown[]> {
	return { [SOURCE_0]: [{ time, moveRatio: 1 }] };
}

interface ScenarioSpec {
	time?: number;
	room?: RoomSpec;
	harvesters?: number;
	upgraders?: number;
	creeps?: BuiltCreep[];
	objects?: ObjectRecord[];
	collectionTimes?: unknown[];
	depositTimes?: Record<string, unknown[]>;
	extraRooms?: RoomSpec[];
	/** Extra Memory root keys (merged after `allocator`). */
	memory?: Record<string, unknown>;
}

/** The W1N1 world for a scenario: default RCL 1, two open sources, 300/300 energy. */
function scenario(spec: ScenarioSpec = {}): WorldFixture {
	const allocator: Record<string, unknown> = {};
	if (spec.collectionTimes !== undefined) {
		allocator._collectionTimes = { W1N1: spec.collectionTimes };
	}
	if (spec.depositTimes !== undefined) {
		allocator._sourceDepositTimes = spec.depositTimes;
	}
	return makeWorld({
		time: spec.time ?? 100,
		rooms: [
			makeRoom({ name: "W1N1", ...spec.room }),
			...(spec.extraRooms ?? []).map((room) => makeRoom(room)),
		],
		creeps: [
			...Array.from({ length: spec.harvesters ?? 0 }, (_u, i) => harvester(i)),
			...Array.from({ length: spec.upgraders ?? 0 }, (_u, i) => upgrader(i)),
			...(spec.creeps ?? []),
		],
		objects: spec.objects,
		memory: { allocator, ...spec.memory },
	});
}

function install(spec: ScenarioSpec = {}, options?: InstallOptions): void {
	installScreepsGlobals(scenario(spec), options);
}

function liveRoom(): Room {
	const room = Game.rooms.W1N1;
	expect(room).toBeDefined();
	return room;
}

type BaseRoomInstance = InstanceType<RoomModule["BaseRoom"]>;

function baseRoom(): BaseRoomInstance {
	return BaseRoom.fromRoom(liveRoom());
}

function upgraderEntries(room: BaseRoomInstance) {
	return room.memory.spawnQueue.filter(
		(entry) => entry.opts.memory?.targetTask === "upgrading",
	);
}

/** Run the upgrader allocator once for W1N1 and return the upgrader entries it queued. */
function allocate() {
	const room = baseRoom();
	new UpgraderAllocator().allocateCreeps(room);
	return upgraderEntries(room);
}

function cap(): number {
	return new UpgraderAllocator().getUpgraderCap(liveRoom());
}

function segments(n: number): BodyPartConstant[] {
	return Array.from({ length: n }, () => [WORK, MOVE, CARRY]).flat();
}

/** Σ over W1N1's sources of a per-source number. */
function sumOverSources(fn: (source: Source) => number): number {
	return liveRoom()
		.find(FIND_SOURCES)
		.reduce((total, source) => total + fn(source), 0);
}

/**
 * The cap W1N1 should have, recomputed from the allocator's own slot helpers, an uncached
 * controller-slot count and the formula. `constructorSlots` comes from the caller's own
 * description of which constructors should count.
 */
function expectedCap(constructorSlots: number): number {
	const allocator = new UpgraderAllocator();
	const live = liveRoom();
	const controller = live.controller;
	if (controller === undefined) {
		throw new Error("fixture room has no controller");
	}
	return upgraderCap(
		sumOverSources((source) => allocator.getHarvestingSlots(source)),
		sumOverSources((source) =>
			allocator.getUsedHarvestingSlots(source, "harvesting"),
		),
		constructorSlots,
		countControllerSlots(live, controller, live.getTerrain()),
	);
}

/** Slots used by `n` refilling [WORK, CARRY, MOVE] constructors. */
function wcmConstructorSlots(
	n: number,
	collectionTimes: number[] | undefined,
	withdrawable: boolean,
): number {
	return (
		n *
		constructorSlotOccupancy(
			1,
			CARRY_CAPACITY,
			mean(collectionTimes ?? []),
			withdrawable,
		)
	);
}

/** Snapshot of the cost counters, to measure one call's share. */
function counters() {
	const calls = currentGlobals().calls;
	return {
		lookForAtArea: calls.lookForAtArea,
		getTerrain: calls.getTerrain,
		getObjectById: calls.getObjectById,
		roomConstructed: calls.roomConstructed,
		structures: calls.findByType[FIND_STRUCTURES] ?? 0,
		minerals: calls.findByType[FIND_MINERALS] ?? 0,
	};
}

function costOf(fn: () => void): ReturnType<typeof counters> {
	const before = counters();
	fn();
	const after = counters();
	return {
		lookForAtArea: after.lookForAtArea - before.lookForAtArea,
		getTerrain: after.getTerrain - before.getTerrain,
		getObjectById: after.getObjectById - before.getObjectById,
		roomConstructed: after.roomConstructed - before.roomConstructed,
		structures: after.structures - before.structures,
		minerals: after.minerals - before.minerals,
	};
}

describe("AC8: upgrader body sizing is unchanged below the cap", () => {
	// Expected segment counts pinned from the allocator before the cap existed. Harvesters are
	// [WORK, CARRY, MOVE] on one source with no deposit history; the room is full (so the cap,
	// when counted, is well above 1) and BaseRoom always reads as stockpiling.
	const capacities = [300, 550, 1300, 3000];
	const collectionTimes: [string, unknown[] | undefined][] = [
		["no history", undefined],
		["[60]", [60]],
		["[400]", [400]],
	];
	const pinned: Record<number, Record<string, Record<number, number>>> = {
		300: {
			"no history": { 0: 0, 1: 1, 3: 1 },
			"[60]": { 0: 0, 1: 1, 3: 1 },
			"[400]": { 0: 0, 1: 1, 3: 1 },
		},
		550: {
			"no history": { 0: 0, 1: 2, 3: 2 },
			"[60]": { 0: 0, 1: 2, 3: 2 },
			"[400]": { 0: 0, 1: 2, 3: 2 },
		},
		1300: {
			"no history": { 0: 0, 1: 3, 3: 6 },
			"[60]": { 0: 0, 1: 6, 3: 6 },
			"[400]": { 0: 0, 1: 6, 3: 6 },
		},
		3000: {
			"no history": { 0: 0, 1: 3, 3: 7 },
			"[60]": { 0: 0, 1: 6, 3: 15 },
			"[400]": { 0: 0, 1: 15, 3: 15 },
		},
	};
	const rows = capacities.flatMap((capacity) =>
		collectionTimes.flatMap(([label, times]) =>
			[0, 1, 3].flatMap((harvesters) =>
				[0, 1].map((upgraders) => ({
					capacity,
					label,
					times,
					harvesters,
					upgraders,
					expectedSegments: pinned[capacity][label][harvesters],
				})),
			),
		),
	);

	it.each(rows)(
		"capacity $capacity, collection times $label, $harvesters harvesters, $upgraders upgraders → $expectedSegments segments",
		({ capacity, times, harvesters, upgraders, expectedSegments }) => {
			install({
				room: {
					energyAvailable: capacity,
					energyCapacityAvailable: capacity,
				},
				harvesters,
				upgraders,
				collectionTimes: times,
			});

			const queued = allocate();

			if (expectedSegments === 0) {
				expect(queued).toEqual([]);
				return;
			}
			expect(queued).toEqual([
				{
					role: "worker",
					body: segments(expectedSegments),
					name: `worker-${Game.time}`,
					opts: { memory: { targetTask: "upgrading" } },
				},
			]);
		},
	);
});

describe("AC1: a refilling room allows one upgrader", () => {
	const refilling = { energyAvailable: 250, energyCapacityAvailable: 550 };

	it("caps at 1 and queues nothing with one upgrader", () => {
		install({ room: refilling, harvesters: 1, upgraders: 1 });
		expect(cap()).toBe(1);
		expect(allocate()).toEqual([]);
	});

	it("queues one upgrader when there is none", () => {
		install({ room: refilling, harvesters: 1 });
		expect(allocate()).toHaveLength(1);
	});
});

describe("AC2: a max-level controller allows one upgrader", () => {
	it("RCL 8, full energy, one upgrader → nothing queued", () => {
		install({ room: { controllerLevel: 8 }, harvesters: 1, upgraders: 1 });
		expect(cap()).toBe(1);
		expect(allocate()).toEqual([]);
	});

	it("RCL 7, full energy, one upgrader → one queued", () => {
		install({ room: { controllerLevel: 7 }, harvesters: 1, upgraders: 1 });
		expect(cap()).toBeGreaterThanOrEqual(2);
		expect(allocate()).toHaveLength(1);
	});
});

describe("AC3: energy comes from the registered room, not the BaseRoom wrapper", () => {
	it("a full live room with a 0-energy wrapper still allows a second upgrader", () => {
		install({ harvesters: 1, upgraders: 1 });
		const live = liveRoom();
		expect(live.energyAvailable).toBe(300);
		expect(live.energyCapacityAvailable).toBe(300);
		// The trap: BaseRoom is a `new Room(name)`, whose energyAvailable is always 0
		expect(baseRoom().energyAvailable).toBe(0);

		expect(cap()).toBeGreaterThanOrEqual(2);
		expect(allocate()).toHaveLength(1);
	});
});

interface CapRow {
	label: string;
	/** The cap the design table states for the row. */
	statedCap: number;
	room?: RoomSpec;
	harvesters: number;
	depositTimes?: Record<string, unknown[]>;
	collectionTimes?: number[];
	objects?: ObjectRecord[];
	extraRooms?: RoomSpec[];
	/** Constructors in the world; `roomConstructors` of them should count for W1N1. */
	constructors: (index: number) => BuiltCreep[];
	roomConstructors: number;
	withdrawable: boolean;
}

/** One source at (10,10) with the given open neighbours; all other neighbours are walls. */
function singleSource(open: [number, number][]): RoomSpec {
	return {
		sources: [{ x: 10, y: 10 }],
		terrain: terrainGrid(wallsExcept(10, 10, 1, open)),
	};
}

const FIVE_SLOTS: [number, number][] = [
	[9, 10],
	[11, 10],
	[9, 11],
	[10, 11],
	[11, 11],
];
const twoConstructors = () => [constructorCreep(0), constructorCreep(1)];
const noConstructors = () => [];

const capRows: CapRow[] = [
	{
		label: "a: S=5, H=1, two constructors, no history",
		statedCap: 2,
		room: singleSource(FIVE_SLOTS),
		harvesters: 1,
		depositTimes: depositTime(0),
		constructors: twoConstructors,
		roomConstructors: 2,
		withdrawable: false,
	},
	{
		label: "b: as a, collection times [60]",
		statedCap: 3,
		room: singleSource(FIVE_SLOTS),
		harvesters: 1,
		depositTimes: depositTime(0),
		collectionTimes: [60],
		constructors: twoConstructors,
		roomConstructors: 2,
		withdrawable: false,
	},
	{
		label: "c: as a, plus a storage holding energy",
		statedCap: 4,
		room: singleSource(FIVE_SLOTS),
		harvesters: 1,
		depositTimes: depositTime(0),
		objects: [
			makeStructure({
				type: STRUCTURE_STORAGE,
				x: 30,
				y: 30,
				store: { energy: 1000 },
				storeCapacity: 1_000_000,
			}),
		],
		constructors: twoConstructors,
		roomConstructors: 2,
		withdrawable: true,
	},
	{
		label: "d: as a, plus an empty container",
		statedCap: 2,
		room: singleSource(FIVE_SLOTS),
		harvesters: 1,
		depositTimes: depositTime(0),
		objects: [
			makeStructure({
				type: STRUCTURE_CONTAINER,
				x: 30,
				y: 30,
				store: { energy: 0 },
				storeCapacity: 2000,
			}),
		],
		constructors: twoConstructors,
		roomConstructors: 2,
		withdrawable: false,
	},
	{
		label: "e: as a, one constructor in another room",
		statedCap: 3,
		room: singleSource(FIVE_SLOTS),
		harvesters: 1,
		depositTimes: depositTime(0),
		extraRooms: [{ name: "W2N1", spawn: false }],
		constructors: () => [constructorCreep(0), constructorCreep(1, "W2N1")],
		roomConstructors: 1,
		withdrawable: false,
	},
	{
		label: "f: as a, one constructor with a targetSource, one without",
		statedCap: 2,
		room: singleSource(FIVE_SLOTS),
		harvesters: 1,
		depositTimes: depositTime(0),
		constructors: () => [
			constructorCreep(0, "W1N1", SOURCE_0),
			constructorCreep(1),
		],
		roomConstructors: 2,
		withdrawable: false,
	},
	{
		label: "g: S=3, H=2, two constructors, no history (floor of 1)",
		statedCap: 1,
		room: singleSource([
			[9, 11],
			[10, 11],
			[11, 11],
		]),
		harvesters: 2,
		depositTimes: depositTime(0),
		constructors: twoConstructors,
		roomConstructors: 2,
		withdrawable: false,
	},
	{
		label: "h: S=4, H just under 3, no constructors",
		statedCap: 1,
		room: singleSource([
			[9, 10],
			[9, 11],
			[10, 11],
			[11, 11],
		]),
		harvesters: 3,
		depositTimes: depositTime(1e-5),
		constructors: noConstructors,
		roomConstructors: 0,
		withdrawable: false,
	},
	{
		label: "i: S=10, K=3",
		statedCap: 3,
		room: {
			sources: [
				{ x: 10, y: 10 },
				{ x: 40, y: 40 },
			],
			terrain: terrainGrid({
				...wallsExcept(40, 40, 1, [
					[39, 39],
					[41, 41],
				]),
				...wallsExcept(25, 5, 3, [
					[24, 4],
					[26, 6],
					[25, 8],
				]),
			}),
		},
		harvesters: 1,
		constructors: noConstructors,
		roomConstructors: 0,
		withdrawable: false,
	},
	{
		label: "k: K=0",
		statedCap: 1,
		room: { terrain: terrainGrid(wallsExcept(25, 5, 3, [])) },
		harvesters: 1,
		constructors: noConstructors,
		roomConstructors: 0,
		withdrawable: false,
	},
];

describe("AC4: the case-(b) cap table", () => {
	function installRow(row: CapRow, upgraders: number): void {
		install({
			room: row.room,
			harvesters: row.harvesters,
			upgraders,
			depositTimes: row.depositTimes,
			collectionTimes: row.collectionTimes,
			objects: row.objects,
			extraRooms: row.extraRooms,
			creeps: row.constructors(0),
		});
	}

	it.each(capRows)("$label → cap $statedCap", (row) => {
		installRow(row, 0);
		const expected = expectedCap(
			wcmConstructorSlots(
				row.roomConstructors,
				row.collectionTimes,
				row.withdrawable,
			),
		);
		expect(expected).toBe(row.statedCap);
		expect(cap()).toBe(expected);

		// One below the cap still queues
		installRow(row, expected - 1);
		expect(allocate()).toHaveLength(1);

		// At the cap nothing is queued
		installRow(row, expected);
		expect(cap()).toBe(expected);
		expect(allocate()).toEqual([]);
	});

	it("j: zero sources → cap 1; nothing is queued with 1 or 0 upgraders (empty body)", () => {
		install({ room: { sources: 0 }, upgraders: 1 });
		expect(cap()).toBe(1);
		expect(allocate()).toEqual([]);

		// With no sources there is no energy production, so the body is empty and never queued
		install({ room: { sources: 0 } });
		expect(allocate()).toEqual([]);
	});

	it("seeded collection times [null, -5] are treated as no history", () => {
		const row = capRows[0];
		install({
			room: row.room,
			harvesters: row.harvesters,
			depositTimes: row.depositTimes,
			collectionTimes: [null, -5],
			creeps: row.constructors(0),
		});
		const noHistory = expectedCap(wcmConstructorSlots(2, undefined, false));
		expect(noHistory).toBe(row.statedCap);
		expect(cap()).toBe(noHistory);
	});
});

describe("AC6: which creeps count as upgraders", () => {
	it("counts a spawning upgrader", () => {
		install({
			creeps: [
				makeCreep({
					name: "s1",
					spawning: true,
					memory: { role: "worker", targetTask: "upgrading" },
				}),
			],
		});
		expect(new UpgraderAllocator().countUpgraders("W1N1")).toBe(1);
	});

	it("excludes other-room, non-upgrading and Memory-only upgraders", () => {
		install({
			extraRooms: [{ name: "W2N1", spawn: false }],
			harvesters: 1,
			creeps: [
				upgrader(0),
				upgrader(1, "W2N1"),
				constructorCreep(0),
				makeCreep({
					name: "notWorker",
					memory: { role: "base_creep", targetTask: "upgrading" },
				}),
			],
			memory: {
				creeps: {
					ghost: { role: "worker", targetTask: "upgrading" },
				},
			},
		});
		expect(Memory.creeps.ghost).toBeDefined();
		const allocator = new UpgraderAllocator();
		expect(allocator.countUpgraders("W1N1")).toBe(1);
		expect(allocator.countUpgraders("W2N1")).toBe(1);
	});

	it("skips the id-less stub spawnCreep inserts this tick, without throwing", () => {
		install({
			harvesters: 1,
			upgraders: 1,
			room: { energyAvailable: 250, energyCapacityAvailable: 550 },
		});
		const rc = Game.spawns.Spawn1.spawnCreep([WORK, CARRY, MOVE], "stub", {
			memory: { role: "worker", targetTask: "upgrading" } as CreepMemory,
		});
		expect(rc).toBe(OK);
		expect(Game.creeps.stub).toBeDefined();
		expect(Game.creeps.stub.id).toBeUndefined();

		expect(new UpgraderAllocator().countUpgraders("W1N1")).toBe(1);
		// Refilling: cap 1, one real upgrader → nothing queued, and no throw
		expect(allocate()).toEqual([]);
	});

	it("the stub alone counts as zero, and a full room's cap still evaluates", () => {
		install({ harvesters: 1 });
		expect(
			Game.spawns.Spawn1.spawnCreep([WORK, CARRY, MOVE], "stub", {
				memory: { role: "worker", targetTask: "upgrading" } as CreepMemory,
			}),
		).toBe(OK);
		expect(new UpgraderAllocator().countUpgraders("W1N1")).toBe(0);
		expect(() => cap()).not.toThrow();
	});
});

describe("AC7: above the cap nothing is retasked", () => {
	it("4 upgraders in a refilling room: Memory unchanged, nothing queued", () => {
		install({
			harvesters: 1,
			upgraders: 4,
			room: { energyAvailable: 250, energyCapacityAvailable: 550 },
		});
		const room = baseRoom();
		const allocator = new UpgraderAllocator();
		expect(allocator.getUpgraderCap(liveRoom())).toBe(1);
		const before = JSON.stringify(Memory);

		allocator.allocateCreeps(room);

		expect(JSON.stringify(Memory)).toBe(before);
		expect(room.memory.spawnQueue).toHaveLength(0);
		for (let i = 0; i < 4; i++) {
			expect(Memory.creeps[`u${i}`]).toEqual({
				role: "worker",
				targetTask: "upgrading",
			});
		}
	});
});

describe("AC10: slot counts are heap-cached", () => {
	// K=3 is the binding term: S=16 on two open sources, one harvester
	const openTiles: [number, number][] = [
		[24, 4],
		[26, 6],
		[25, 8],
	];
	const terrain = terrainGrid(wallsExcept(25, 5, 3, openTiles));
	const wall = makeStructure({
		type: STRUCTURE_WALL,
		x: openTiles[0][0],
		y: openTiles[0][1],
	});
	const spec = (time: number, objects: ObjectRecord[] = []): ScenarioSpec => ({
		time,
		room: { terrain },
		harvesters: 1,
		upgraders: 1,
		objects,
	});

	it("warm ticks do no area looks or terrain fetches; a new structure recounts once", () => {
		install(spec(1), { tickOnly: true });
		let coldCap = 0;
		const cold = costOf(() => {
			coldCap = cap();
		});
		expect(cold.lookForAtArea).toBeGreaterThan(0);
		// Expected values are computed outside the measured window: they look uncached
		expect(coldCap).toBe(expectedCap(0));
		expect(coldCap).toBe(openTiles.length);

		for (let t = 2; t <= 11; t++) {
			install(spec(t), { tickOnly: true });
			let warmCap = 0;
			const cost = costOf(() => {
				// The upgrader is still below the cap, so this evaluates the cap and queues
				expect(allocate()).toHaveLength(1);
				warmCap = cap();
			});
			expect(cost.lookForAtArea, `tick ${t}`).toBe(0);
			expect(cost.getTerrain, `tick ${t}`).toBe(0);
			expect(warmCap, `tick ${t}`).toBe(coldCap);
		}

		// One more structure: a constructed wall on an open controller tile
		install(spec(12, [wall]), { tickOnly: true });
		let recountCap = 0;
		const recount = costOf(() => {
			recountCap = cap();
		});
		expect(recount.lookForAtArea).toBeGreaterThan(0);
		expect(recountCap).toBe(expectedCap(0));
		expect(recountCap).toBe(coldCap - 1);

		// Exactly one recount tick: the next ones are warm again
		for (let t = 13; t <= 14; t++) {
			install(spec(t, [wall]), { tickOnly: true });
			let warmCap = 0;
			const warm = costOf(() => {
				warmCap = cap();
			});
			expect(warm.lookForAtArea, `tick ${t}`).toBe(0);
			expect(warm.getTerrain, `tick ${t}`).toBe(0);
			expect(warmCap, `tick ${t}`).toBe(recountCap);
		}
	});

	it("a global reset rebuilds the same cap from a cold cache", async () => {
		install(spec(1), { tickOnly: true });
		const before = cap();
		install(spec(2), { tickOnly: true });
		expect(costOf(() => cap()).lookForAtArea).toBe(0);

		vi.resetModules();
		installScreepsGlobals(scenario(spec(3)), { reset: true });
		await importBot();
		const cost = costOf(() => {
			expect(cap()).toBe(before);
		});
		expect(cost.lookForAtArea).toBeGreaterThan(0);
	});
});

describe("AC12: no logging", () => {
	it("100 ticks without queueing log nothing", () => {
		const noQueue: ScenarioSpec[] = [
			// cap 1 while refilling, one upgrader
			{
				harvesters: 1,
				upgraders: 1,
				room: { energyAvailable: 250, energyCapacityAvailable: 550 },
			},
			// case (b) at the cap (K=0 → cap 1)
			{
				harvesters: 1,
				upgraders: 1,
				room: { terrain: terrainGrid(wallsExcept(25, 5, 3, [])) },
			},
			// empty body: no production
			{},
			// a worker already in the spawn queue
			{
				harvesters: 1,
				memory: {
					rooms: {
						W1N1: {
							spawnQueue: [
								{ role: "worker", body: [WORK], name: "queued", opts: {} },
							],
							energySpentHistory: {},
						},
					},
				},
			},
		];
		let logs = 0;
		for (let t = 1; t <= 100; t++) {
			install({ ...noQueue[t % noQueue.length], time: t }, { tickOnly: true });
			const room = baseRoom();
			const queueBefore = room.memory.spawnQueue.length;
			new UpgraderAllocator().allocateCreeps(room);
			expect(room.memory.spawnQueue).toHaveLength(queueBefore);
			logs += currentGlobals().logs.length;
		}
		expect(logs).toBe(0);
	});

	it("queueing an upgrader logs nothing either", () => {
		const events = 10;
		let logs = 0;
		for (let t = 1; t <= events; t++) {
			install({ time: t, harvesters: 1, upgraders: 1 }, { tickOnly: true });
			expect(allocate()).toHaveLength(1);
			logs += currentGlobals().logs.length;
		}
		expect(logs).toBeLessThanOrEqual(events);
		expect(logs).toBe(0);
	});
});

describe("cost proxies per allocateCreeps call", () => {
	it("warm case (b): one FIND_STRUCTURES and no looks, terrain, ids, minerals or Room constructions", () => {
		install({ time: 1, harvesters: 1, upgraders: 1 }, { tickOnly: true });
		allocate();
		install({ time: 2, harvesters: 1, upgraders: 1 }, { tickOnly: true });
		const room = baseRoom();
		const allocator = new UpgraderAllocator();
		const cost = costOf(() => allocator.allocateCreeps(room));
		expect(upgraderEntries(room)).toHaveLength(1);
		expect(cost).toEqual({
			lookForAtArea: 0,
			getTerrain: 0,
			getObjectById: 0,
			roomConstructed: 0,
			structures: 1,
			minerals: 0,
		});
	});

	it.each([
		["no upgraders", { harvesters: 1 }],
		[
			"case (a): refilling",
			{
				harvesters: 1,
				upgraders: 1,
				room: { energyAvailable: 250, energyCapacityAvailable: 550 },
			},
		],
		[
			"case (a): max level",
			{ harvesters: 1, upgraders: 1, room: { controllerLevel: 8 } },
		],
	] as [string, ScenarioSpec][])(
		"%s: no FIND_STRUCTURES and no area looks",
		(_label, scenarioSpec) => {
			install(scenarioSpec);
			const room = baseRoom();
			const allocator = new UpgraderAllocator();
			const cost = costOf(() => allocator.allocateCreeps(room));
			expect(cost.structures).toBe(0);
			expect(cost.lookForAtArea).toBe(0);
			expect(cost.getTerrain).toBe(0);
		},
	);

	it("cold case (b) with two sources: at most 3 area looks and terrain fetches, 1 mineral find", () => {
		install({ harvesters: 1, upgraders: 1 });
		const room = baseRoom();
		const allocator = new UpgraderAllocator();
		const cost = costOf(() => allocator.allocateCreeps(room));
		expect(cost.lookForAtArea).toBeGreaterThan(0);
		expect(cost.lookForAtArea).toBeLessThanOrEqual(3);
		expect(cost.getTerrain).toBeLessThanOrEqual(3);
		expect(cost.minerals).toBeLessThanOrEqual(1);
		expect(cost.structures).toBe(1);
	});
});

/** Paths of values a JSON round-trip would change or drop. */
function nonJsonValues(value: unknown, path: string): string[] {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean"
	) {
		return [];
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? [] : [path];
	}
	if (Array.isArray(value)) {
		return value.flatMap((item, i) => nonJsonValues(item, `${path}[${i}]`));
	}
	if (typeof value === "object") {
		const proto = Object.getPrototypeOf(value);
		if (proto !== null && proto !== Object.prototype) {
			return [path];
		}
		return Object.entries(value).flatMap(([key, item]) =>
			nonJsonValues(item, `${path}.${key}`),
		);
	}
	return [path];
}

describe("Memory shape", () => {
	const ROOT_KEYS = ["creeps", "rooms", "allocator"];
	const ROOM_KEYS = ["spawnQueue", "energySpentHistory"];
	const ALLOCATOR_KEYS = ["_sourceDepositTimes", "_collectionTimes"];
	// Every key of WorkerCreepMemory / BaseCreepMemory (src/creep.types.ts)
	const CREEP_KEYS = [
		"role",
		"currentTask",
		"targetTask",
		"home",
		"room",
		"spawner",
		"toRecycle",
		"targetSource",
		"startTime",
		"returningTo",
		"targetConstructionSite",
		"collectingSince",
	];

	it("20 ticks of allocating and spawning: JSON round-trips, no keys outside the allowlist", () => {
		let memory: unknown = scenario({
			harvesters: 1,
			upgraders: 1,
			creeps: [constructorCreep(0)],
			collectionTimes: [60],
		}).memory;
		let spawned = 0;
		for (let t = 1; t <= 20; t++) {
			const world = scenario({
				time: t,
				harvesters: 1,
				upgraders: 1,
				creeps: [constructorCreep(0)],
			});
			installScreepsGlobals(
				{ ...world, memory: memory as Record<string, unknown> },
				{ tickOnly: true },
			);
			const room = baseRoom();
			new UpgraderAllocator().allocateCreeps(room);
			room.tick();
			// Only values JSON keeps unchanged: no undefined, NaN/Infinity, functions or classes
			expect(nonJsonValues(Memory, "Memory"), `tick ${t}`).toEqual([]);
			spawned += currentGlobals().intents.filter(
				(i) => i.name === "spawnCreep",
			).length;
			memory = JSON.parse(JSON.stringify(Memory));
		}
		// Upgraders were queued and spawned along the way
		expect(spawned).toBeGreaterThan(0);

		const final = memory as Record<string, Record<string, unknown>>;
		expect(
			Object.keys(final).filter((key) => !ROOT_KEYS.includes(key)),
		).toEqual([]);
		for (const roomMemory of Object.values(final.rooms)) {
			expect(
				Object.keys(roomMemory as object).filter(
					(key) => !ROOM_KEYS.includes(key),
				),
			).toEqual([]);
		}
		expect(
			Object.keys(final.allocator).filter(
				(key) => !ALLOCATOR_KEYS.includes(key),
			),
		).toEqual([]);
		for (const creepMemory of Object.values(final.creeps)) {
			expect(
				Object.keys(creepMemory as object).filter(
					(key) => !CREEP_KEYS.includes(key),
				),
			).toEqual([]);
		}
	});
});
