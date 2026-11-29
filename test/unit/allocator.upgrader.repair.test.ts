/**
 * UpgraderAllocator.getUpgraderCap counts refilling repairers (AC10, allocator level).
 *
 * A worker with target task "repairing" refills by harvesting when the room has no withdrawable
 * energy, so it takes a source slot part of the time, like a refilling constructor. Its share is
 * workerSlotOccupancy at E = REPAIR_POWER × REPAIR_COST (the energy one WORK part spends per tick
 * repairing). The pure-function side lives in room.slots.worker.test.ts; the existing upgrader
 * tests (allocator.upgrader.test.ts, allocator.upgrader.loop.test.ts) are unchanged.
 *
 * Every test re-imports the allocator and src/room after vi.resetModules(), so the heap caches in
 * src/room.slots and anything room.repair holds start cold. The helpers imported statically below
 * are pure and hold no state. Expected caps are recomputed from the allocator's own slot helpers,
 * the room.slots formula and the game constants, never copied decimals.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mean } from "../../src/misc";
import {
	constructorSlotOccupancy,
	countControllerSlots,
	upgraderCap,
	workerSlotOccupancy,
} from "../../src/room.slots";
import {
	type BuiltCreep,
	makeCreep,
	makeRoom,
	makeStructure,
	makeWorld,
} from "../setup/fixtures";
import { installScreepsGlobals } from "../setup/install-globals";
import type { WorldFixture } from "../setup/screeps-globals";

type UpgraderModule = typeof import("../../src/allocator.upgrader");
type RoomModule = typeof import("../../src/room");

let UpgraderAllocator: UpgraderModule["default"];
let BaseRoom: RoomModule["BaseRoom"];

beforeEach(async () => {
	vi.resetModules();
	UpgraderAllocator = (await import("../../src/allocator.upgrader")).default;
	BaseRoom = (await import("../../src/room")).BaseRoom;
});

afterEach(() => {
	vi.restoreAllMocks();
});

const SEED = 20261129;
const SOURCE_0 = "W1N1-source-0";

/** Energy one WORK part spends per tick repairing, from the constants. */
const repairEnergy = () => REPAIR_POWER * REPAIR_COST;

/** A repairer's body as part counts; MOVE is always added once. */
interface RepairerBody {
	work: number;
	carry: number;
}

const WCM: RepairerBody = { work: 1, carry: 1 };

function bodyParts(body: RepairerBody): string[] {
	return [
		...Array.from({ length: body.work }, () => WORK),
		...Array.from({ length: body.carry }, () => CARRY),
		MOVE,
	];
}

function repairer(
	index: number,
	body: RepairerBody,
	room = "W1N1",
): BuiltCreep {
	return makeCreep({
		name: `r${index}`,
		room,
		x: 30,
		y: 30,
		body: bodyParts(body),
		memory: { role: "worker", targetTask: "repairing" },
	});
}

function constructorCreep(index: number): BuiltCreep {
	return makeCreep({
		name: `c${index}`,
		x: 30,
		y: 20,
		memory: { role: "worker", targetTask: "building" },
	});
}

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

function upgrader(index: number): BuiltCreep {
	return makeCreep({
		name: `u${index}`,
		x: 24,
		y: 7,
		memory: { role: "worker", targetTask: "upgrading" },
	});
}

interface Scenario {
	repairers?: RepairerBody[];
	/** Repairers placed in W2N1 instead of W1N1. */
	foreignRepairers?: RepairerBody[];
	constructors?: number;
	harvesters?: number;
	upgraders?: number;
	collectionTimes?: number[];
	/** A storage holding energy in W1N1. */
	withdrawable?: boolean;
}

/** W1N1 (RCL 1, two open sources, 300/300 energy: full) plus a spawnless W2N1. */
function world(spec: Scenario): WorldFixture {
	const allocator: Record<string, unknown> = {
		// Every harvester records an instant trip, so each holds its tile all the time
		_sourceDepositTimes: { [SOURCE_0]: [{ time: 0, moveRatio: 1 }] },
	};
	if (spec.collectionTimes !== undefined) {
		allocator._collectionTimes = { W1N1: spec.collectionTimes };
	}
	return makeWorld({
		time: 100,
		rooms: [
			makeRoom({ name: "W1N1" }),
			makeRoom({ name: "W2N1", spawn: false }),
		],
		creeps: [
			...Array.from({ length: spec.harvesters ?? 1 }, (_u, i) => harvester(i)),
			...Array.from({ length: spec.upgraders ?? 0 }, (_u, i) => upgrader(i)),
			...Array.from({ length: spec.constructors ?? 0 }, (_u, i) =>
				constructorCreep(i),
			),
			...(spec.repairers ?? []).map((body, i) => repairer(i, body)),
			...(spec.foreignRepairers ?? []).map((body, i) =>
				repairer(100 + i, body, "W2N1"),
			),
		],
		objects: spec.withdrawable
			? [
					makeStructure({
						type: STRUCTURE_STORAGE,
						x: 30,
						y: 35,
						store: { energy: 1000 },
						storeCapacity: 1_000_000,
					}),
				]
			: [],
		memory: { allocator },
	});
}

/**
 * Install the scenario as the next tick on the same global (fresh Game and Memory, same
 * classes), so property runs stay cheap. beforeEach already did a full install.
 */
function install(spec: Scenario): void {
	installScreepsGlobals(world(spec), { tickOnly: true });
}

function liveRoom(): Room {
	const room = Game.rooms.W1N1;
	expect(room).toBeDefined();
	return room;
}

function cap(): number {
	return new UpgraderAllocator().getUpgraderCap(liveRoom());
}

/** Slots one repairer takes, from the constants and the scenario's own description. */
function repairerSlots(body: RepairerBody, spec: Scenario): number {
	return workerSlotOccupancy(
		body.work,
		body.carry * CARRY_CAPACITY,
		mean(spec.collectionTimes ?? []),
		spec.withdrawable ?? false,
		repairEnergy(),
	);
}

/** Σ over W1N1's sources of a per-source number. */
function sumOverSources(fn: (source: Source) => number): number {
	return liveRoom()
		.find(FIND_SOURCES)
		.reduce((total, source) => total + fn(source), 0);
}

/** The cap W1N1 should have for `workerSlots` slots taken by refilling workers. */
function expectedCap(workerSlots: number): number {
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
		workerSlots,
		countControllerSlots(live, controller, live.getTerrain()),
	);
}

/** Caps for the first 0..n repairers of `spec.repairers`, in order. */
function capsForPrefixes(spec: Scenario): number[] {
	const bodies = spec.repairers ?? [];
	const caps: number[] = [];
	for (let k = 0; k <= bodies.length; k++) {
		install({ ...spec, repairers: bodies.slice(0, k) });
		caps.push(cap());
	}
	return caps;
}

const repairerBody = fc.record({
	work: fc.integer({ min: 0, max: 10 }),
	carry: fc.integer({ min: 0, max: 10 }),
});

const collectionTimes = fc.option(
	fc.array(fc.integer({ min: 0, max: 600 }), { minLength: 1, maxLength: 5 }),
	{ nil: undefined },
);

describe("AC10: refilling repairers take source slots from the upgrader cap", () => {
	it("a [WORK, CARRY, MOVE] repairer with no history takes E / (E + HARVEST_POWER) of a slot", () => {
		install({ repairers: [WCM] });
		const occupancy = repairerSlots(WCM, {});
		expect(occupancy).toBe(repairEnergy() / (repairEnergy() + HARVEST_POWER));
		expect(cap()).toBe(expectedCap(occupancy));
	});

	it("no withdrawable energy: adding repairers never raises the cap and matches the formula (property)", () => {
		fc.assert(
			fc.property(
				fc.array(repairerBody, { minLength: 0, maxLength: 6 }),
				collectionTimes,
				(bodies, times) => {
					const spec: Scenario = { repairers: bodies, collectionTimes: times };
					const caps = capsForPrefixes(spec);
					for (let k = 1; k < caps.length; k++) {
						expect(caps[k]).toBeLessThanOrEqual(caps[k - 1]);
					}
					let slots = 0;
					for (let k = 0; k < caps.length; k++) {
						if (k > 0) {
							slots += repairerSlots(bodies[k - 1], spec);
						}
						install({ ...spec, repairers: bodies.slice(0, k) });
						expect(caps[k]).toBe(expectedCap(slots));
					}
				},
			),
			{ seed: SEED, numRuns: 40 },
		);
	});

	it("lowers the cap by one each time the summed occupancy crosses a whole slot", () => {
		// No harvesters, so the free source slots are a whole number N and the cap is
		// N − ⌈Σ occupancy⌉: it drops with the first repairer, holds while the sum stays within
		// that slot, and drops again once the sum passes 1
		const spec: Scenario = { harvesters: 0 };
		install(spec);
		const free =
			sumOverSources((source) =>
				new UpgraderAllocator().getHarvestingSlots(source),
			) -
			sumOverSources((source) =>
				new UpgraderAllocator().getUsedHarvestingSlots(source, "harvesting"),
			);
		expect(Number.isInteger(free)).toBe(true);

		const bodies = Array.from({ length: 6 }, () => WCM);
		const caps = capsForPrefixes({ ...spec, repairers: bodies });
		// The free slots sit between the floor of 1 and the controller slots, so they set the cap
		expect(caps[0]).toBe(free);
		const occupancy = repairerSlots(WCM, spec);
		// Six no-history repairers sum past one whole slot (E / (E + HARVEST_POWER) each)
		expect(bodies.length * occupancy).toBeGreaterThan(1);
		for (let k = 0; k <= bodies.length; k++) {
			expect(caps[k]).toBe(free - Math.ceil(k * occupancy - 1e-9));
		}
		expect(caps[bodies.length]).toBe(free - 2);
	});

	it("with withdrawable energy repairers change nothing (property)", () => {
		fc.assert(
			fc.property(
				fc.array(repairerBody, { minLength: 1, maxLength: 6 }),
				collectionTimes,
				(bodies, times) => {
					const caps = capsForPrefixes({
						repairers: bodies,
						collectionTimes: times,
						withdrawable: true,
					});
					expect(new Set(caps).size).toBe(1);
					expect(caps[0]).toBe(expectedCap(0));
				},
			),
			{ seed: SEED, numRuns: 25 },
		);
	});

	it("repairers in another room don't count", () => {
		install({ foreignRepairers: Array.from({ length: 6 }, () => WCM) });
		expect(cap()).toBe(expectedCap(0));
	});

	it("repairers add to refilling constructors", () => {
		const spec: Scenario = {
			constructors: 2,
			repairers: [WCM, WCM],
		};
		install(spec);
		const constructorSlots =
			2 * constructorSlotOccupancy(1, CARRY_CAPACITY, Number.NaN, false);
		const slots = constructorSlots + 2 * repairerSlots(WCM, spec);
		expect(cap()).toBe(expectedCap(slots));
		// Pinned to the case where the repairers alone move the cap below the constructors' cap
		install({ constructors: 2 });
		expect(cap()).toBe(expectedCap(constructorSlots));
		expect(expectedCap(slots)).toBeLessThan(expectedCap(constructorSlots));
	});

	it("allocateCreeps stops queueing upgraders at the cap the repairers lowered", () => {
		const repairers = Array.from({ length: 6 }, () => WCM);
		install({ repairers });
		const lowered = cap();
		install({});
		expect(lowered).toBeLessThan(cap());

		const queued = (upgraders: number) => {
			install({ repairers, upgraders });
			const room = BaseRoom.fromRoom(liveRoom());
			new UpgraderAllocator().allocateCreeps(room);
			return room.memory.spawnQueue.filter(
				(entry) => entry.opts.memory?.targetTask === "upgrading",
			);
		};
		expect(queued(lowered - 1)).toHaveLength(1);
		expect(queued(lowered)).toEqual([]);
	});
});
