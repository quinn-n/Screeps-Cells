/**
 * ConstructorAllocator (src/allocator.constructor.ts): the build-rate formula, the cap on builders
 * (smallest released), reuse of parked workers, release once nothing is left to build, spawn
 * queueing, and a fast-check property of the body sizing.
 *
 * These tests pin the allocator's CURRENT behaviour, quirks included; a comment marks each one
 * that isn't an endorsement (it sizes from the total energy left on every own construction site,
 * counts WORK parts from creep.body so damaged parts still count, and has no creep.id guard).
 *
 * Every test re-imports the bot modules after vi.resetModules() (cold heap state, like a global
 * reset). Expected numbers come from the game constants the harness installs from
 * @screeps/common, never copied decimals.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerCreepMemory } from "../../src/creep.types";
import { mean } from "../../src/misc";
import {
	type BuiltCreep,
	makeConstructionSite,
	makeCreep,
	makeRoom,
	makeWorld,
	type RoomSpec,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
} from "../setup/install-globals";
import type { ObjectRecord, WorldFixture } from "../setup/screeps-globals";

type ConstructorModule = typeof import("../../src/allocator.constructor");
type RoomModule = typeof import("../../src/room");

let ConstructorAllocator: ConstructorModule["default"];
let BaseRoom: RoomModule["BaseRoom"];

beforeEach(async () => {
	vi.resetModules();
	ConstructorAllocator = (await import("../../src/allocator.constructor"))
		.default;
	BaseRoom = (await import("../../src/room")).BaseRoom;
});

afterEach(() => {
	vi.restoreAllMocks();
});

const COLLECTION_TIMES = [60];
/** The cap on builders per room (MAX_CONSTRUCTORS_PER_ROOM is module-private). */
const MAX_CONSTRUCTORS = 3;
/** The segment [WORK, CARRY, MOVE] (CONSTRUCTOR_SPEC.segment is module-private). */
const SEGMENT_PARTS = 3;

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

function builder(
	name: string,
	options: { room?: string; body?: string[] } = {},
	memory: Record<string, unknown> = {},
): BuiltCreep {
	return worker(name, { targetTask: "building", ...memory }, options);
}

/** `n` [WORK, CARRY, MOVE] segments as body part strings. */
function wcm(n: number): string[] {
	return Array.from({ length: n }, () => [WORK, CARRY, MOVE]).flat();
}

/** An own site with `remaining` energy left, at a distinct x per call index. */
function site(
	remaining: number,
	x = 28,
	room = "W1N1",
	done = 0,
): ObjectRecord {
	return makeConstructionSite({
		x,
		y: 28,
		room,
		progress: done,
		progressTotal: remaining + done,
	});
}

/** A site far too big for any number of capped builders to cover: always wants more. */
function bigSite(room = "W1N1"): ObjectRecord {
	return site(1_000_000, 28, room);
}

interface ScenarioSpec {
	room?: RoomSpec;
	extraRooms?: RoomSpec[];
	creeps?: BuiltCreep[];
	objects?: ObjectRecord[];
	spawnQueue?: unknown[];
}

function scenario(spec: ScenarioSpec = {}): WorldFixture {
	const memory: Record<string, unknown> = {
		allocator: {
			_sourceDepositTimes: {},
			_collectionTimes: { W1N1: COLLECTION_TIMES },
		},
	};
	if (spec.spawnQueue !== undefined) {
		memory.rooms = {
			W1N1: { spawnQueue: spec.spawnQueue, energySpentHistory: {} },
		};
	}
	return makeWorld({
		time: 100,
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

function buildEntries(room: BaseRoomInstance) {
	return room.memory.spawnQueue.filter(
		(entry) => entry.opts.memory?.targetTask === "building",
	);
}

/** Run the constructor allocator once for `name` and return the building entries in its queue. */
function allocate(name = "W1N1") {
	const room = BaseRoom.fromRoom(liveRoom(name));
	new ConstructorAllocator().allocateCreeps(room);
	return buildEntries(room);
}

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

function constructionLogs(): string[] {
	return currentGlobals()
		.logs.map((log) => log.message)
		.filter((message) => message.includes("onstruct"));
}

function bodyCost(body: readonly string[]): number {
	return body.reduce(
		(total, part) => total + BODYPART_COST[part as BodyPartConstant],
		0,
	);
}

function expectConstructorBody(body: readonly string[]): void {
	expect(body.length).toBeGreaterThanOrEqual(SEGMENT_PARTS);
	expect(body.length % SEGMENT_PARTS).toBe(0);
	expect(body.length).toBeLessThanOrEqual(MAX_CREEP_SIZE);
	expect(body).toEqual(wcm(body.length / SEGMENT_PARTS));
	expect(bodyCost(body)).toBeLessThanOrEqual(
		liveRoom().energyCapacityAvailable,
	);
}

const QUEUED = {
	role: "worker",
	body: [WORK, CARRY, MOVE],
	name: "worker-99",
	opts: { memory: { targetTask: "building" } },
};

describe("build rate", () => {
	it("is capacity / (build time + average collection time), from the constants", () => {
		install();
		const allocator = new ConstructorAllocator();
		const workParts = 3;
		const capacity = 3 * CARRY_CAPACITY;
		const buildTime = capacity / (workParts * BUILD_POWER);
		expect(
			allocator.getBuildRateForParts(liveRoom(), workParts, capacity),
		).toBeCloseTo(capacity / (buildTime + mean(COLLECTION_TIMES)), 10);
	});

	it("is 0 with no WORK parts or no capacity", () => {
		install();
		const allocator = new ConstructorAllocator();
		expect(allocator.getBuildRateForParts(liveRoom(), 0, CARRY_CAPACITY)).toBe(
			0,
		);
		expect(allocator.getBuildRateForParts(liveRoom(), 2, 0)).toBe(0);
	});

	it("reads a creep's WORK parts and energy capacity", () => {
		install({ creeps: [builder("b1", { body: wcm(2) })] });
		const allocator = new ConstructorAllocator();
		expect(allocator.getBuildRate(liveRoom(), Game.creeps.b1 as never)).toBe(
			allocator.getBuildRateForParts(liveRoom(), 2, 2 * CARRY_CAPACITY),
		);
	});

	it("counts damaged WORK parts too (current behaviour, not an endorsement: it reads creep.body)", () => {
		const creep = builder("b1", { body: wcm(3) });
		for (const part of creep.object.body as { type: string; hits: number }[]) {
			if (part.type === WORK) part.hits = 0;
		}
		install({ creeps: [creep] });
		expect(Game.creeps.b1.getActiveBodyparts(WORK)).toBe(0);
		const allocator = new ConstructorAllocator();
		expect(allocator.getBuildRate(liveRoom(), Game.creeps.b1 as never)).toBe(
			allocator.getBuildRateForParts(liveRoom(), 3, 3 * CARRY_CAPACITY),
		);
	});
});

describe("construction energy needed", () => {
	it("sums progressTotal - progress over the room's own construction sites only", () => {
		install({
			extraRooms: [{ name: "W2N1", controllerLevel: 2 }],
			objects: [
				site(1000, 28, "W1N1", 400),
				site(500, 29),
				site(777, 28, "W2N1"),
				makeConstructionSite({ x: 30, y: 28, user: "u-hostile" }),
			],
		});
		expect(
			new ConstructorAllocator().getConstructionEnergyNeeded(liveRoom()),
		).toBe(1500);
	});
});

describe("spawn rules", () => {
	it("queues exactly one builder with a valid [WORK, CARRY, MOVE]xn body and the building task", () => {
		install({ objects: [bigSite()] });

		const entries = allocate();

		expect(entries).toHaveLength(1);
		const [entry] = entries;
		expect(entry.role).toBe("worker");
		expect(entry.name).toBe(`worker-${Game.time}`);
		expect(entry.opts).toEqual({ memory: { targetTask: "building" } });
		expectConstructorBody(entry.body);
		const logs = constructionLogs();
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain(
			`Requesting new constructor worker-${Game.time} for room W1N1`,
		);
		expect(logs[0]).toContain("(1000000 energy left to build)");
	});

	it("doesn't queue a second builder while one is queued", () => {
		install({ objects: [bigSite()], spawnQueue: [QUEUED] });

		expect(allocate()).toEqual([QUEUED]);
		expect(constructionLogs()).toEqual([]);
	});

	it("queues nothing when the live builders already cover the need", () => {
		install({
			objects: [site(1000)],
			creeps: [builder("b1", { body: wcm(5) })],
		});
		const allocator = new ConstructorAllocator();
		expect(
			allocator.getBuildRate(liveRoom(), Game.creeps.b1 as never),
		).toBeGreaterThan(1000 / CREEP_LIFE_TIME);

		expect(allocate()).toEqual([]);
		expect(task("b1")).toBe("building");
	});

	it("queues nothing at the cap even if the need is uncovered", () => {
		install({
			objects: [bigSite()],
			creeps: [
				builder("a", { body: wcm(1) }),
				builder("b", { body: wcm(1) }),
				builder("c", { body: wcm(1) }),
			],
		});

		expect(allocate()).toEqual([]);
		expect(constructionLogs()).toEqual([]);
	});

	it("queues a builder when the live ones fall short and there's room under the cap", () => {
		install({
			objects: [bigSite()],
			creeps: [builder("a", { body: wcm(1) })],
		});

		expect(allocate()).toHaveLength(1);
		expect(task("a")).toBe("building");
	});

	it("queues nothing when the room can't afford one segment (empty body)", () => {
		install({
			objects: [bigSite()],
			room: { energyAvailable: 100, energyCapacityAvailable: 100 },
		});

		expect(allocate()).toEqual([]);
		expect(constructionLogs()).toEqual([]);
	});
});

describe("over the cap", () => {
	it("releases the smallest builder by build rate, with the exact log line", () => {
		install({
			objects: [bigSite()],
			creeps: [
				builder("big", { body: wcm(3) }),
				builder("small", { body: wcm(1) }),
				builder("mid", { body: wcm(2) }),
				builder("huge", { body: wcm(4) }),
			],
		});

		const entries = allocate();

		expect(task("huge")).toBe("building");
		expect(task("big")).toBe("building");
		expect(task("mid")).toBe("building");
		expect("targetTask" in committed("small")).toBe(false);
		expect(entries).toEqual([]);
		expect(constructionLogs()).toEqual([
			`Releasing creep small from construction in room W1N1: over the cap of ${MAX_CONSTRUCTORS} constructors`,
		]);
	});

	it("counts a queued builder toward the cap", () => {
		install({
			objects: [bigSite()],
			creeps: [
				builder("a", { body: wcm(3) }),
				builder("b", { body: wcm(2) }),
				builder("c", { body: wcm(1) }),
			],
			spawnQueue: [QUEUED],
		});

		expect(allocate()).toEqual([QUEUED]);

		expect(task("a")).toBe("building");
		expect(task("b")).toBe("building");
		expect(task("c")).toBeUndefined();
		expect(constructionLogs()).toEqual([
			`Releasing creep c from construction in room W1N1: over the cap of ${MAX_CONSTRUCTORS} constructors`,
		]);
	});

	it("doesn't count or release a builder in another room", () => {
		install({
			objects: [bigSite()],
			extraRooms: [{ name: "W2N1", controllerLevel: 2 }],
			creeps: [
				builder("a", { body: wcm(2) }),
				builder("b", { body: wcm(2) }),
				builder("c", { body: wcm(2) }),
				builder("away", { room: "W2N1", body: wcm(1) }),
			],
		});

		allocate();

		for (const name of ["a", "b", "c", "away"]) {
			expect(task(name)).toBe("building");
		}
		expect(constructionLogs()).toEqual([]);
	});
});

describe("parked workers are reused before spawning", () => {
	it("pulls a parked in-room worker and clears its stale construction state", () => {
		install({
			objects: [bigSite()],
			creeps: [
				worker("p1", {
					targetConstructionSite: "W1N1-constructionSite-1-1",
					collectingSince: 5,
				}),
			],
		});

		allocate();

		const memory = committed("p1");
		expect(memory.targetTask).toBe("building");
		expect("targetConstructionSite" in memory).toBe(false);
		expect("collectingSince" in memory).toBe(false);
		expect(Object.keys(memory).sort()).toEqual(["role", "targetTask"]);
		expect(constructionLogs()[0]).toBe(
			"Assigning parked creep p1 to construction in room W1N1",
		);
	});

	it("pulls the largest parked worker first and leaves the rest parked once covered", () => {
		install({
			objects: [site(1000)],
			creeps: [
				worker("small", {}, { body: wcm(1) }),
				worker("large", {}, { body: wcm(5) }),
			],
		});

		expect(allocate()).toEqual([]);

		expect(task("large")).toBe("building");
		expect(task("small")).toBeUndefined();
		expect(constructionLogs()).toEqual([
			"Assigning parked creep large to construction in room W1N1",
		]);
	});

	it("still queues a builder when the pulled worker falls short", () => {
		install({
			objects: [bigSite()],
			creeps: [worker("p1", {}, { body: wcm(1) })],
		});

		const entries = allocate();

		expect(task("p1")).toBe("building");
		expect(entries).toHaveLength(1);
	});

	it("doesn't pull a parked worker standing in another room", () => {
		install({
			objects: [bigSite()],
			extraRooms: [{ name: "W2N1", controllerLevel: 2 }],
			creeps: [worker("away", {}, { room: "W2N1", body: wcm(5) })],
		});

		const entries = allocate();

		expect(task("away")).toBeUndefined();
		expect(entries).toHaveLength(1);
	});

	it("skips a parked worker with no WORK parts (rate 0)", () => {
		install({
			objects: [bigSite()],
			creeps: [worker("carrier", {}, { body: [CARRY, MOVE] })],
		});

		const entries = allocate();

		expect(task("carrier")).toBeUndefined();
		expect(entries).toHaveLength(1);
	});

	it("doesn't take a worker that has another task", () => {
		install({
			objects: [bigSite()],
			creeps: [worker("r1", { targetTask: "repairing" }, { body: wcm(5) })],
		});

		allocate();

		expect(task("r1")).toBe("repairing");
	});

	it("stops pulling at the cap", () => {
		install({
			objects: [bigSite()],
			creeps: [1, 2, 3, 4, 5].map((n) => worker(`p${n}`, {}, { body: wcm(1) })),
		});

		expect(allocate()).toEqual([]);

		const pulled = [1, 2, 3, 4, 5].filter((n) => task(`p${n}`) === "building");
		expect(pulled).toHaveLength(MAX_CONSTRUCTORS);
	});

	it("pulls onto the task even when a damaged-WORK worker is the largest (current behaviour: parts counted from creep.body)", () => {
		const broken = worker("broken", {}, { body: wcm(5) });
		for (const part of broken.object.body as { type: string; hits: number }[]) {
			if (part.type === WORK) part.hits = 0;
		}
		install({ objects: [bigSite()], creeps: [broken] });

		allocate();

		expect(task("broken")).toBe("building");
	});
});

describe("release once nothing is left to build", () => {
	it("parks every in-room builder with one log line each, and nothing else", () => {
		install({
			extraRooms: [{ name: "W2N1", controllerLevel: 2 }],
			objects: [bigSite("W2N1")],
			creeps: [
				builder("b1"),
				builder("b2", {}, { targetConstructionSite: "x" }),
				builder("away", { room: "W2N1" }),
				worker("p1"),
			],
		});
		expect(
			new ConstructorAllocator().getConstructionEnergyNeeded(liveRoom()),
		).toBe(0);

		expect(allocate()).toEqual([]);

		expect("targetTask" in committed("b1")).toBe(false);
		expect("targetTask" in committed("b2")).toBe(false);
		expect(task("away")).toBe("building");
		expect(task("p1")).toBeUndefined();
		expect(constructionLogs()).toEqual([
			"Releasing creep b1 from construction in room W1N1: nothing left to build",
			"Releasing creep b2 from construction in room W1N1: nothing left to build",
		]);
	});

	it("also releases when every site is complete (progress equals total)", () => {
		install({
			objects: [site(0, 28, "W1N1", 5000)],
			creeps: [builder("b1")],
		});

		allocate();

		expect(task("b1")).toBeUndefined();
	});

	it("queues nothing when there is nothing to build", () => {
		install({ creeps: [worker("p1", {}, { body: wcm(5) })] });

		expect(allocate()).toEqual([]);
		expect(task("p1")).toBeUndefined();
	});
});

describe("body sizing properties", () => {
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
					const allocator = new ConstructorAllocator();
					const room = liveRoom();
					const [low, high] = rateA <= rateB ? [rateA, rateB] : [rateB, rateA];
					const lowBody = allocator.generateConstructorBody(room, low);
					const highBody = allocator.generateConstructorBody(room, high);

					for (const body of [lowBody, highBody]) {
						expect(bodyCost(body)).toBeLessThanOrEqual(capacity);
						expect(body.length).toBeLessThanOrEqual(MAX_CREEP_SIZE);
						expect(body.length % SEGMENT_PARTS).toBe(0);
						expect(body).toEqual(wcm(body.length / SEGMENT_PARTS));
					}
					expect(lowBody.length).toBeLessThanOrEqual(highBody.length);

					// Either the body covers the rate, or a limit stopped it growing
					const segments = highBody.length / SEGMENT_PARTS;
					const segmentRate = allocator.getBuildRateForParts(
						room,
						1,
						CARRY_CAPACITY,
					);
					const capped =
						segments === Math.floor(MAX_CREEP_SIZE / SEGMENT_PARTS) ||
						segments === Math.floor(capacity / bodyCost(wcm(1)));
					expect(capped || segments * segmentRate >= high - 1e-9).toBe(true);
				},
			),
		);
	});
});
