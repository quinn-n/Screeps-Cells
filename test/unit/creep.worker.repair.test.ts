/**
 * WorkerCreep's repairing task (src/creep.worker.ts). AC3 (target selection: band, range, id
 * tiebreak, keeping and replacing the stored target, parking with no candidates), AC4 (the repair
 * and moveTo return-code matrix, the refill path, the ERR_NO_PATH skip loop), AC5 (release by the
 * allocator), the creep side of AC9 (a repairer in a room that isn't mine parks), a multi-tick
 * refill round trip, and the creep-level AC12 cost proxies.
 *
 * Every test re-imports the bot after vi.resetModules(): src/room.repair memoizes candidates by
 * Game.time and tests reuse small times, so each test starts with a cold memo (like a global
 * reset). Expected values come from the game constants the harness installs from @screeps/common.
 * Cost counters are asserted as deltas: other bot code calls find and getObjectById too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerCreepMemory } from "../../src/creep.types";
import {
	damagedWorld,
	makeCreep,
	makeRoom,
	makeStructure,
	makeWorld,
	type RoomSpec,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
} from "../setup/install-globals";
import type {
	Intent,
	ObjectRecord,
	WorldFixture,
} from "../setup/screeps-globals";

type WorkerModule = typeof import("../../src/creep.worker");
type RepairModule = typeof import("../../src/room.repair");

let WorkerCreep: WorkerModule["WorkerCreep"];
let repair: RepairModule;
let HISTORY_LENGTH: number;

beforeEach(async () => {
	vi.resetModules();
	WorkerCreep = (await import("../../src/creep.worker")).WorkerCreep;
	repair = await import("../../src/room.repair");
	HISTORY_LENGTH = (await import("../../src/allocator.base")).default
		.HISTORY_LENGTH;
});

afterEach(() => {
	vi.restoreAllMocks();
});

const ROOM = "W1N1";
const SEEDED_COLLECTION_TIME = 60;

// ---------------------------------------------------------------------------------------------
// World builders

function road(x: number, y: number, hits: number): ObjectRecord {
	return makeStructure({
		type: STRUCTURE_ROAD,
		x,
		y,
		hits,
		hitsMax: ROAD_HITS,
	});
}

/** A road at half its hits: a normal (band 1) candidate. */
function damagedRoad(x: number, y: number): ObjectRecord {
	return road(x, y, ROAD_HITS / 2);
}

/** A road with 1 hit: a critical (band 0) candidate. */
function criticalRoad(x: number, y: number): ObjectRecord {
	return road(x, y, 1);
}

/** A fresh constructed wall: a fortify (band 2) candidate. */
function freshWall(x: number, y: number): ObjectRecord {
	return makeStructure({
		type: STRUCTURE_WALL,
		x,
		y,
		hits: WALL_HITS,
		hitsMax: WALL_HITS_MAX,
	});
}

/** An empty container: nothing to withdraw, so refilling falls back to harvesting. */
function emptyContainer(): ObjectRecord {
	return makeStructure({
		type: STRUCTURE_CONTAINER,
		x: 24,
		y: 27,
		store: { energy: 0 },
		storeCapacity: CONTAINER_CAPACITY,
		hits: CONTAINER_HITS,
	});
}

interface RepairerSpec {
	name?: string;
	x?: number;
	y?: number;
	store?: Record<string, number>;
	body?: string[];
	/** Seeded memory on top of { role: "worker", targetTask: "repairing" }; `null` for none. */
	memory?: Partial<WorkerCreepMemory> | null;
}

interface WorldOptions {
	time?: number;
	objects?: ObjectRecord[];
	repairers?: RepairerSpec[];
	room?: RoomSpec;
	memory?: Record<string, unknown>;
	actionResults?: Record<string, number>;
}

/** W1N1 at RCL 2 with two sources, `objects`, and repairers (default one: r1 at 25,25 with 50 energy). */
function repairWorld(options: WorldOptions = {}): WorldFixture {
	return makeWorld({
		time: options.time ?? 1,
		rooms: [
			makeRoom({
				name: ROOM,
				sources: 2,
				controllerLevel: 2,
				...options.room,
			}),
		],
		creeps: (options.repairers ?? [{}]).map((spec) =>
			makeCreep({
				name: spec.name ?? "r1",
				x: spec.x ?? 25,
				y: spec.y ?? 25,
				body: spec.body,
				store: spec.store ?? { energy: 50 },
				memory:
					spec.memory === null
						? undefined
						: { role: "worker", targetTask: "repairing", ...spec.memory },
			}),
		),
		objects: options.objects ?? [],
		memory: options.memory ?? {
			allocator: {
				_sourceDepositTimes: {},
				_collectionTimes: { [ROOM]: [SEEDED_COLLECTION_TIME] },
			},
		},
		actionResults: options.actionResults,
	});
}

/** damagedWorld with r1's store replaced and the given forced action results. */
function damaged(
	options: {
		time?: number;
		r1Store?: Record<string, number>;
		containerStore?: Record<string, number>;
		actionResults?: Record<string, number>;
	} = {},
): WorldFixture {
	const world = damagedWorld(options.time ?? 1);
	const objects = (world.objects ?? []).map((record) => {
		if (record.id === "creep-r1" && options.r1Store !== undefined) {
			return { ...record, store: options.r1Store };
		}
		if (
			record.type === STRUCTURE_CONTAINER &&
			options.containerStore !== undefined
		) {
			return { ...record, store: options.containerStore };
		}
		return record;
	});
	return { ...world, objects, actionResults: options.actionResults };
}

/** The id of damagedWorld's structure of `type` (one of each). */
function damagedId(type: StructureConstant): string {
	const record = (damagedWorld(1).objects ?? []).find((r) => r.type === type);
	if (record === undefined) {
		throw new Error(`damagedWorld has no ${type}`);
	}
	return record.id;
}

// ---------------------------------------------------------------------------------------------
// Observation helpers

function tick(name = "r1"): void {
	WorkerCreep.fromCreep(Game.creeps[name]).tick();
}

/** The creep's live memory this tick. */
function mem(name = "r1"): Partial<WorkerCreepMemory> {
	return Memory.creeps[name] as Partial<WorkerCreepMemory>;
}

/** The creep's memory as the engine commits it (undefined values drop out). */
function committed(name = "r1"): Record<string, unknown> {
	return JSON.parse(JSON.stringify(Memory.creeps[name])) as Record<
		string,
		unknown
	>;
}

function intents(name: string, creep = "r1"): Intent[] {
	return currentGlobals().intents.filter(
		(i) => i.name === name && i.id === `creep-${creep}`,
	);
}

function targetOf(intent: Intent): string | undefined {
	return (intent.args[0] as { id?: string } | undefined)?.id;
}

function collectionTimes(): number[] {
	return Memory.allocator._collectionTimes[ROOM] ?? [];
}

function structuresFinds(): number {
	return currentGlobals().calls.findByType[FIND_STRUCTURES] ?? 0;
}

// ---------------------------------------------------------------------------------------------

describe("AC3: target selection", () => {
	it("prefers a critical (band 0) target over a closer normal (band 1) one", () => {
		const near = damagedRoad(26, 25);
		const far = criticalRoad(40, 25);
		installScreepsGlobals(repairWorld({ objects: [near, far] }));

		tick();

		expect(mem().targetRepairStructure).toBe(far.id);
		expect(intents("repair").map(targetOf)).toEqual([far.id]);
	});

	it("prefers a normal (band 1) target over a closer fortify (band 2) one", () => {
		const near = freshWall(26, 25);
		const far = damagedRoad(40, 25);
		installScreepsGlobals(repairWorld({ objects: [near, far] }));

		tick();

		expect(mem().targetRepairStructure).toBe(far.id);
		expect(intents("repair").map(targetOf)).toEqual([far.id]);
	});

	it("within a band, picks the closest target", () => {
		const far = damagedRoad(35, 25);
		const near = damagedRoad(28, 25);
		installScreepsGlobals(repairWorld({ objects: [far, near] }));

		tick();

		expect(mem().targetRepairStructure).toBe(near.id);
	});

	it("within a band and range, picks the smallest id", () => {
		// Both 3 tiles from (25,25); "W1N1-road-22-25" < "W1N1-road-28-25"
		const right = damagedRoad(28, 25);
		const left = damagedRoad(22, 25);
		expect(left.id < right.id).toBe(true);
		installScreepsGlobals(repairWorld({ objects: [right, left] }));

		tick();

		expect(mem().targetRepairStructure).toBe(left.id);
	});

	it("keeps its stored target below goal even when a critical target appears", () => {
		const stored = damagedRoad(26, 25);
		const critical = criticalRoad(27, 25);
		installScreepsGlobals(
			repairWorld({
				objects: [stored, critical],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: stored.id as Id<Structure>,
						},
					},
				],
			}),
		);

		tick();

		expect(mem().targetRepairStructure).toBe(stored.id);
		expect(intents("repair").map(targetOf)).toEqual([stored.id]);
	});

	it("keeps a stored target that is above the start threshold but below its goal", () => {
		const stored = road(26, 25, ROAD_HITS - 1);
		const other = damagedRoad(27, 25);
		installScreepsGlobals(
			repairWorld({
				objects: [stored, other],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: stored.id as Id<Structure>,
						},
					},
				],
			}),
		);
		// Not a candidate any more, but still worth finishing
		expect(
			repair.getRepairCandidates(Game.rooms[ROOM]).map((c) => c.id),
		).toEqual([other.id]);

		tick();

		expect(mem().targetRepairStructure).toBe(stored.id);
		expect(intents("repair").map(targetOf)).toEqual([stored.id]);
	});

	it("replaces a stored target that no longer exists in the same tick", () => {
		const next = damagedRoad(30, 25);
		installScreepsGlobals(
			repairWorld({
				objects: [next],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: "W1N1-road-26-25" as Id<Structure>,
						},
					},
				],
			}),
		);
		expect(Game.getObjectById("W1N1-road-26-25" as Id<Structure>)).toBeNull();

		tick();

		expect(mem().targetRepairStructure).toBe(next.id);
		expect(intents("repair").map(targetOf)).toEqual([next.id]);
	});

	it("replaces a stored target at its goal hits in the same tick", () => {
		const repaired = road(26, 25, ROAD_HITS);
		const next = damagedRoad(30, 25);
		installScreepsGlobals(
			repairWorld({
				objects: [repaired, next],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: repaired.id as Id<Structure>,
						},
					},
				],
			}),
		);

		tick();

		expect(mem().targetRepairStructure).toBe(next.id);
		expect(intents("repair").map(targetOf)).toEqual([next.id]);
	});

	it("parks when the room has nothing to repair", () => {
		installScreepsGlobals(
			repairWorld({
				objects: [road(26, 25, ROAD_HITS)],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: "W1N1-road-26-25" as Id<Structure>,
							collectingSince: 1,
						},
					},
				],
				time: 5,
			}),
		);

		tick();

		const memory = committed();
		expect(memory).not.toHaveProperty("targetTask");
		expect(memory).not.toHaveProperty("targetRepairStructure");
		expect(memory).not.toHaveProperty("collectingSince");
		expect(mem().currentTask).toBeUndefined();
		expect(intents("repair")).toHaveLength(0);
		expect(intents("moveTo")).toHaveLength(0);
	});
});

describe("AC4: return codes", () => {
	it("OK: one repair intent, no move, and the collection trip is recorded", () => {
		const target = damagedRoad(26, 25);
		const seeded = Array.from(
			{ length: HISTORY_LENGTH },
			(_unused, index) => 100 + index,
		);
		installScreepsGlobals(
			repairWorld({
				time: 10,
				objects: [target],
				repairers: [
					{ memory: { currentTask: "repairing", collectingSince: 2 } },
				],
				memory: {
					allocator: {
						_sourceDepositTimes: {},
						_collectionTimes: { [ROOM]: seeded },
					},
				},
			}),
		);

		tick();

		expect(intents("repair").map(targetOf)).toEqual([target.id]);
		expect(intents("moveTo")).toHaveLength(0);
		expect(mem().collectingSince).toBeUndefined();
		// Exactly one entry added at the front; the ring buffer stays at HISTORY_LENGTH
		expect(collectionTimes()).toEqual([10 - 2, ...seeded.slice(0, -1)]);
	});

	it("OK without a collection clock running records no collection time", () => {
		installScreepsGlobals(repairWorld({ objects: [damagedRoad(26, 25)] }));

		tick();

		expect(intents("repair")).toHaveLength(1);
		expect(collectionTimes()).toEqual([SEEDED_COLLECTION_TIME]);
	});

	it("ERR_NOT_IN_RANGE: moves toward the target once, within repair range", () => {
		const target = damagedRoad(40, 25);
		installScreepsGlobals(
			repairWorld({
				objects: [target],
				actionResults: { repair: ERR_NOT_IN_RANGE },
			}),
		);

		tick();

		const moves = intents("moveTo");
		expect(moves).toHaveLength(1);
		expect(targetOf(moves[0])).toBe(target.id);
		expect(moves[0].args[1]).toEqual({ range: repair.REPAIR_RANGE });
		expect(mem().targetRepairStructure).toBe(target.id);
		expect(collectionTimes()).toEqual([SEEDED_COLLECTION_TIME]);
	});

	it("empty store with a stocked container: withdraws and starts the collection clock", () => {
		installScreepsGlobals(damaged({ time: 7, r1Store: {} }));

		tick();

		const withdraws = intents("withdraw");
		expect(withdraws.map(targetOf)).toEqual([damagedId(STRUCTURE_CONTAINER)]);
		expect(withdraws[0].args[1]).toBe(RESOURCE_ENERGY);
		expect(intents("repair")).toHaveLength(0);
		expect(intents("moveTo")).toHaveLength(0);
		expect(mem().collectingSince).toBe(7);
		expect(mem().currentTask).toBe("repairing");
	});

	it("empty store and nothing to withdraw: harvests from the closest source", () => {
		installScreepsGlobals(
			damaged({ time: 7, r1Store: {}, containerStore: { energy: 0 } }),
		);

		tick();

		// r1 at (25,26): source-1 at (40,40) is 15 tiles away, source-0 at (10,10) is 16
		expect(mem().targetSource).toBe("W1N1-source-1");
		expect(mem().currentTask).toBe("harvesting");
		expect(mem().collectingSince).toBe(7);
		expect(intents("repair")).toHaveLength(0);
		expect(intents("withdraw")).toHaveLength(0);
	});

	it("ERR_NOT_ENOUGH_RESOURCES: takes the refill path", () => {
		installScreepsGlobals(
			damaged({
				time: 7,
				actionResults: { repair: ERR_NOT_ENOUGH_RESOURCES },
			}),
		);

		tick();

		expect(intents("repair")).toHaveLength(1);
		expect(intents("withdraw").map(targetOf)).toEqual([
			damagedId(STRUCTURE_CONTAINER),
		]);
		expect(mem().collectingSince).toBe(7);
	});

	it("ERR_INVALID_TARGET: drops the target and keeps the task", () => {
		installScreepsGlobals(
			damaged({ actionResults: { repair: ERR_INVALID_TARGET } }),
		);

		tick();

		expect(committed()).not.toHaveProperty("targetRepairStructure");
		expect(mem().targetTask).toBe("repairing");
		expect(mem().currentTask).toBe("repairing");
		expect(intents("moveTo")).toHaveLength(0);
	});

	it("ERR_NO_BODYPART: parks with exactly one log line", () => {
		installScreepsGlobals(
			damaged({ actionResults: { repair: ERR_NO_BODYPART } }),
		);

		tick();

		const memory = committed();
		expect(memory).not.toHaveProperty("targetTask");
		expect(memory).not.toHaveProperty("targetRepairStructure");
		expect(memory).not.toHaveProperty("collectingSince");
		expect(mem().currentTask).toBeUndefined();
		const logs = currentGlobals().logs;
		expect(logs).toHaveLength(1);
		expect(logs[0].message).toBe(
			"Creep r1 in room W1N1 can't repair: no WORK parts; parking",
		);
		expect(logs[0].escape).toBe(true);
	});

	it.each([
		["ERR_BUSY", ERR_BUSY],
		["ERR_NOT_OWNER", ERR_NOT_OWNER],
		["ERR_TIRED", ERR_TIRED],
	])("%s: changes nothing in Memory", (_label, code) => {
		installScreepsGlobals(
			repairWorld({
				time: 5,
				objects: [damagedRoad(30, 25)],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: "W1N1-road-30-25" as Id<Structure>,
							collectingSince: 1,
						},
					},
				],
				actionResults: { repair: code },
			}),
		);
		const creep = WorkerCreep.fromCreep(Game.creeps.r1);
		// After construction: the BaseRoom wrapper initializes room memory on its own
		const before = JSON.parse(JSON.stringify(Memory)) as unknown;

		creep.tick();

		expect(JSON.parse(JSON.stringify(Memory))).toEqual(before);
		expect(intents("repair")).toHaveLength(1);
		expect(intents("moveTo")).toHaveLength(0);
	});

	it("moveTo ERR_NO_PATH every time: tries 3 targets, then idles without a target", () => {
		installScreepsGlobals(
			damaged({
				actionResults: { repair: ERR_NOT_IN_RANGE, moveTo: ERR_NO_PATH },
			}),
		);
		// Four candidates, so a fourth would be available if the loop didn't stop at 3
		expect(repair.getRepairCandidates(Game.rooms[ROOM])).toHaveLength(4);

		tick();

		// Band 0 rampart, then band 1 by range: the container (1 tile), the road (5 tiles)
		expect(intents("moveTo").map(targetOf)).toEqual([
			damagedId(STRUCTURE_RAMPART),
			damagedId(STRUCTURE_CONTAINER),
			damagedId(STRUCTURE_ROAD),
		]);
		expect(committed()).not.toHaveProperty("targetRepairStructure");
		expect(mem().targetTask).toBe("repairing");
		expect(mem().currentTask).toBe("repairing");
	});

	it("moveTo ERR_NO_PATH then OK: keeps the second-best target", () => {
		installScreepsGlobals(
			damaged({ actionResults: { repair: ERR_NOT_IN_RANGE } }),
		);
		const moveTo = vi
			.spyOn(currentGlobals().classes.Creep.prototype, "moveTo")
			.mockReturnValueOnce(ERR_NO_PATH)
			.mockReturnValueOnce(OK);

		tick();

		expect(moveTo).toHaveBeenCalledTimes(2);
		expect(
			moveTo.mock.calls.map((args) => (args[0] as { id?: string }).id),
		).toEqual([damagedId(STRUCTURE_RAMPART), damagedId(STRUCTURE_CONTAINER)]);
		expect(mem().targetRepairStructure).toBe(damagedId(STRUCTURE_CONTAINER));
		expect(mem().targetTask).toBe("repairing");
	});

	it("ERR_NO_PATH with no other candidate: idles this tick, still repairing", () => {
		installScreepsGlobals(
			repairWorld({
				objects: [damagedRoad(40, 25)],
				actionResults: { repair: ERR_NOT_IN_RANGE, moveTo: ERR_NO_PATH },
			}),
		);

		tick();

		expect(intents("moveTo")).toHaveLength(1);
		expect(committed()).not.toHaveProperty("targetRepairStructure");
		expect(mem().targetTask).toBe("repairing");
		expect(mem().currentTask).toBe("repairing");
	});
});

describe("AC5: released by the allocator", () => {
	it.each([
		["building", "building" as const],
		["unset", undefined],
	])("targetTask %s: drops the repair job in the same tick", (_label, task) => {
		installScreepsGlobals(
			repairWorld({
				time: 5,
				objects: [damagedRoad(26, 25)],
				repairers: [
					{
						memory: {
							targetTask: task,
							currentTask: "repairing",
							targetRepairStructure: "W1N1-road-26-25" as Id<Structure>,
							collectingSince: 1,
						},
					},
				],
			}),
		);

		tick();

		const memory = committed();
		expect(memory).not.toHaveProperty("targetRepairStructure");
		expect(memory).not.toHaveProperty("collectingSince");
		expect(mem().currentTask).toBe(task);
		expect(mem().currentTask).toBe(mem().targetTask);
		expect(intents("repair")).toHaveLength(0);
	});
});

describe("AC9 (creep side): a repairer in a room that isn't mine parks", () => {
	it.each([
		["an unowned controller", { controllerLevel: 0 }],
		["no controller", { controllerLevel: null }],
	])("room with %s", (_label, room: RoomSpec) => {
		installScreepsGlobals(
			repairWorld({
				room,
				objects: [damagedRoad(26, 25)],
				repairers: [{ memory: { currentTask: "repairing" } }],
			}),
		);
		const finds = structuresFinds();

		tick();

		expect(committed()).not.toHaveProperty("targetTask");
		expect(committed()).not.toHaveProperty("targetRepairStructure");
		expect(mem().currentTask).toBeUndefined();
		expect(intents("repair")).toHaveLength(0);
		expect(structuresFinds() - finds).toBe(0);
	});
});

describe("refill round trip over several ticks", () => {
	it("harvests when empty, goes back to repairing when full, records one collection time", () => {
		const target = damagedRoad(30, 30);
		let memory: Record<string, unknown> | undefined;
		const step = (
			time: number,
			r1: RepairerSpec,
			actionResults?: Record<string, number>,
		): void => {
			installScreepsGlobals(
				repairWorld({
					time,
					objects: [target, emptyContainer()],
					// Seed creep memory on the first tick only; later ticks carry committed Memory
					repairers: [time === 1 ? r1 : { ...r1, memory: null }],
					memory,
					actionResults,
				}),
			);
			tick();
			memory = JSON.parse(JSON.stringify(Memory)) as Record<string, unknown>;
		};

		// t=1: empty, nothing to withdraw → harvest from the closest source
		step(1, { x: 25, y: 26, store: {} });
		expect(mem().currentTask).toBe("harvesting");
		expect(mem().targetSource).toBe("W1N1-source-1");
		expect(mem().collectingSince).toBe(1);
		expect(mem().targetRepairStructure).toBe(target.id);

		// t=2: at the source, part full → keeps harvesting
		step(2, { x: 39, y: 39, store: { energy: 20 } });
		expect(intents("harvest").map(targetOf)).toEqual(["W1N1-source-1"]);
		expect(mem().currentTask).toBe("harvesting");

		// t=3: full → back to repairing in the same tick, walking to the target
		step(
			3,
			{ x: 39, y: 39, store: { energy: 50 } },
			{
				repair: ERR_NOT_IN_RANGE,
			},
		);
		expect(mem().currentTask).toBe("repairing");
		expect(mem().targetSource).toBeUndefined();
		expect(intents("moveTo").map(targetOf)).toEqual([target.id]);
		expect(mem().collectingSince).toBe(1);
		expect(collectionTimes()).toEqual([SEEDED_COLLECTION_TIME]);

		// t=4: in range, repair OK → exactly one collection time, 4 - 1 ticks
		step(4, { x: 30, y: 32, store: { energy: 50 } });
		expect(intents("repair").map(targetOf)).toEqual([target.id]);
		expect(mem().collectingSince).toBeUndefined();
		expect(collectionTimes()).toEqual([4 - 1, SEEDED_COLLECTION_TIME]);
	});
});

describe("AC12 (creep level): cost proxies", () => {
	it("three repairers picking targets in one tick share one FIND_STRUCTURES pass", () => {
		const roads = [
			damagedRoad(26, 25),
			damagedRoad(30, 25),
			damagedRoad(35, 25),
		];
		installScreepsGlobals(
			repairWorld({
				objects: roads,
				repairers: [{ name: "r1" }, { name: "r2" }, { name: "r3" }],
			}),
		);
		const finds = structuresFinds();

		for (const name of ["r1", "r2", "r3"]) {
			tick(name);
		}

		expect(structuresFinds() - finds).toBe(1);
		for (const name of ["r1", "r2", "r3"]) {
			expect(mem(name).targetRepairStructure).toBe(roads[0].id);
		}
	});

	it("a kept target costs at most one getObjectById and no find", () => {
		const stored = damagedRoad(26, 25);
		installScreepsGlobals(
			repairWorld({
				objects: [stored, damagedRoad(30, 25)],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: stored.id as Id<Structure>,
						},
					},
				],
			}),
		);
		const creep = WorkerCreep.fromCreep(Game.creeps.r1);
		const lookups = currentGlobals().calls.getObjectById;
		const finds = structuresFinds();

		creep.tick();

		expect(currentGlobals().calls.getObjectById - lookups).toBeLessThanOrEqual(
			1,
		);
		expect(structuresFinds() - finds).toBe(0);
		expect(intents("repair").map(targetOf)).toEqual([stored.id]);
	});

	it.each([
		["repairing in range", OK],
		["walking to the target", ERR_NOT_IN_RANGE],
	])("steady state (%s): at most 2 intents and no logs", (_label, code) => {
		const stored = damagedRoad(30, 25);
		installScreepsGlobals(
			repairWorld({
				objects: [stored],
				repairers: [
					{
						memory: {
							currentTask: "repairing",
							targetRepairStructure: stored.id as Id<Structure>,
						},
					},
				],
				actionResults: { repair: code },
			}),
		);

		tick();

		const own = currentGlobals().intents.filter((i) => i.id === "creep-r1");
		expect(own.length).toBeGreaterThan(0);
		expect(own.length).toBeLessThanOrEqual(2);
		expect(currentGlobals().logs).toHaveLength(0);
	});
});
