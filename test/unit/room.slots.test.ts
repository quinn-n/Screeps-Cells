/**
 * src/room.slots.ts: the controller-slot count (AC5), the shared obstacle test, constructor slot
 * occupancy (AC4b), the upgrader cap formula (AC4 rows as pure inputs) and the heap caches.
 * Expected values are derived from the game constants the harness installs from @screeps/common,
 * never copied decimals. Cache tests re-import the module after vi.resetModules() so they never
 * depend on cache state left by another test.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { mean } from "../../src/misc";
import {
	constructorSlotOccupancy,
	countControllerSlots,
	isObstacleStructure,
	SLOT_EPSILON,
	UPGRADE_CONTROLLER_RANGE,
	upgraderCap,
} from "../../src/room.slots";
import {
	makeConstructionSite,
	makeCreep,
	makeMineral,
	makeRoom,
	makeStructure,
	makeWorld,
	terrainGrid,
} from "../setup/fixtures";
import { installScreepsGlobals } from "../setup/install-globals";
import type { ObjectRecord } from "../setup/screeps-globals";

const HOSTILE = "u-hostile";

type RoomSlotsModule = typeof import("../../src/room.slots");

/** A fresh copy of the module (empty heap caches), like a global reset. */
async function freshModule(): Promise<RoomSlotsModule> {
	vi.resetModules();
	return import("../../src/room.slots");
}

function liveRoom(name = "W1N1"): Room {
	const room = Game.rooms[name];
	expect(room).toBeDefined();
	return room;
}

function liveController(room: Room): StructureController {
	const controller = room.controller;
	expect(controller).toBeInstanceOf(StructureController);
	if (controller === undefined) {
		throw new Error("fixture room has no controller");
	}
	return controller;
}

describe("UPGRADE_CONTROLLER_RANGE / SLOT_EPSILON", () => {
	it("has the engine's upgradeController range and the shared slot tolerance", () => {
		expect(UPGRADE_CONTROLLER_RANGE).toBe(3);
		expect(SLOT_EPSILON).toBe(1e-6);
	});
});

describe("countControllerSlots (AC5)", () => {
	it("counts 28 slots on the mixed fixture, clamped to 1..48", () => {
		// Controller at (3,46): the range-3 box x 0..6, y 43..49 clamps to x 1..6, y 43..48,
		// 6×6 = 36 tiles; minus the controller tile = 35.
		// x=0 and y=49 are made plain so only the 1..48 clamp keeps them out.
		const plainEdges: Record<string, string> = {};
		for (let i = 40; i <= 49; i++) {
			plainEdges[`0,${i}`] = ".";
		}
		for (let i = 0; i <= 9; i++) {
			plainEdges[`${i},49`] = ".";
		}
		const terrain = terrainGrid({
			...plainEdges,
			"1,43": "#", // excluded: wall
			"2,43": "#", // excluded: wall
		});
		const g = installScreepsGlobals(
			makeWorld({
				rooms: [
					makeRoom({
						controller: { x: 3, y: 46 },
						sources: [{ x: 5, y: 47 }], // excluded: source tile
						spawn: { x: 5, y: 44 }, // excluded: obstacle structure
						terrain,
					}),
				],
				objects: [
					// excluded: hostile rampart that isn't public
					makeStructure({
						type: STRUCTURE_RAMPART,
						x: 6,
						y: 44,
						user: HOSTILE,
						isPublic: false,
					}),
					// excluded: constructed wall
					makeStructure({ type: STRUCTURE_WALL, x: 1, y: 45 }),
					// excluded: mineral tile
					makeMineral({ x: 6, y: 47 }),
					// counted: own rampart
					makeStructure({ type: STRUCTURE_RAMPART, x: 4, y: 44 }),
					// counted: hostile public rampart
					makeStructure({
						type: STRUCTURE_RAMPART,
						x: 6,
						y: 45,
						user: HOSTILE,
						isPublic: true,
					}),
					// counted: road
					makeStructure({ type: STRUCTURE_ROAD, x: 1, y: 44 }),
					// counted: container
					makeStructure({ type: STRUCTURE_CONTAINER, x: 2, y: 44 }),
					// counted: own construction site of a non-obstacle type (road)
					makeConstructionSite({ x: 2, y: 47 }),
				],
				// counted: a creep stands on (4,47)
				creeps: [makeCreep({ name: "c1", x: 4, y: 47 })],
			}),
		);
		const room = liveRoom();
		const lookBefore = g.calls.lookForAtArea;
		const terrainBefore = g.calls.getTerrain;
		const roomTerrain = new Room.Terrain(room.name);

		// 35 − 7 excluded tiles = 28.
		expect(countControllerSlots(room, liveController(room), roomTerrain)).toBe(
			28,
		);
		expect(g.calls.lookForAtArea - lookBefore).toBe(1);
		// Uses the terrain it was given; never fetches its own.
		expect(g.calls.getTerrain - terrainBefore).toBe(0);
	});

	it("counts 48 on open terrain (default controller at (25,5))", () => {
		installScreepsGlobals(makeWorld());
		const room = liveRoom();
		const side = 2 * UPGRADE_CONTROLLER_RANGE + 1;
		expect(
			countControllerSlots(room, liveController(room), room.getTerrain()),
		).toBe(side * side - 1);
		expect(side * side - 1).toBe(48);
	});

	it("counts 0 when every tile in range is a wall", () => {
		const walls: Record<string, string> = {};
		for (let x = 22; x <= 28; x++) {
			for (let y = 2; y <= 8; y++) {
				walls[`${x},${y}`] = "#";
			}
		}
		installScreepsGlobals(
			makeWorld({ rooms: [makeRoom({ terrain: terrainGrid(walls) })] }),
		);
		const room = liveRoom();
		expect(
			countControllerSlots(room, liveController(room), room.getTerrain()),
		).toBe(0);
	});

	it("clamps the top and right edges to 1 and 48 as well", () => {
		// Controller at (47,2): box x 44..50, y -1..5 clamps to x 44..48, y 1..5 → 25 − 1 = 24,
		// with x=49 and y=0 made plain so only the clamp keeps them out.
		const plainEdges: Record<string, string> = {};
		for (let i = 0; i <= 9; i++) {
			plainEdges[`49,${i}`] = ".";
		}
		for (let i = 40; i <= 49; i++) {
			plainEdges[`${i},0`] = ".";
		}
		installScreepsGlobals(
			makeWorld({
				rooms: [
					makeRoom({
						controller: { x: 47, y: 2 },
						terrain: terrainGrid(plainEdges),
					}),
				],
			}),
		);
		const room = liveRoom();
		expect(
			countControllerSlots(room, liveController(room), room.getTerrain()),
		).toBe(24);
	});
});

describe("isObstacleStructure", () => {
	const cases: { name: string; record: () => ObjectRecord; blocks: boolean }[] =
		[
			{
				name: "spawn",
				record: () => makeStructure({ type: STRUCTURE_SPAWN, x: 30, y: 30 }),
				blocks: true,
			},
			{
				name: "extension",
				record: () =>
					makeStructure({ type: STRUCTURE_EXTENSION, x: 30, y: 30 }),
				blocks: true,
			},
			{
				name: "storage",
				record: () => makeStructure({ type: STRUCTURE_STORAGE, x: 30, y: 30 }),
				blocks: true,
			},
			{
				name: "link",
				record: () => makeStructure({ type: STRUCTURE_LINK, x: 30, y: 30 }),
				blocks: true,
			},
			{
				name: "tower",
				record: () => makeStructure({ type: STRUCTURE_TOWER, x: 30, y: 30 }),
				blocks: true,
			},
			{
				name: "constructedWall",
				record: () => makeStructure({ type: STRUCTURE_WALL, x: 30, y: 30 }),
				blocks: true,
			},
			{
				name: "road",
				record: () => makeStructure({ type: STRUCTURE_ROAD, x: 30, y: 30 }),
				blocks: false,
			},
			{
				name: "container",
				record: () =>
					makeStructure({ type: STRUCTURE_CONTAINER, x: 30, y: 30 }),
				blocks: false,
			},
			{
				name: "own rampart",
				record: () => makeStructure({ type: STRUCTURE_RAMPART, x: 30, y: 30 }),
				blocks: false,
			},
			{
				name: "own public rampart",
				record: () =>
					makeStructure({
						type: STRUCTURE_RAMPART,
						x: 30,
						y: 30,
						isPublic: true,
					}),
				blocks: false,
			},
			{
				name: "hostile non-public rampart",
				record: () =>
					makeStructure({
						type: STRUCTURE_RAMPART,
						x: 30,
						y: 30,
						user: HOSTILE,
						isPublic: false,
					}),
				blocks: true,
			},
			{
				name: "hostile public rampart",
				record: () =>
					makeStructure({
						type: STRUCTURE_RAMPART,
						x: 30,
						y: 30,
						user: HOSTILE,
						isPublic: true,
					}),
				blocks: false,
			},
		];

	it.each(cases)("$name → $blocks", ({ record, blocks }) => {
		const object = record();
		installScreepsGlobals(makeWorld({ objects: [object] }));
		const structure = Game.getObjectById(object.id as Id<Structure>);
		expect(structure).toBeInstanceOf(Structure);
		if (structure === null) {
			return;
		}
		expect(isObstacleStructure(structure)).toBe(blocks);
		// The type half is exactly OBSTACLE_OBJECT_TYPES membership.
		if (structure.structureType !== STRUCTURE_RAMPART) {
			expect(blocks).toBe(
				(OBSTACLE_OBJECT_TYPES as string[]).includes(structure.structureType),
			);
		}
	});

	it("treats the controller as an obstacle", () => {
		installScreepsGlobals(makeWorld());
		expect(isObstacleStructure(liveController(liveRoom()))).toBe(true);
	});
});

describe("constructorSlotOccupancy (AC4b)", () => {
	const noHistory = () => BUILD_POWER / (BUILD_POWER + HARVEST_POWER);
	/** The model from the spec, written out from the constants. */
	const model = (work: number, carry: number, collectionTime: number) => {
		const capacity = carry * CARRY_CAPACITY;
		const harvestTime = capacity / (work * HARVEST_POWER);
		const buildTime = capacity / (work * BUILD_POWER);
		return harvestTime / (Math.max(collectionTime, harvestTime) + buildTime);
	};
	const count = (body: BodyPartConstant[], part: BodyPartConstant) =>
		body.filter((p) => p === part).length;

	const bodies: { name: string; body: () => BodyPartConstant[] }[] = [
		{ name: "[W,C,M]", body: () => [WORK, CARRY, MOVE] },
		{ name: "[W,W,C,M]", body: () => [WORK, WORK, CARRY, MOVE] },
		{ name: "[W,C,C,M,M]", body: () => [WORK, CARRY, CARRY, MOVE, MOVE] },
		{
			name: "5×[W,C,M]",
			body: () => Array.from({ length: 5 }, () => [WORK, CARRY, MOVE]).flat(),
		},
	];
	const matrix = bodies.flatMap((b) =>
		[0, 25, 60, 300].map((collectionTime) => ({ ...b, collectionTime })),
	);

	it.each(matrix)(
		"$name with T_c = $collectionTime matches the model",
		({ body, collectionTime }) => {
			const parts = body();
			const work = count(parts, WORK);
			const carry = count(parts, CARRY);
			expect(
				constructorSlotOccupancy(
					work,
					carry * CARRY_CAPACITY,
					collectionTime,
					false,
				),
			).toBeCloseTo(model(work, carry, collectionTime), 12);
		},
	);

	it("[W,C,M] with T_c = 60 spends T_h of every T_c + T_b ticks at the source", () => {
		// T_h = 50 / 2 = 25 harvesting, T_b = 50 / 5 = 10 building, trip 60 → 25 / 70.
		const harvestTime = CARRY_CAPACITY / HARVEST_POWER;
		const buildTime = CARRY_CAPACITY / BUILD_POWER;
		expect(constructorSlotOccupancy(1, CARRY_CAPACITY, 60, false)).toBeCloseTo(
			harvestTime / (60 + buildTime),
			12,
		);
	});

	it.each(bodies)("$name without history is BP / (BP + HP)", ({ body }) => {
		const parts = body();
		const capacity = count(parts, CARRY) * CARRY_CAPACITY;
		expect(
			constructorSlotOccupancy(count(parts, WORK), capacity, Number.NaN, false),
		).toBeCloseTo(noHistory(), 12);
	});

	it.each([
		{ name: "NaN", collectionTime: () => Number.NaN },
		{ name: "negative", collectionTime: () => -5 },
		{ name: "mean([])", collectionTime: () => mean([]) },
		{ name: "Infinity", collectionTime: () => Number.POSITIVE_INFINITY },
	])(
		"$name history falls back to the no-history value",
		({ collectionTime }) => {
			expect(
				constructorSlotOccupancy(1, CARRY_CAPACITY, collectionTime(), false),
			).toBeCloseTo(noHistory(), 12);
		},
	);

	it("is 0 for a body that can't harvest", () => {
		// [CARRY, MOVE]: no WORK. [WORK, MOVE]: no capacity.
		expect(constructorSlotOccupancy(0, CARRY_CAPACITY, 60, false)).toBe(0);
		expect(constructorSlotOccupancy(1, 0, 60, false)).toBe(0);
		expect(constructorSlotOccupancy(0, CARRY_CAPACITY, Number.NaN, false)).toBe(
			0,
		);
		expect(constructorSlotOccupancy(1, 0, Number.NaN, false)).toBe(0);
	});

	it("is 0 when the room has withdrawable energy", () => {
		for (const collectionTime of [Number.NaN, 0, 60, 300]) {
			expect(
				constructorSlotOccupancy(1, CARRY_CAPACITY, collectionTime, true),
			).toBe(0);
		}
	});

	it("is finite, within [0,1] and non-increasing in T_c (property)", () => {
		const collectionTime = fc.double({ min: 0, max: 1e4, noNaN: true });
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 16 }),
				fc.integer({ min: 1, max: 16 }),
				collectionTime,
				collectionTime,
				(work, carry, a, b) => {
					const capacity = carry * CARRY_CAPACITY;
					const lo = constructorSlotOccupancy(
						work,
						capacity,
						Math.min(a, b),
						false,
					);
					const hi = constructorSlotOccupancy(
						work,
						capacity,
						Math.max(a, b),
						false,
					);
					expect(Number.isFinite(lo)).toBe(true);
					expect(lo).toBeGreaterThanOrEqual(0);
					expect(lo).toBeLessThanOrEqual(1);
					expect(hi).toBeLessThanOrEqual(lo);
				},
			),
			{ seed: 20261128 },
		);
	});
});

describe("upgraderCap (AC4 rows as pure inputs)", () => {
	// Constructor occupancy of one [WORK, CARRY, MOVE] creep, from the constants.
	const noHistory = () => BUILD_POWER / (BUILD_POWER + HARVEST_POWER);
	const withTrip60 = () =>
		CARRY_CAPACITY / HARVEST_POWER / (60 + CARRY_CAPACITY / BUILD_POWER);

	const rows: {
		row: string;
		S: number;
		H: number;
		C: () => number;
		K: number;
		cap: number;
	}[] = [
		{
			row: "a: two constructors, no history",
			S: 5,
			H: 1,
			C: () => 2 * noHistory(),
			K: 48,
			cap: 2,
		},
		{
			row: "b: two constructors, trip 60",
			S: 5,
			H: 1,
			C: () => 2 * withTrip60(),
			K: 48,
			cap: 3,
		},
		{ row: "c: storage has energy", S: 5, H: 1, C: () => 0, K: 48, cap: 4 },
		{
			row: "d: empty container",
			S: 5,
			H: 1,
			C: () => 2 * noHistory(),
			K: 48,
			cap: 2,
		},
		{
			row: "e: one constructor elsewhere",
			S: 5,
			H: 1,
			C: () => noHistory(),
			K: 48,
			cap: 3,
		},
		{
			row: "f: targetSource ignored",
			S: 5,
			H: 1,
			C: () => 2 * noHistory(),
			K: 48,
			cap: 2,
		},
		{
			row: "g: floor at 1",
			S: 3,
			H: 2,
			C: () => 2 * noHistory(),
			K: 48,
			cap: 1,
		},
		{ row: "h: H just under 3", S: 4, H: 3 - 1e-7, C: () => 0, K: 48, cap: 1 },
		{
			row: "h2: epsilon rounds 3 − 1e-7 up",
			S: 5,
			H: 2 + 1e-7,
			C: () => 0,
			K: 48,
			cap: 3,
		},
		{ row: "i: controller slots bind", S: 10, H: 0, C: () => 0, K: 3, cap: 3 },
		{ row: "j: zero sources", S: 0, H: 0, C: () => 0, K: 48, cap: 1 },
		{ row: "k: no controller slots", S: 5, H: 0, C: () => 0, K: 0, cap: 1 },
	];

	it.each(rows)("$row → $cap", ({ S, H, C, K, cap }) => {
		expect(upgraderCap(S, H, C(), K)).toBe(cap);
	});

	it("row h2 needs SLOT_EPSILON: without it the floor would drop to 2", () => {
		expect(Math.floor(5 - (2 + 1e-7))).toBe(2);
		expect(upgraderCap(5, 2 + 1e-7, 0, 48)).toBe(3);
	});

	it("falls back to 1 on a NaN input", () => {
		expect(upgraderCap(Number.NaN, 0, 0, 48)).toBe(1);
		expect(upgraderCap(5, 0, Number.NaN, 48)).toBe(1);
		expect(upgraderCap(5, 0, 0, Number.NaN)).toBe(1);
	});

	it("is an integer in [1, max(1,K)], non-increasing in H and C, non-decreasing in S (property)", () => {
		const slots = fc.double({ min: 0, max: 64, noNaN: true });
		fc.assert(
			fc.property(
				slots,
				slots,
				slots,
				slots,
				slots,
				slots,
				fc.integer({ min: 0, max: 48 }),
				(s1, s2, h1, h2, c1, c2, K) => {
					const [sLo, sHi] = [Math.min(s1, s2), Math.max(s1, s2)];
					const [hLo, hHi] = [Math.min(h1, h2), Math.max(h1, h2)];
					const [cLo, cHi] = [Math.min(c1, c2), Math.max(c1, c2)];
					const cap = upgraderCap(sLo, hLo, cLo, K);
					expect(Number.isInteger(cap)).toBe(true);
					expect(cap).toBeGreaterThanOrEqual(1);
					expect(cap).toBeLessThanOrEqual(Math.max(1, K));
					expect(upgraderCap(sLo, hHi, cLo, K)).toBeLessThanOrEqual(cap);
					expect(upgraderCap(sLo, hLo, cHi, K)).toBeLessThanOrEqual(cap);
					expect(upgraderCap(sHi, hLo, cLo, K)).toBeGreaterThanOrEqual(cap);
				},
			),
			{ seed: 20261128 },
		);
	});
});

describe("heap caches", () => {
	it("getCachedCount computes once per (key, version) and recomputes on a version change", async () => {
		const { getCachedCount } = await freshModule();
		let value = 7;
		const compute = vi.fn(() => value);

		expect(getCachedCount("src-a", 1, compute)).toBe(7);
		value = 9;
		expect(getCachedCount("src-a", 1, compute)).toBe(7);
		expect(compute).toHaveBeenCalledTimes(1);

		expect(getCachedCount("src-a", 2, compute)).toBe(9);
		expect(compute).toHaveBeenCalledTimes(2);
		expect(getCachedCount("src-a", 2, compute)).toBe(9);
		expect(compute).toHaveBeenCalledTimes(2);
	});

	it("getCachedCount keeps keys independent", async () => {
		const { getCachedCount } = await freshModule();
		const a = vi.fn(() => 1);
		const b = vi.fn(() => 2);
		expect(getCachedCount("ctrl-a", 5, a)).toBe(1);
		expect(getCachedCount("ctrl-b", 5, b)).toBe(2);
		expect(getCachedCount("ctrl-a", 5, a)).toBe(1);
		expect(a).toHaveBeenCalledTimes(1);
		expect(b).toHaveBeenCalledTimes(1);
	});

	it("getCachedCount starts cold after a global reset", async () => {
		const first = await freshModule();
		const compute = vi.fn(() => 4);
		first.getCachedCount("reset-key", 1, compute);
		const second = await freshModule();
		expect(second.getCachedCount("reset-key", 1, compute)).toBe(4);
		expect(compute).toHaveBeenCalledTimes(2);
	});

	it("getCachedTerrain calls getTerrain once per room, across ticks", async () => {
		const { getCachedTerrain } = await freshModule();
		const world = makeWorld({
			rooms: [makeRoom({ name: "W1N1" }), makeRoom({ name: "W2N1" })],
		});
		const g = installScreepsGlobals(world);

		const w1 = getCachedTerrain(liveRoom("W1N1"));
		expect(getCachedTerrain(liveRoom("W1N1"))).toBe(w1);
		const w2 = getCachedTerrain(liveRoom("W2N1"));
		expect(w2).not.toBe(w1);
		expect(g.calls.getTerrain).toBe(2);

		// Next tick on the same global: still cached, and still reads the room's terrain.
		const next = installScreepsGlobals(
			{ ...world, time: 2 },
			{ tickOnly: true },
		);
		expect(getCachedTerrain(liveRoom("W1N1"))).toBe(w1);
		expect(next.calls.getTerrain).toBe(0);
		expect(w1.get(0, 0)).toBe(TERRAIN_MASK_WALL);
		expect(w1.get(25, 25)).toBe(0);
	});
});
