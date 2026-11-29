/**
 * src/room.slots.ts workerSlotOccupancy (AC10, pure-function level): the generalised source-slot
 * occupancy of a refilling worker that spends E energy per WORK part per tick on its job.
 * constructorSlotOccupancy is workerSlotOccupancy at E = BUILD_POWER; repairers use
 * E = REPAIR_POWER × REPAIR_COST. Expected values are derived from the game constants the
 * harness installs from @screeps/common, never copied decimals. The module is a leaf with no
 * heap state touched here, so a static import is safe.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mean } from "../../src/misc";
import {
	constructorSlotOccupancy,
	workerSlotOccupancy,
} from "../../src/room.slots";

const SEED = 20261129;

/** Energy a repairer spends per WORK part per tick. */
const repairEnergy = () => REPAIR_POWER * REPAIR_COST;

/** The model from the spec, written out from the constants. */
function model(
	work: number,
	capacity: number,
	collectionTime: number,
	energyPerWork: number,
): number {
	const harvestTime = capacity / (work * HARVEST_POWER);
	const workTime = capacity / (work * energyPerWork);
	return harvestTime / (Math.max(collectionTime, harvestTime) + workTime);
}

/** E values worth exploring: the build and repair rates plus arbitrary positive finite ones. */
const energyPerWork = () =>
	fc.oneof(
		fc.constant(BUILD_POWER),
		fc.constant(REPAIR_POWER * REPAIR_COST),
		fc.double({ min: 1e-3, max: 1e3, noNaN: true }),
	);

describe("workerSlotOccupancy (AC10)", () => {
	// Near-tautological by construction (constructorSlotOccupancy delegates); room.slots.test.ts
	// is the real regression guard for the constructor values.
	it("equals constructorSlotOccupancy at E = BUILD_POWER (property)", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: -2, max: 50 }),
				fc.integer({ min: -1, max: 50 }),
				fc.oneof(
					fc.double({ min: -100, max: 1e4 }),
					fc.constant(Number.NaN),
					fc.constant(Number.POSITIVE_INFINITY),
				),
				fc.boolean(),
				(work, carry, collectionTime, withdrawable) => {
					const capacity = carry * CARRY_CAPACITY;
					expect(
						workerSlotOccupancy(
							work,
							capacity,
							collectionTime,
							withdrawable,
							BUILD_POWER,
						),
					).toBe(
						constructorSlotOccupancy(
							work,
							capacity,
							collectionTime,
							withdrawable,
						),
					);
				},
			),
			{ seed: SEED },
		);
	});

	it("without history at the repair rate is (1/HP) / (1/HP + 1/E)", () => {
		const e = repairEnergy();
		const expected = 1 / HARVEST_POWER / (1 / HARVEST_POWER + 1 / e);
		for (const work of [1, 2, 5, 16]) {
			for (const carry of [1, 2, 5, 16]) {
				expect(
					workerSlotOccupancy(
						work,
						carry * CARRY_CAPACITY,
						Number.NaN,
						false,
						e,
					),
				).toBeCloseTo(expected, 12);
			}
		}
	});

	it("without history is E / (E + HARVEST_POWER) = T_h / (T_h + T_w) (property)", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 50 }),
				fc.integer({ min: 1, max: 50 }),
				energyPerWork(),
				(work, carry, e) => {
					const capacity = carry * CARRY_CAPACITY;
					const actual = workerSlotOccupancy(
						work,
						capacity,
						Number.NaN,
						false,
						e,
					);
					expect(actual).toBeCloseTo(e / (e + HARVEST_POWER), 12);
					const harvestTime = capacity / (work * HARVEST_POWER);
					const workTime = capacity / (work * e);
					expect(actual).toBeCloseTo(
						harvestTime / (harvestTime + workTime),
						12,
					);
				},
			),
			{ seed: SEED },
		);
	});

	it.each([0, 25, 60, 300])(
		"[W,C,M] at the repair rate with T_c = %d matches the model",
		(collectionTime) => {
			const e = repairEnergy();
			expect(
				workerSlotOccupancy(1, CARRY_CAPACITY, collectionTime, false, e),
			).toBeCloseTo(model(1, CARRY_CAPACITY, collectionTime, e), 12);
		},
	);

	it.each([
		{ name: "NaN", collectionTime: () => Number.NaN },
		{ name: "negative", collectionTime: () => -5 },
		{ name: "mean([])", collectionTime: () => mean([]) },
		{ name: "Infinity", collectionTime: () => Number.POSITIVE_INFINITY },
		{ name: "-Infinity", collectionTime: () => Number.NEGATIVE_INFINITY },
	])(
		"$name history falls back to the no-history value",
		({ collectionTime }) => {
			const e = repairEnergy();
			expect(
				workerSlotOccupancy(1, CARRY_CAPACITY, collectionTime(), false, e),
			).toBeCloseTo(e / (e + HARVEST_POWER), 12);
		},
	);

	it("is finite, within [0,1] and non-increasing in T_c (property)", () => {
		const collectionTime = fc.double({ min: 0, max: 1e4, noNaN: true });
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 50 }),
				fc.integer({ min: 1, max: 50 }),
				energyPerWork(),
				collectionTime,
				collectionTime,
				(work, carry, e, a, b) => {
					const capacity = carry * CARRY_CAPACITY;
					const lo = workerSlotOccupancy(
						work,
						capacity,
						Math.min(a, b),
						false,
						e,
					);
					const hi = workerSlotOccupancy(
						work,
						capacity,
						Math.max(a, b),
						false,
						e,
					);
					for (const value of [lo, hi]) {
						expect(Number.isFinite(value)).toBe(true);
						expect(value).toBeGreaterThanOrEqual(0);
						expect(value).toBeLessThanOrEqual(1);
					}
					expect(hi).toBeLessThanOrEqual(lo);
				},
			),
			{ seed: SEED },
		);
	});

	it("never exceeds its no-history value (property)", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 50 }),
				fc.integer({ min: 1, max: 50 }),
				energyPerWork(),
				fc.double({ min: 0, max: 1e4, noNaN: true }),
				(work, carry, e, collectionTime) => {
					const capacity = carry * CARRY_CAPACITY;
					expect(
						workerSlotOccupancy(work, capacity, collectionTime, false, e),
					).toBeLessThanOrEqual(
						workerSlotOccupancy(work, capacity, Number.NaN, false, e) + 1e-12,
					);
				},
			),
			{ seed: SEED },
		);
	});

	it("is 0 when the room has withdrawable energy", () => {
		for (const collectionTime of [Number.NaN, 0, 60, 300]) {
			expect(
				workerSlotOccupancy(
					1,
					CARRY_CAPACITY,
					collectionTime,
					true,
					repairEnergy(),
				),
			).toBe(0);
		}
	});

	it("is 0 for a body that can't harvest", () => {
		for (const collectionTime of [Number.NaN, 60]) {
			// [CARRY, MOVE]: no WORK. [WORK, MOVE]: no capacity.
			expect(
				workerSlotOccupancy(
					0,
					CARRY_CAPACITY,
					collectionTime,
					false,
					repairEnergy(),
				),
			).toBe(0);
			expect(
				workerSlotOccupancy(1, 0, collectionTime, false, repairEnergy()),
			).toBe(0);
		}
	});

	it.each([
		{ name: "0", e: () => 0 },
		{ name: "negative", e: () => -repairEnergy() },
		{ name: "NaN", e: () => Number.NaN },
		{ name: "Infinity", e: () => Number.POSITIVE_INFINITY },
	])("is 0 when E is $name", ({ e }) => {
		for (const collectionTime of [Number.NaN, 0, 60]) {
			expect(
				workerSlotOccupancy(1, CARRY_CAPACITY, collectionTime, false, e()),
			).toBe(0);
		}
	});

	it("the repair rate is below the build rate, so a repairer spends a smaller share of its time at a source", () => {
		// Sanity on the constants the upgrader cap relies on: E_repair < BUILD_POWER, so the
		// working leg is longer and the no-history occupancy is lower than a constructor's.
		expect(repairEnergy()).toBeLessThan(BUILD_POWER);
		expect(
			workerSlotOccupancy(1, CARRY_CAPACITY, Number.NaN, false, repairEnergy()),
		).toBeLessThan(
			constructorSlotOccupancy(1, CARRY_CAPACITY, Number.NaN, false),
		);
	});
});
