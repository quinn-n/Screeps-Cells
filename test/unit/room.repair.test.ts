/**
 * src/room.repair.ts: the repair policy leaf. AC1 (classification: repairable, goal, band), AC2
 * (repairWorkRemaining incl. hysteresis for targeted structures), AC12 (the candidate memo: one
 * FIND_STRUCTURES pass per owned room per tick), and pickRepairTarget's ordering as examples plus
 * fast-check properties. Expected values come from the game constants the harness installs from
 * @screeps/common, never copied decimals. The memo is keyed by Game.time and tests reuse time 1,
 * so every test gets a fresh module (vi.resetModules + dynamic import), like a global reset.
 */
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepairCandidate } from "../../src/room.repair";
import {
	makeRoom,
	makeStructure,
	makeWorld,
	type StructureSpec,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
} from "../setup/install-globals";
import type { ObjectRecord } from "../setup/screeps-globals";

type RoomRepairModule = typeof import("../../src/room.repair");

let repair: RoomRepairModule;

beforeEach(async () => {
	vi.resetModules();
	repair = await import("../../src/room.repair");
});

const HOSTILE = "u-hostile";

/**
 * Recomputed from the constants here: table rows are built at collection time, before the
 * per-test module import. The "tuning constants" test ties it to the module's export.
 */
const FORTIFY =
	(2 * RAMPART_DECAY_AMOUNT * CREEP_LIFE_TIME) / RAMPART_DECAY_TIME;

/** A structure record with its own hits and hitsMax (makeStructure sets hitsMax = hits). */
function damaged(
	spec: StructureSpec,
	hits: number | undefined,
	hitsMax: number | undefined,
): ObjectRecord {
	return { ...makeStructure(spec), hits, hitsMax };
}

function road(x: number, hits: number, room = "W1N1"): ObjectRecord {
	return damaged({ type: STRUCTURE_ROAD, x, y: 20, room }, hits, ROAD_HITS);
}

function install(
	objects: ObjectRecord[],
	options: { time?: number; rooms?: ReturnType<typeof makeRoom>[] } = {},
): void {
	installScreepsGlobals(
		makeWorld({
			time: options.time ?? 1,
			rooms: options.rooms ?? [
				makeRoom({ name: "W1N1", sources: 2, controllerLevel: 2 }),
			],
			objects,
		}),
	);
}

const twoOwnedRooms = () => [
	makeRoom({ name: "W1N1", sources: 2, controllerLevel: 2 }),
	makeRoom({ name: "W2N1", sources: 1, controllerLevel: 2 }),
];

/** FIND_STRUCTURES calls so far; assert deltas (other code may call find too). */
function structuresFinds(): number {
	return currentGlobals().calls.findByType[FIND_STRUCTURES] ?? 0;
}

function structure(id: string): Structure {
	const object = Game.getObjectById(id as Id<Structure>);
	if (object === null) {
		throw new Error(`no structure ${id} in the fixture`);
	}
	return object;
}

describe("tuning constants", () => {
	it("derives the fortify goal, repair rate and lifetimes from the game constants", () => {
		expect(repair.REPAIR_START_RATIO).toBe(0.75);
		expect(repair.CRITICAL_RATIO).toBe(0.25);
		expect(repair.FORTIFY_TARGET_HITS).toBe(FORTIFY);
		expect(repair.REPAIR_RANGE).toBe(3);
		expect(repair.MAX_REPAIRERS_PER_ROOM).toBe(2);
		expect(repair.TARGET_REPAIR_TIME).toBe(CREEP_LIFE_TIME);
		expect(repair.REPAIRER_SEGMENT).toEqual([WORK, CARRY, MOVE]);
		expect(repair.REPAIR_ENERGY_PER_WORK).toBe(REPAIR_POWER * REPAIR_COST);
	});
});

describe("AC1: classification", () => {
	const rampartMax = (RAMPART_HITS_MAX as Record<number, number>)[2];

	const included: {
		label: string;
		record: ObjectRecord;
		band: number;
		goal: number;
	}[] = [
		{
			label: "road just below the start threshold",
			record: damaged(
				{ type: STRUCTURE_ROAD, x: 10, y: 20 },
				Math.floor(ROAD_HITS * 0.75) - 1,
				ROAD_HITS,
			),
			band: 1,
			goal: ROAD_HITS,
		},
		{
			label: "road below the critical ratio",
			record: damaged(
				{ type: STRUCTURE_ROAD, x: 11, y: 20 },
				Math.ceil(ROAD_HITS * 0.25) - 1,
				ROAD_HITS,
			),
			band: 0,
			goal: ROAD_HITS,
		},
		{
			label: "new rampart at RAMPART_HITS",
			record: damaged(
				{ type: STRUCTURE_RAMPART, x: 12, y: 20 },
				RAMPART_HITS,
				rampartMax,
			),
			band: 0,
			goal: Math.min(rampartMax, FORTIFY),
		},
		{
			label: "rampart at exactly two decay steps (still critical)",
			record: damaged(
				{ type: STRUCTURE_RAMPART, x: 16, y: 20 },
				2 * RAMPART_DECAY_AMOUNT,
				rampartMax,
			),
			band: 0,
			goal: Math.min(rampartMax, FORTIFY),
		},
		{
			label: "rampart above two decay steps, below the start threshold",
			record: damaged(
				{ type: STRUCTURE_RAMPART, x: 13, y: 20 },
				2 * RAMPART_DECAY_AMOUNT + 1,
				rampartMax,
			),
			band: 2,
			goal: Math.min(rampartMax, FORTIFY),
		},
		{
			label: "wall at WALL_HITS (walls are never critical)",
			record: damaged(
				{ type: STRUCTURE_WALL, x: 14, y: 20 },
				WALL_HITS,
				WALL_HITS_MAX,
			),
			band: 2,
			goal: FORTIFY,
		},
		{
			label: "container at 74% of CONTAINER_HITS",
			record: damaged(
				{ type: STRUCTURE_CONTAINER, x: 15, y: 20 },
				CONTAINER_HITS * 0.74,
				CONTAINER_HITS,
			),
			band: 1,
			goal: CONTAINER_HITS,
		},
	];

	const excluded: { label: string; record: ObjectRecord }[] = [
		{
			label: "road exactly at the start threshold",
			record: damaged(
				{ type: STRUCTURE_ROAD, x: 20, y: 30 },
				ROAD_HITS * 0.75,
				ROAD_HITS,
			),
		},
		{
			label: "full container",
			record: damaged(
				{ type: STRUCTURE_CONTAINER, x: 21, y: 30 },
				CONTAINER_HITS,
				CONTAINER_HITS,
			),
		},
		{
			label: "rampart at the fortify goal",
			record: damaged(
				{ type: STRUCTURE_RAMPART, x: 22, y: 30 },
				FORTIFY,
				rampartMax,
			),
		},
		{
			label: "rampart at the start threshold of its goal (rounded up)",
			record: damaged(
				{ type: STRUCTURE_RAMPART, x: 26, y: 30 },
				Math.ceil(Math.min(rampartMax, FORTIFY) * 0.75),
				rampartMax,
			),
		},
		{
			label: "rampart one hit below its goal",
			record: damaged(
				{ type: STRUCTURE_RAMPART, x: 27, y: 30 },
				Math.min(rampartMax, FORTIFY) - 1,
				rampartMax,
			),
		},
		{
			label: "wall at the start threshold of its goal (rounded up)",
			record: damaged(
				{ type: STRUCTURE_WALL, x: 28, y: 30 },
				Math.ceil(Math.min(WALL_HITS_MAX, FORTIFY) * 0.75),
				WALL_HITS_MAX,
			),
		},
		{
			label: "wall one hit below its goal",
			record: damaged(
				{ type: STRUCTURE_WALL, x: 29, y: 30 },
				Math.min(WALL_HITS_MAX, FORTIFY) - 1,
				WALL_HITS_MAX,
			),
		},
		{
			label: "structure with no hitsMax",
			record: damaged(
				{ type: STRUCTURE_EXTENSION, x: 23, y: 30 },
				100,
				undefined,
			),
		},
		{
			label: "hostile-owned tower",
			record: damaged(
				{ type: STRUCTURE_TOWER, x: 24, y: 30, user: HOSTILE },
				1,
				TOWER_HITS,
			),
		},
		{
			label: "novice wall with no hits and no hitsMax",
			record: damaged(
				{ type: STRUCTURE_WALL, x: 25, y: 30 },
				undefined,
				undefined,
			),
		},
	];

	it.each(included)(
		"$label → band $band, goal $goal",
		({ record, band, goal }) => {
			install([record]);

			expect(repair.getRepairCandidates(Game.rooms.W1N1)).toEqual([
				{
					id: record.id,
					band,
					goal,
					hits: record.hits,
					x: record.x,
					y: record.y,
				},
			]);
			const live = structure(record.id);
			expect(repair.isRepairable(live)).toBe(true);
			expect(repair.repairGoal(live)).toBe(goal);
			expect(repair.repairBand(live)).toBe(band);
		},
	);

	it.each(excluded)("excludes a $label", ({ record }) => {
		install([record]);

		expect(repair.getRepairCandidates(Game.rooms.W1N1)).toEqual([]);
		const live = structure(record.id);
		const classified =
			repair.isRepairable(live) && repair.repairBand(live) !== undefined;
		expect(classified).toBe(false);
	});

	it("classifies a mixed room: exactly the included records are candidates", () => {
		install([
			...included.map(({ record }) => record),
			...excluded.map(({ record }) => record),
		]);

		const ids = repair
			.getRepairCandidates(Game.rooms.W1N1)
			.map((c) => c.id)
			.sort();
		expect(ids).toEqual(included.map(({ record }) => record.id).sort());
	});

	it("rejects the controller, with 0 hits or with undefined hits", () => {
		install([]);
		expect(
			repair.isRepairable(Game.rooms.W1N1.controller as StructureController),
		).toBe(false);

		const room = makeRoom({ name: "W1N1", sources: 2, controllerLevel: 2 });
		room.objects = room.objects.map((o) =>
			o.type === "controller"
				? { ...o, hits: undefined, hitsMax: undefined }
				: o,
		);
		install([], { rooms: [room] });
		expect(
			repair.isRepairable(Game.rooms.W1N1.controller as StructureController),
		).toBe(false);
		expect(repair.getRepairCandidates(Game.rooms.W1N1)).toEqual([]);
	});

	it("rejects a non-buildable type even with valid, damaged numeric hits", () => {
		// The controller is the one non-buildable type the harness models (keeperLair and powerBank
		// have no class stub). Its hits pair is arbitrary: controllers have no hits constant.
		const room = makeRoom({ name: "W1N1", sources: 2, controllerLevel: 2 });
		room.objects = room.objects.map((o) =>
			o.type === "controller" ? { ...o, hits: 1, hitsMax: 1000 } : o,
		);
		install([], { rooms: [room] });
		const controller = Game.rooms.W1N1.controller as StructureController;

		// Every other clause of isRepairable holds, so only CONSTRUCTION_COST rejects it.
		expect(STRUCTURE_CONTROLLER in CONSTRUCTION_COST).toBe(false);
		expect(controller.my).toBe(true);
		expect(controller.hits).toBeLessThan(controller.hitsMax);
		expect(repair.isRepairable(controller)).toBe(false);
		expect(repair.getRepairCandidates(Game.rooms.W1N1)).toEqual([]);
	});

	it.each([
		["an unowned controller", 0],
		["no controller", null],
	] as [string, number | null][])(
		"has no candidates in a room with %s, and no find",
		(_label, controllerLevel) => {
			install([road(10, 1, "W2N1")], {
				rooms: [makeRoom({ name: "W2N1", sources: 1, controllerLevel })],
			});
			const before = structuresFinds();

			expect(repair.isOwnedRoom("W2N1")).toBe(false);
			expect(repair.getRepairCandidates(Game.rooms.W2N1)).toEqual([]);
			expect(repair.repairWorkRemaining(Game.rooms.W2N1, [])).toBe(0);
			expect(structuresFinds() - before).toBe(0);
		},
	);

	it("has no candidates in a room that isn't visible", () => {
		install([]);
		expect(repair.isOwnedRoom("W9N9")).toBe(false);
		expect(repair.getRepairCandidates({ name: "W9N9" })).toEqual([]);
	});

	it("reads the registered Game.rooms entry, not the object passed in", () => {
		const damagedRoad = road(10, 1);
		install([damagedRoad]);

		// A bare { name } has no find, controller or energy fields to trust.
		const ids = repair.getRepairCandidates({ name: "W1N1" }).map((c) => c.id);
		expect(ids).toEqual([damagedRoad.id]);
		expect(repair.isOwnedRoom("W1N1")).toBe(true);
	});
});

describe("AC2: repairWorkRemaining", () => {
	it("sums (goal − hits) × REPAIR_COST over the candidates", () => {
		const roadHits = Math.floor(ROAD_HITS * 0.5);
		install([
			road(10, roadHits),
			damaged({ type: STRUCTURE_WALL, x: 11, y: 20 }, WALL_HITS, WALL_HITS_MAX),
			road(12, ROAD_HITS), // full: not a candidate, adds nothing
		]);

		const expected =
			(ROAD_HITS - roadHits) * REPAIR_COST +
			(FORTIFY - WALL_HITS) * REPAIR_COST;
		expect(repair.repairWorkRemaining(Game.rooms.W1N1, [])).toBeCloseTo(
			expected,
			9,
		);
	});

	it("is 0 when everything is at or above the start threshold and nothing is targeted", () => {
		install([road(10, ROAD_HITS * 0.75), road(11, ROAD_HITS)]);
		expect(repair.repairWorkRemaining(Game.rooms.W1N1, [])).toBe(0);
	});

	it("includes a targeted structure above the start threshold but below its goal, once", () => {
		const hits = Math.floor(ROAD_HITS * 0.9);
		const held = road(10, hits);
		install([held]);
		const id = held.id as Id<Structure>;

		expect(repair.getRepairCandidates(Game.rooms.W1N1)).toEqual([]);
		// Two repairers holding the same target count it once.
		expect(repair.repairWorkRemaining(Game.rooms.W1N1, [id, id])).toBeCloseTo(
			(ROAD_HITS - hits) * REPAIR_COST,
			9,
		);
	});

	it("doesn't double-count a targeted candidate, and ignores gone, full, foreign and other-room targets", () => {
		const candidateHits = Math.floor(ROAD_HITS * 0.5);
		const candidate = road(10, candidateHits);
		const full = road(11, ROAD_HITS);
		const hostile = damaged(
			{ type: STRUCTURE_TOWER, x: 12, y: 20, user: HOSTILE },
			1,
			TOWER_HITS,
		);
		const elsewhere = road(13, 1, "W2N1");
		install([candidate, full, hostile, elsewhere], { rooms: twoOwnedRooms() });

		const targeted = [
			candidate.id,
			full.id,
			hostile.id,
			elsewhere.id,
			road(40, 1).id, // not in the world: getObjectById returns null
		] as Id<Structure>[];
		expect(repair.repairWorkRemaining(Game.rooms.W1N1, targeted)).toBeCloseTo(
			(ROAD_HITS - candidateHits) * REPAIR_COST,
			9,
		);
	});

	it("is 0 in a room that isn't mine, even with targeted structures there", () => {
		const held = road(10, 1, "W2N1");
		install([held], {
			rooms: [makeRoom({ name: "W2N1", sources: 1, controllerLevel: 0 })],
		});
		expect(
			repair.repairWorkRemaining(Game.rooms.W2N1, [held.id as Id<Structure>]),
		).toBe(0);
	});
});

describe("AC12: candidate memo", () => {
	it("runs one FIND_STRUCTURES pass per room per tick, however many callers", () => {
		install([road(10, 1), road(11, 2)]);
		const before = structuresFinds();

		const first = repair.getRepairCandidates(Game.rooms.W1N1);
		for (let i = 0; i < 5; i++) {
			// Like several repairers and the allocator in one tick.
			expect(repair.getRepairCandidates(Game.rooms.W1N1)).toBe(first);
		}
		repair.repairWorkRemaining(Game.rooms.W1N1, []);

		expect(first).toHaveLength(2);
		expect(structuresFinds() - before).toBe(1);
	});

	it("recomputes on the next tick and sees the new hits", () => {
		install([road(10, 1)], { time: 1 });
		expect(
			repair.getRepairCandidates(Game.rooms.W1N1).map((c) => c.hits),
		).toEqual([1]);

		install([road(10, ROAD_HITS)], { time: 2 });
		const before = structuresFinds();
		expect(repair.getRepairCandidates(Game.rooms.W1N1)).toEqual([]);
		expect(structuresFinds() - before).toBe(1);
	});

	it("keeps one entry per room: two owned rooms take one pass each", () => {
		install([road(10, 1), road(10, 1, "W2N1")], { rooms: twoOwnedRooms() });
		const before = structuresFinds();

		for (let i = 0; i < 3; i++) {
			expect(repair.getRepairCandidates(Game.rooms.W1N1)).toHaveLength(1);
			expect(repair.getRepairCandidates(Game.rooms.W2N1)).toHaveLength(1);
		}
		expect(structuresFinds() - before).toBe(2);
	});

	it("starts cold after a global reset, even within the same tick", async () => {
		install([road(10, 1)]);
		repair.getRepairCandidates(Game.rooms.W1N1);
		const before = structuresFinds();

		vi.resetModules();
		const fresh: RoomRepairModule = await import("../../src/room.repair");
		expect(fresh.getRepairCandidates(Game.rooms.W1N1)).toHaveLength(1);
		expect(structuresFinds() - before).toBe(1);
	});

	it("looks up only the targeted ids that aren't candidates", () => {
		const candidate = road(10, 1);
		const held = road(11, Math.floor(ROAD_HITS * 0.9));
		install([candidate, held]);
		repair.getRepairCandidates(Game.rooms.W1N1);
		const before = currentGlobals().calls.getObjectById;

		repair.repairWorkRemaining(Game.rooms.W1N1, [
			candidate.id as Id<Structure>,
			held.id as Id<Structure>,
		]);
		expect(currentGlobals().calls.getObjectById - before).toBe(1);
	});
});

describe("pickRepairTarget", () => {
	const candidate = (
		id: string,
		band: 0 | 1 | 2,
		x: number,
		y: number,
	): RepairCandidate => ({
		id: id as Id<Structure>,
		band,
		goal: 100,
		hits: 1,
		x,
		y,
	});
	const none: ReadonlySet<string> = new Set();
	const pos = { x: 25, y: 25 };

	it("prefers a lower band over a closer candidate", () => {
		const far0 = candidate("far0", 0, 45, 45);
		const near1 = candidate("near1", 1, 25, 26);
		const nearer2 = candidate("nearer2", 2, 25, 25);
		expect(repair.pickRepairTarget([nearer2, near1, far0], pos, none)).toBe(
			far0,
		);
		expect(repair.pickRepairTarget([nearer2, near1], pos, none)).toBe(near1);
	});

	it("picks the nearest by Chebyshev range within a band, then the smallest id", () => {
		const diagonal = candidate("b", 1, 28, 28); // range 3
		const straight = candidate("a", 1, 25, 29); // range 4
		expect(repair.pickRepairTarget([straight, diagonal], pos, none)).toBe(
			diagonal,
		);

		const tieB = candidate("b", 1, 27, 25);
		const tieA = candidate("a", 1, 23, 25);
		expect(repair.pickRepairTarget([tieB, tieA], pos, none)).toBe(tieA);
	});

	it("skips excluded ids and returns undefined when none is left", () => {
		const best = candidate("best", 0, 25, 25);
		const next = candidate("next", 1, 30, 30);
		expect(repair.pickRepairTarget([best, next], pos, new Set(["best"]))).toBe(
			next,
		);
		expect(
			repair.pickRepairTarget([best, next], pos, new Set(["best", "next"])),
		).toBeUndefined();
		expect(repair.pickRepairTarget([], pos, none)).toBeUndefined();
	});

	const candidatesArb = fc.uniqueArray(
		fc.record({
			id: fc.stringMatching(/^[a-z0-9]{1,4}$/),
			band: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
			x: fc.integer({ min: 0, max: 49 }),
			y: fc.integer({ min: 0, max: 49 }),
		}),
		{ selector: (c) => c.id, maxLength: 20 },
	);
	const posArb = fc.record({
		x: fc.integer({ min: 0, max: 49 }),
		y: fc.integer({ min: 0, max: 49 }),
	});
	/** Candidates, a position, and an excluded subset of the candidate ids (plus a stray id). */
	const inputArb = candidatesArb.chain((raw) =>
		fc.tuple(
			fc.constant(raw.map((r) => candidate(r.id, r.band, r.x, r.y))),
			posArb,
			fc
				.subarray(raw.map((r) => r.id))
				.map((ids) => new Set<string>([...ids, "not-a-candidate"])),
		),
	);
	type Key = readonly [band: number, range: number, id: string];
	const key = (c: RepairCandidate, p: { x: number; y: number }): Key => [
		c.band,
		Math.max(Math.abs(c.x - p.x), Math.abs(c.y - p.y)),
		c.id,
	];
	/** Strict lexicographic order on (band, range, id). */
	const better = (a: Key, b: Key) =>
		a[0] < b[0] ||
		(a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2])));

	it("returns an eligible candidate iff one exists, and no eligible one is strictly better", () => {
		fc.assert(
			fc.property(inputArb, ([candidates, p, exclude]) => {
				const eligible = candidates.filter((c) => !exclude.has(c.id));
				const picked = repair.pickRepairTarget(candidates, p, exclude);
				if (eligible.length === 0) {
					expect(picked).toBeUndefined();
					return;
				}
				expect(picked).toBeDefined();
				const chosen = picked as RepairCandidate;
				expect(eligible).toContain(chosen);
				for (const other of eligible) {
					expect(better(key(other, p), key(chosen, p))).toBe(false);
				}
			}),
		);
	});

	it("doesn't depend on the input order", () => {
		fc.assert(
			fc.property(
				inputArb.chain(([candidates, p, exclude]) =>
					fc.tuple(
						fc.constant(candidates),
						fc.shuffledSubarray(candidates, {
							minLength: candidates.length,
							maxLength: candidates.length,
						}),
						fc.constant(p),
						fc.constant(exclude),
					),
				),
				([candidates, shuffled, p, exclude]) => {
					expect(repair.pickRepairTarget(shuffled, p, exclude)).toBe(
						repair.pickRepairTarget(candidates, p, exclude),
					);
				},
			),
		);
	});
});
