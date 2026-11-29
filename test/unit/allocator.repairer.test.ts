/**
 * RepairerAllocator (src/allocator.repairer.ts), not yet wired into the loop: spawn rules and the
 * cap (AC6), reuse of parked workers (AC7), release once nothing is left plus the targeted-
 * structure hysteresis (AC8), the allocator side of unowned rooms (AC9), the repair-rate formula,
 * fast-check properties of the body sizing, and per-call cost proxies.
 *
 * src/room.repair memoizes candidates per Game.time and most tests reuse one tick, so every test
 * re-imports the bot modules after vi.resetModules() (a cold memo, like a global reset). Expected
 * numbers come from the game constants the harness installs from @screeps/common and from the
 * allocator's own helpers, never copied decimals.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerCreepMemory } from "../../src/creep.types";
import { mean } from "../../src/misc";
import {
	type BuiltCreep,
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
import type { ObjectRecord, WorldFixture } from "../setup/screeps-globals";

type RepairerModule = typeof import("../../src/allocator.repairer");
type RoomModule = typeof import("../../src/room");
type RoomRepairModule = typeof import("../../src/room.repair");

let RepairerAllocator: RepairerModule["default"];
let BaseRoom: RoomModule["BaseRoom"];
let repair: RoomRepairModule;

beforeEach(async () => {
	vi.resetModules();
	RepairerAllocator = (await import("../../src/allocator.repairer")).default;
	BaseRoom = (await import("../../src/room")).BaseRoom;
	repair = await import("../../src/room.repair");
});

afterEach(() => {
	vi.restoreAllMocks();
});

const COLLECTION_TIMES = [60];

/** A worker creep in `room`; no targetTask means parked. */
function worker(
	name: string,
	memory: Record<string, unknown> = {},
	options: { room?: string; body?: string[] } = {},
): BuiltCreep {
	return makeCreep({
		name,
		room: options.room,
		x: 20,
		y: 20,
		body: options.body,
		memory: { role: "worker", ...memory },
	});
}

function repairer(
	name: string,
	options: { room?: string; body?: string[]; target?: string } = {},
): BuiltCreep {
	return worker(
		name,
		{
			targetTask: "repairing",
			...(options.target === undefined
				? {}
				: { targetRepairStructure: options.target }),
		},
		options,
	);
}

/**
 * Set the hits of `creep`'s first `count` WORK parts (default all) to 0, as combat damage does;
 * the harness's getActiveBodyparts counts only parts with hits > 0, like the engine's.
 */
function breakWorkParts(
	creep: BuiltCreep,
	count = Number.POSITIVE_INFINITY,
): BuiltCreep {
	let broken = 0;
	for (const part of creep.object.body as { type: string; hits: number }[]) {
		if (part.type === WORK && broken < count) {
			part.hits = 0;
			broken++;
		}
	}
	return creep;
}

/** `n` [WORK, CARRY, MOVE] segments as body part strings. */
function wcm(n: number): string[] {
	return Array.from({ length: n }, () => [WORK, CARRY, MOVE]).flat();
}

/** A damaged structure record (makeStructure ids: `${room}-${type}-${x}-${y}`). */
function damaged(
	type: string,
	x: number,
	hits: number,
	hitsMax: number,
	room = "W1N1",
): ObjectRecord {
	return makeStructure({ type, x, y: 30, room, hits, hitsMax });
}

/** A container at half its hits: a backlog far above one body's cost, nothing critical. */
function bigBacklog(room = "W1N1"): ObjectRecord {
	return damaged(
		STRUCTURE_CONTAINER,
		24,
		CONTAINER_HITS / 2,
		CONTAINER_HITS,
		room,
	);
}

interface ScenarioSpec {
	time?: number;
	room?: RoomSpec;
	extraRooms?: RoomSpec[];
	creeps?: BuiltCreep[];
	objects?: ObjectRecord[];
	spawnQueue?: unknown[];
	/** W1N1's recorded collection times; default COLLECTION_TIMES. */
	collectionTimes?: number[];
}

/** W1N1 at RCL 2, 300/300 energy, two sources, one recorded collection time. */
function scenario(spec: ScenarioSpec = {}): WorldFixture {
	const memory: Record<string, unknown> = {
		allocator: {
			_sourceDepositTimes: {},
			_collectionTimes: { W1N1: spec.collectionTimes ?? COLLECTION_TIMES },
		},
	};
	if (spec.spawnQueue !== undefined) {
		memory.rooms = {
			W1N1: { spawnQueue: spec.spawnQueue, energySpentHistory: {} },
		};
	}
	return makeWorld({
		time: spec.time ?? 100,
		rooms: [
			makeRoom({ name: "W1N1", controllerLevel: 2, ...spec.room }),
			...(spec.extraRooms ?? []).map((room) => makeRoom(room)),
		],
		creeps: spec.creeps,
		objects: spec.objects,
		memory,
	});
}

function install(spec: ScenarioSpec = {}): void {
	installScreepsGlobals(scenario(spec));
}

function liveRoom(name = "W1N1"): Room {
	const room = Game.rooms[name];
	expect(room).toBeDefined();
	return room;
}

type BaseRoomInstance = InstanceType<RoomModule["BaseRoom"]>;

function repairEntries(room: BaseRoomInstance) {
	return room.memory.spawnQueue.filter(
		(entry) => entry.opts.memory?.targetTask === "repairing",
	);
}

/** Run the repairer allocator once for `name` and return the repair entries in its queue. */
function allocate(name = "W1N1") {
	const room = BaseRoom.fromRoom(liveRoom(name));
	new RepairerAllocator().allocateCreeps(room);
	return repairEntries(room);
}

/** A creep's target task as the allocator left it in Memory. */
function task(name: string): WorkerCreepMemory["targetTask"] {
	return (Memory.creeps[name] as Partial<WorkerCreepMemory>).targetTask;
}

/** A creep's Memory as the engine would commit it: keys set to undefined are gone. */
function committed(name: string): Record<string, unknown> {
	return JSON.parse(JSON.stringify(Memory.creeps[name])) as Record<
		string,
		unknown
	>;
}

function repairLogs(): string[] {
	return currentGlobals()
		.logs.map((log) => log.message)
		.filter((message) => message.includes("repair"));
}

function bodyCost(body: readonly string[]): number {
	return body.reduce(
		(total, part) => total + BODYPART_COST[part as BodyPartConstant],
		0,
	);
}

/** The backlog energy the allocator sees for W1N1 with no targeted structures. */
function backlog(): number {
	return repair.repairWorkRemaining(liveRoom(), []);
}

function expectRepairerBody(body: readonly string[]): void {
	const segment: readonly string[] = repair.REPAIRER_SEGMENT;
	expect(body.length).toBeGreaterThanOrEqual(segment.length);
	expect(body.length % segment.length).toBe(0);
	expect(body.length).toBeLessThanOrEqual(MAX_CREEP_SIZE);
	expect(body).toEqual(wcm(body.length / segment.length));
	expect(bodyCost(body)).toBeLessThanOrEqual(
		liveRoom().energyCapacityAvailable,
	);
}

describe("repair rate", () => {
	it("is capacity / (repair time + average collection time), from the constants", () => {
		install();
		const allocator = new RepairerAllocator();
		const room = liveRoom();
		const workParts = 3;
		const capacity = 3 * CARRY_CAPACITY;
		const repairTime = capacity / (workParts * REPAIR_POWER * REPAIR_COST);
		expect(
			allocator.getRepairRateForParts(room, workParts, capacity),
		).toBeCloseTo(capacity / (repairTime + mean(COLLECTION_TIMES)), 10);
		expect(repair.REPAIR_ENERGY_PER_WORK).toBe(REPAIR_POWER * REPAIR_COST);
	});

	it("is 0 with no WORK parts or no capacity", () => {
		install();
		const allocator = new RepairerAllocator();
		expect(allocator.getRepairRateForParts(liveRoom(), 0, CARRY_CAPACITY)).toBe(
			0,
		);
		expect(allocator.getRepairRateForParts(liveRoom(), 2, 0)).toBe(0);
	});

	it("reads a creep's WORK parts and energy capacity", () => {
		install({ creeps: [repairer("r1", { body: wcm(2) })] });
		const allocator = new RepairerAllocator();
		expect(allocator.getRepairRate(liveRoom(), Game.creeps.r1)).toBe(
			allocator.getRepairRateForParts(liveRoom(), 2, 2 * CARRY_CAPACITY),
		);
	});

	it("counts only active (undamaged) WORK parts, as the engine's repair does", () => {
		install({ creeps: [breakWorkParts(repairer("r1", { body: wcm(3) }), 2)] });
		const allocator = new RepairerAllocator();
		expect(Game.creeps.r1.getActiveBodyparts(WORK)).toBe(1);
		expect(allocator.getRepairRate(liveRoom(), Game.creeps.r1)).toBe(
			allocator.getRepairRateForParts(liveRoom(), 1, 3 * CARRY_CAPACITY),
		);
	});
});

describe("AC6: spawn rules", () => {
	it("damagedWorld: queues exactly one repairer with a valid [WORK, CARRY, MOVE]×n body", () => {
		installScreepsGlobals(damagedWorld(100));
		const body = new RepairerAllocator().generateRepairerBody(liveRoom(), 1);
		expect(backlog()).toBeGreaterThanOrEqual(bodyCost(body));

		const entries = allocate();

		expect(entries).toHaveLength(1);
		const [entry] = entries;
		expect(entry.role).toBe("worker");
		expect(entry.name).toBe(`worker-${Game.time}`);
		expect(entry.opts).toEqual({ memory: { targetTask: "repairing" } });
		expectRepairerBody(entry.body);
		// r1 is the room's one repairer and is kept
		expect(task("r1")).toBe("repairing");
		const logs = repairLogs();
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain(
			`Requesting new repairer worker-${Game.time} for room W1N1`,
		);
	});

	it("queues at the back of the spawn queue", () => {
		const other = { role: "worker", body: [WORK], name: "other", opts: {} };
		install({ objects: [bigBacklog()], spawnQueue: [other] });
		const room = BaseRoom.fromRoom(liveRoom());
		new RepairerAllocator().allocateCreeps(room);
		expect(room.memory.spawnQueue).toHaveLength(2);
		expect(room.memory.spawnQueue[0]).toEqual(other);
		expect(room.memory.spawnQueue[1].opts.memory?.targetTask).toBe("repairing");
	});

	it("doesn't queue a second repairer while one is queued", () => {
		const queued = {
			role: "worker",
			body: [WORK, CARRY, MOVE],
			name: "worker-99",
			opts: { memory: { targetTask: "repairing" } },
		};
		install({ objects: [bigBacklog()], spawnQueue: [queued] });

		const entries = allocate();

		expect(entries).toEqual([queued]);
		expect(repairLogs()).toEqual([]);
	});

	it("queues nothing for a backlog below the body cost when nothing is critical", () => {
		// One road at 74% of ROAD_HITS: band 1 with a backlog of 26% × ROAD_HITS × REPAIR_COST
		install({
			objects: [
				damaged(STRUCTURE_ROAD, 30, Math.floor(ROAD_HITS * 0.74), ROAD_HITS),
			],
		});
		const candidates = repair.getRepairCandidates(liveRoom());
		expect(candidates.map((c) => c.band)).toEqual([1]);
		const body = new RepairerAllocator().generateRepairerBody(liveRoom(), 1);
		expect(body.length).toBeGreaterThan(0);
		expect(backlog()).toBeGreaterThan(0);
		expect(backlog()).toBeLessThan(bodyCost(body));

		expect(allocate()).toEqual([]);
		expect(repairLogs()).toEqual([]);
	});

	it("queues one repairer for a backlog exactly equal to the body cost when nothing is critical", () => {
		// Eight band-1 roads whose deficits sum to one segment's cost in energy; 8 keeps the
		// per-road deficit (and the float sum) exact with the current constants
		const roads = 8;
		const deficit = bodyCost(repair.REPAIRER_SEGMENT) / roads / REPAIR_COST;
		install({
			objects: Array.from({ length: roads }, (_u, i) =>
				damaged(STRUCTURE_ROAD, 30 + i, ROAD_HITS - deficit, ROAD_HITS),
			),
		});
		const candidates = repair.getRepairCandidates(liveRoom());
		expect(candidates.map((c) => c.band)).toEqual(Array(roads).fill(1));
		// The body the allocator will size for this backlog (no repairers yet)
		const body = new RepairerAllocator().generateRepairerBody(
			liveRoom(),
			backlog() / repair.TARGET_REPAIR_TIME,
		);
		expect(body.length).toBeGreaterThan(0);
		expect(backlog()).toBe(bodyCost(body));

		const entries = allocate();

		expect(entries).toHaveLength(1);
		expect(entries[0].body).toEqual(body);
	});

	it("queues one repairer for a critical rampart even with a tiny backlog", () => {
		install({
			objects: [
				damaged(STRUCTURE_RAMPART, 26, RAMPART_HITS, RAMPART_HITS_MAX[2]),
			],
		});
		const candidates = repair.getRepairCandidates(liveRoom());
		expect(candidates.map((c) => c.band)).toEqual([0]);
		const body = new RepairerAllocator().generateRepairerBody(liveRoom(), 1);
		expect(backlog()).toBeLessThan(bodyCost(body));

		const entries = allocate();

		expect(entries).toHaveLength(1);
		expectRepairerBody(entries[0].body);
	});

	it("keeps at most MAX_REPAIRERS_PER_ROOM and releases the smallest by repair rate", () => {
		install({
			objects: [bigBacklog()],
			creeps: [
				repairer("big", { body: wcm(3) }),
				repairer("small", { body: wcm(1) }),
				repairer("mid", { body: wcm(2) }),
			],
		});
		const allocator = new RepairerAllocator();
		const rates = ["big", "small", "mid"].map((name) =>
			allocator.getRepairRate(liveRoom(), Game.creeps[name]),
		);
		expect(rates[1]).toBeLessThan(Math.min(rates[0], rates[2]));

		const entries = allocate();

		expect(repair.MAX_REPAIRERS_PER_ROOM).toBe(2);
		expect(task("big")).toBe("repairing");
		expect(task("mid")).toBe("repairing");
		expect("targetTask" in committed("small")).toBe(false);
		expect(entries).toEqual([]);
		expect(repairLogs()).toEqual([
			`Releasing creep small from repair in room W1N1: over the cap of ${repair.MAX_REPAIRERS_PER_ROOM} repairers`,
		]);
	});

	it("counts a queued repairer toward the cap", () => {
		const queued = {
			role: "worker",
			body: [WORK, CARRY, MOVE],
			name: "worker-99",
			opts: { memory: { targetTask: "repairing" } },
		};
		install({
			objects: [bigBacklog()],
			creeps: [
				repairer("big", { body: wcm(2) }),
				repairer("small", { body: wcm(1) }),
			],
			spawnQueue: [queued],
		});

		expect(allocate()).toEqual([queued]);

		expect(task("big")).toBe("repairing");
		expect(task("small")).toBeUndefined();
	});

	it("doesn't count or release a repairer in another room", () => {
		install({
			objects: [bigBacklog()],
			extraRooms: [{ name: "W2N1", controllerLevel: 2 }],
			creeps: [
				repairer("a", { body: wcm(2) }),
				repairer("b", { body: wcm(2) }),
				repairer("away", { room: "W2N1", body: wcm(1) }),
			],
		});

		allocate();

		expect(task("a")).toBe("repairing");
		expect(task("b")).toBe("repairing");
		expect(task("away")).toBe("repairing");
		expect(repairLogs()).toEqual([]);
	});
});

describe("AC7: parked workers are reused before spawning", () => {
	it("pulls a parked in-room worker and clears its stale repair state", () => {
		install({
			objects: [bigBacklog()],
			creeps: [
				worker("p1", {
					targetRepairStructure: "W1N1-road-1-1",
					collectingSince: 5,
				}),
			],
		});

		allocate();

		const memory = committed("p1");
		expect(memory.targetTask).toBe("repairing");
		expect("targetRepairStructure" in memory).toBe(false);
		expect("collectingSince" in memory).toBe(false);
		expect(Object.keys(memory).sort()).toEqual(["role", "targetTask"]);
		expect(repairLogs()[0]).toBe(
			"Assigning parked creep p1 to repair in room W1N1",
		);
	});

	it("queues nothing when the pulled worker's rate covers the need", () => {
		install({
			objects: [bigBacklog()],
			creeps: [worker("p1", {}, { body: wcm(5) })],
		});
		const allocator = new RepairerAllocator();
		expect(allocator.getRepairRate(liveRoom(), Game.creeps.p1)).toBeGreaterThan(
			backlog() / repair.TARGET_REPAIR_TIME,
		);

		expect(allocate()).toEqual([]);

		expect(task("p1")).toBe("repairing");
		expect(repairLogs()).toEqual([
			"Assigning parked creep p1 to repair in room W1N1",
		]);
	});

	it("pulls the largest parked worker first and leaves the rest parked once covered", () => {
		install({
			objects: [bigBacklog()],
			creeps: [
				worker("small", {}, { body: wcm(1) }),
				worker("large", {}, { body: wcm(5) }),
			],
		});

		expect(allocate()).toEqual([]);

		expect(task("large")).toBe("repairing");
		expect(task("small")).toBeUndefined();
	});

	it("still queues a repairer when the pulled worker falls short", () => {
		install({
			objects: [bigBacklog()],
			creeps: [worker("p1", {}, { body: wcm(1) })],
		});
		const allocator = new RepairerAllocator();
		expect(allocator.getRepairRate(liveRoom(), Game.creeps.p1)).toBeLessThan(
			backlog() / repair.TARGET_REPAIR_TIME,
		);

		const entries = allocate();

		expect(task("p1")).toBe("repairing");
		expect(entries).toHaveLength(1);
	});

	it("doesn't pull a parked worker standing in another room", () => {
		install({
			objects: [bigBacklog()],
			extraRooms: [{ name: "W2N1", controllerLevel: 2 }],
			creeps: [worker("away", {}, { room: "W2N1", body: wcm(5) })],
		});

		const entries = allocate();

		expect(task("away")).toBeUndefined();
		expect(entries).toHaveLength(1);
	});

	it("skips a parked worker with no WORK parts (rate 0)", () => {
		install({
			objects: [bigBacklog()],
			creeps: [worker("carrier", {}, { body: [CARRY, MOVE] })],
		});

		const entries = allocate();

		expect(task("carrier")).toBeUndefined();
		expect(entries).toHaveLength(1);
	});

	it("doesn't pull a parked worker whose WORK parts are all damaged (it could only park again)", () => {
		install({
			objects: [bigBacklog()],
			creeps: [breakWorkParts(worker("broken", {}, { body: wcm(5) }))],
		});
		expect(Game.creeps.broken.getActiveBodyparts(WORK)).toBe(0);

		const entries = allocate();

		expect(task("broken")).toBeUndefined();
		expect(repairLogs().filter((log) => log.includes("broken"))).toEqual([]);
		expect(entries).toHaveLength(1);
	});

	it("doesn't take a worker that has another task", () => {
		install({
			objects: [bigBacklog()],
			creeps: [worker("b1", { targetTask: "building" }, { body: wcm(5) })],
		});

		allocate();

		expect(task("b1")).toBe("building");
	});
});

describe("AC8: release once nothing is left to repair", () => {
	it("parks every in-room repairer with one log line each, and nothing else", () => {
		install({
			extraRooms: [{ name: "W2N1", controllerLevel: 2 }],
			objects: [bigBacklog("W2N1")],
			creeps: [
				repairer("r1"),
				repairer("r2", { target: "W1N1-road-30-30" }),
				repairer("away", { room: "W2N1" }),
				worker("p1"),
			],
		});
		expect(backlog()).toBe(0);

		expect(allocate()).toEqual([]);

		expect("targetTask" in committed("r1")).toBe(false);
		expect("targetTask" in committed("r2")).toBe(false);
		expect(task("away")).toBe("repairing");
		expect(task("p1")).toBeUndefined();
		expect(repairLogs()).toEqual([
			"Releasing creep r1 from repair in room W1N1: nothing left to repair",
			"Releasing creep r2 from repair in room W1N1: nothing left to repair",
		]);
	});

	it("keeps a repairer whose target is above the start threshold but below its goal", () => {
		const road = damaged(
			STRUCTURE_ROAD,
			30,
			Math.ceil(ROAD_HITS * 0.8),
			ROAD_HITS,
		);
		install({ objects: [road], creeps: [repairer("r1", { target: road.id })] });
		expect(repair.getRepairCandidates(liveRoom())).toEqual([]);

		allocate();

		expect(task("r1")).toBe("repairing");
		expect(repairLogs()).toEqual([]);
	});

	it("releases a repairer whose target has reached its goal", () => {
		const road = damaged(STRUCTURE_ROAD, 30, ROAD_HITS, ROAD_HITS);
		install({ objects: [road], creeps: [repairer("r1", { target: road.id })] });

		allocate();

		expect(task("r1")).toBeUndefined();
	});
});

describe("pull and spawn are sized from work a new creep can take", () => {
	/** A container between REPAIR_START_RATIO and its goal: held work only, never a candidate. */
	function heldContainer(): ObjectRecord {
		return damaged(
			STRUCTURE_CONTAINER,
			26,
			Math.ceil(CONTAINER_HITS * 0.8),
			CONTAINER_HITS,
		);
	}

	/** Collection time slow enough that one small repairer can't clear the held work in time. */
	const SLOW_COLLECTION = [1000];

	function expectHeldWorkOutpacesRepairer(heldId: string, name: string): void {
		const allocator = new RepairerAllocator();
		const held = repair.repairWorkRemaining(liveRoom(), [
			heldId as Id<Structure>,
		]);
		expect(repair.getRepairCandidates(liveRoom())).toEqual([]);
		expect(held).toBeGreaterThan(
			allocator.getRepairRate(liveRoom(), Game.creeps[name]) *
				repair.TARGET_REPAIR_TIME,
		);
	}

	it("pulls nothing when the only work left is a target another repairer holds", () => {
		const container = heldContainer();
		install({
			objects: [container],
			collectionTimes: SLOW_COLLECTION,
			creeps: [
				repairer("r1", { body: wcm(1), target: container.id }),
				worker("p1", {}, { body: wcm(5) }),
			],
		});
		expectHeldWorkOutpacesRepairer(container.id, "r1");

		expect(allocate()).toEqual([]);

		// p1 would find no candidate and park at once, then be pulled again next tick
		expect(task("p1")).toBeUndefined();
		// The hysteresis still holds: r1 keeps its job
		expect(task("r1")).toBe("repairing");
		expect(repairLogs()).toEqual([]);
	});

	it("queues nothing when the only work left is a target another repairer holds", () => {
		const container = heldContainer();
		install({
			objects: [container],
			collectionTimes: SLOW_COLLECTION,
			creeps: [repairer("r1", { body: wcm(1), target: container.id })],
		});
		expectHeldWorkOutpacesRepairer(container.id, "r1");

		// A repairer spawned now would have no candidate and park at birth
		expect(allocate()).toEqual([]);
		expect(task("r1")).toBe("repairing");
		expect(repairLogs()).toEqual([]);
	});

	it("doesn't count a repairer busy on a held target against the candidates' need", () => {
		const container = heldContainer();
		install({
			objects: [container, bigBacklog()],
			creeps: [
				repairer("r1", { body: wcm(5), target: container.id }),
				worker("p1", {}, { body: wcm(1) }),
			],
		});
		const allocator = new RepairerAllocator();
		// r1's rate alone would cover the candidate backlog, but r1 finishes its held container first
		expect(allocator.getRepairRate(liveRoom(), Game.creeps.r1)).toBeGreaterThan(
			backlog() / repair.TARGET_REPAIR_TIME,
		);

		allocate();

		expect(task("p1")).toBe("repairing");
		expect(task("r1")).toBe("repairing");
	});

	it("counts a repairer holding a candidate against the candidates' need", () => {
		const backlogContainer = bigBacklog();
		install({
			objects: [backlogContainer],
			creeps: [
				repairer("r1", { body: wcm(5), target: backlogContainer.id }),
				worker("p1", {}, { body: wcm(1) }),
			],
		});
		const allocator = new RepairerAllocator();
		expect(allocator.getRepairRate(liveRoom(), Game.creeps.r1)).toBeGreaterThan(
			backlog() / repair.TARGET_REPAIR_TIME,
		);

		expect(allocate()).toEqual([]);

		expect(task("p1")).toBeUndefined();
		expect(repairLogs()).toEqual([]);
	});

	it("still parks repairers over the cap when only held work is left", () => {
		const container = heldContainer();
		install({
			objects: [container],
			creeps: [
				repairer("big", { body: wcm(3), target: container.id }),
				repairer("mid", { body: wcm(2), target: container.id }),
				repairer("small", { body: wcm(1), target: container.id }),
			],
		});

		expect(allocate()).toEqual([]);

		expect(task("big")).toBe("repairing");
		expect(task("mid")).toBe("repairing");
		expect(task("small")).toBeUndefined();
	});
});

describe("AC9: rooms that aren't mine get no repairers", () => {
	const unowned: [string, RoomSpec][] = [
		["no controller", { controllerLevel: null }],
		["an unowned controller", { controllerLevel: 0 }],
		["someone else's controller", { controllerLevel: 2, my: false }],
	];

	it.each(unowned)("%s: no entry and no assignment", (_label, room) => {
		install({
			room,
			objects: [
				bigBacklog(),
				damaged(STRUCTURE_RAMPART, 26, RAMPART_HITS, RAMPART_HITS_MAX[2]),
			],
			creeps: [worker("p1", {}, { body: wcm(2) })],
		});

		expect(allocate()).toEqual([]);

		expect(task("p1")).toBeUndefined();
		expect(repairLogs()).toEqual([]);
	});
});

describe("body sizing properties", () => {
	const segmentCost = () => bodyCost(repair.REPAIRER_SEGMENT);

	it("fits the room's energy and MAX_CREEP_SIZE, repeats the segment, and grows with the rate", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 12_900 }),
				fc.array(fc.integer({ min: 1, max: 500 }), { maxLength: 5 }),
				fc.double({ min: 0, max: 50, noNaN: true }),
				fc.double({ min: 0, max: 50, noNaN: true }),
				(capacity, collectionTimes, rateA, rateB) => {
					installScreepsGlobals(
						makeWorld({
							rooms: [
								makeRoom({
									name: "W1N1",
									energyAvailable: capacity,
									energyCapacityAvailable: capacity,
								}),
							],
							memory: {
								allocator: {
									_sourceDepositTimes: {},
									_collectionTimes: { W1N1: collectionTimes },
								},
							},
						}),
						{ tickOnly: true },
					);
					const allocator = new RepairerAllocator();
					const room = liveRoom();
					const [low, high] = rateA <= rateB ? [rateA, rateB] : [rateB, rateA];
					const lowBody = allocator.generateRepairerBody(room, low);
					const highBody = allocator.generateRepairerBody(room, high);
					const segment: readonly string[] = repair.REPAIRER_SEGMENT;

					for (const body of [lowBody, highBody]) {
						expect(bodyCost(body)).toBeLessThanOrEqual(capacity);
						expect(body.length).toBeLessThanOrEqual(MAX_CREEP_SIZE);
						expect(body.length % segment.length).toBe(0);
						expect(body).toEqual(wcm(body.length / segment.length));
					}
					expect(lowBody.length).toBeLessThanOrEqual(highBody.length);

					// Either the body covers the rate, or a limit stopped it growing
					const segments = highBody.length / segment.length;
					const segmentRate = allocator.getRepairRateForParts(
						room,
						1,
						CARRY_CAPACITY,
					);
					const capped =
						segments === Math.floor(MAX_CREEP_SIZE / segment.length) ||
						segments === Math.floor(capacity / segmentCost());
					expect(capped || segments * segmentRate >= high - 1e-9).toBe(true);
				},
			),
		);
	});
});

describe("cost proxies", () => {
	it("two calls in one tick take one FIND_STRUCTURES pass and no lookups for candidate targets", () => {
		installScreepsGlobals(damagedWorld(100));
		// r1 targets the container, which is a candidate: no getObjectById needed
		(Memory.creeps.r1 as Partial<WorkerCreepMemory>).targetRepairStructure =
			"W1N1-container-24-27" as Id<Structure>;
		const calls = currentGlobals().calls;
		const findsBefore = calls.findByType[FIND_STRUCTURES] ?? 0;
		const lookupsBefore = calls.getObjectById;
		const constructedBefore = calls.roomConstructed;

		const room = BaseRoom.fromRoom(liveRoom());
		new RepairerAllocator().allocateCreeps(room);
		new RepairerAllocator().allocateCreeps(room);

		expect((calls.findByType[FIND_STRUCTURES] ?? 0) - findsBefore).toBe(1);
		expect(calls.getObjectById - lookupsBefore).toBe(0);
		// Only the BaseRoom wrapper built above
		expect(calls.roomConstructed - constructedBefore).toBe(1);
		expect(repairEntries(room)).toHaveLength(1);
	});

	it("looks up a held target that isn't a candidate once per call", () => {
		const road = damaged(
			STRUCTURE_ROAD,
			30,
			Math.ceil(ROAD_HITS * 0.8),
			ROAD_HITS,
		);
		install({ objects: [road], creeps: [repairer("r1", { target: road.id })] });
		const calls = currentGlobals().calls;
		const lookupsBefore = calls.getObjectById;

		allocate();

		expect(calls.getObjectById - lookupsBefore).toBe(1);
	});
});
