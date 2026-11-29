/**
 * The shared withdrawable-energy predicate (src/room.energy.ts). AC17: hasWithdrawableEnergy over
 * a room's FIND_STRUCTURES is true exactly when a refilling building worker withdraws instead of
 * falling back to harvesting. Plus the predicate's per-structure cases.
 */
import { describe, expect, it } from "vitest";
import { WorkerCreep } from "../../src/creep.worker";
import {
	hasWithdrawableEnergy,
	isWithdrawableStore,
} from "../../src/room.energy";
import {
	makeConstructionSite,
	makeCreep,
	makeRoom,
	makeStructure,
	makeWorld,
	type StructureSpec,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
} from "../setup/install-globals";

function structureById(id: string): AnyStructure {
	const structure = Game.getObjectById(id as Id<AnyStructure>);
	if (structure === null) {
		throw new Error(`no structure ${id} in the fixture`);
	}
	return structure;
}

describe("AC17: hasWithdrawableEnergy agrees with the worker's refill choice", () => {
	const container = (energy: number): StructureSpec => ({
		type: STRUCTURE_CONTAINER,
		x: 24,
		y: 27,
		store: { energy },
		storeCapacity: 2000,
	});

	it.each([
		// [label, expected withdrawable, structures besides the room's spawn and controller]
		["no storage structures", false, []],
		["an empty container", false, [container(0)]],
		["a container holding 50 energy", true, [container(50)]],
		[
			"a link holding 10 energy",
			true,
			[
				{
					type: STRUCTURE_LINK,
					x: 30,
					y: 30,
					store: { energy: 10 },
					storeCapacityResource: { energy: 800 },
				},
			],
		],
		[
			"an empty storage and an empty container",
			false,
			[
				{
					type: STRUCTURE_STORAGE,
					x: 20,
					y: 30,
					store: { energy: 0 },
					storeCapacity: 1_000_000,
				},
				container(0),
			],
		],
	] as [string, boolean, StructureSpec[]][])(
		"%s → withdrawable %s",
		(_label, expected, specs) => {
			const structures = specs.map(makeStructure);
			installScreepsGlobals(
				makeWorld({
					time: 100,
					// The spawn holds 300 energy: not a withdrawable type, so it never counts
					rooms: [makeRoom({ name: "W1N1", sources: 2 })],
					creeps: [
						makeCreep({
							name: "b1",
							x: 27,
							y: 27,
							store: {},
							memory: { role: "worker", targetTask: "building" },
						}),
					],
					objects: [makeConstructionSite({ x: 28, y: 28 }), ...structures],
				}),
			);

			WorkerCreep.fromCreep(Game.creeps.b1).tick();

			const withdrawable = hasWithdrawableEnergy(
				Game.rooms.W1N1.find(FIND_STRUCTURES),
			);
			const withdraws = currentGlobals().intents.filter(
				(i) => i.name === "withdraw",
			);
			expect(withdrawable).toBe(expected);
			expect(withdraws.length > 0).toBe(withdrawable);
			const memory = Memory.creeps.b1 as Record<string, unknown>;
			if (withdrawable) {
				// The one stocked structure is the one withdrawn from, for energy
				const stocked = structures.filter(
					(s) => (s.store as Record<string, number>).energy > 0,
				);
				expect(stocked).toHaveLength(1);
				expect(withdraws).toHaveLength(1);
				expect(withdraws[0].id).toBe("creep-b1");
				expect((withdraws[0].args[0] as { id?: string } | undefined)?.id).toBe(
					stocked[0].id,
				);
				expect(withdraws[0].args[1]).toBe(RESOURCE_ENERGY);
				expect(memory.currentTask).toBe("building");
			} else {
				expect(withdraws).toHaveLength(0);
				expect(memory.currentTask).toBe("harvesting");
				expect(memory.targetSource).toMatch(/^W1N1-source-/);
			}
		},
	);
});

describe("isWithdrawableStore", () => {
	it.each([
		// [label, expected, resource, structure]
		[
			"storage with energy",
			true,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_STORAGE,
				x: 20,
				y: 30,
				store: { energy: 100 },
				storeCapacity: 1_000_000,
			},
		],
		[
			"storage with no energy",
			false,
			RESOURCE_ENERGY,
			{ type: STRUCTURE_STORAGE, x: 20, y: 30, storeCapacity: 1_000_000 },
		],
		[
			"container with energy",
			true,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_CONTAINER,
				x: 24,
				y: 27,
				store: { energy: 1 },
				storeCapacity: 2000,
			},
		],
		[
			"container holding energy 0",
			false,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_CONTAINER,
				x: 24,
				y: 27,
				store: { energy: 0 },
				storeCapacity: 2000,
			},
		],
		[
			"container holding only hydrogen, asked for energy",
			false,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_CONTAINER,
				x: 24,
				y: 27,
				store: { [RESOURCE_HYDROGEN]: 20 },
				storeCapacity: 2000,
			},
		],
		[
			"container holding only hydrogen, asked for hydrogen",
			true,
			RESOURCE_HYDROGEN,
			{
				type: STRUCTURE_CONTAINER,
				x: 24,
				y: 27,
				store: { [RESOURCE_HYDROGEN]: 20 },
				storeCapacity: 2000,
			},
		],
		[
			"link with energy",
			true,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_LINK,
				x: 30,
				y: 30,
				store: { energy: 10 },
				storeCapacityResource: { energy: 800 },
			},
		],
		[
			"empty link",
			false,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_LINK,
				x: 30,
				y: 30,
				storeCapacityResource: { energy: 800 },
			},
		],
		[
			"extension with energy",
			false,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_EXTENSION,
				x: 22,
				y: 22,
				store: { energy: 50 },
				storeCapacityResource: { energy: 50 },
			},
		],
		[
			"tower with energy",
			false,
			RESOURCE_ENERGY,
			{
				type: STRUCTURE_TOWER,
				x: 22,
				y: 24,
				store: { energy: 500 },
				storeCapacityResource: { energy: 1000 },
			},
		],
	] as [string, boolean, ResourceConstant, StructureSpec][])(
		"%s → %s for %s",
		(_label, expected, resource, spec) => {
			const record = makeStructure(spec);
			installScreepsGlobals(makeWorld({ objects: [record] }));
			expect(isWithdrawableStore(structureById(record.id), resource)).toBe(
				expected,
			);
		},
	);

	it("rejects a spawn holding energy", () => {
		installScreepsGlobals(makeWorld({ rooms: [makeRoom({ name: "W1N1" })] }));
		const spawn = Game.spawns.Spawn1;
		expect(spawn.store[RESOURCE_ENERGY]).toBeGreaterThan(0);
		expect(isWithdrawableStore(spawn, RESOURCE_ENERGY)).toBe(false);
	});
});

describe("hasWithdrawableEnergy", () => {
	it("is false for no structures", () => {
		expect(hasWithdrawableEnergy([])).toBe(false);
	});

	it("is true when any one structure is withdrawable", () => {
		const empty = makeStructure({
			type: STRUCTURE_CONTAINER,
			x: 24,
			y: 27,
			store: { energy: 0 },
			storeCapacity: 2000,
		});
		const stocked = makeStructure({
			type: STRUCTURE_CONTAINER,
			x: 26,
			y: 27,
			store: { energy: 5 },
			storeCapacity: 2000,
		});
		installScreepsGlobals(makeWorld({ objects: [empty, stocked] }));
		expect(hasWithdrawableEnergy([structureById(empty.id)])).toBe(false);
		expect(
			hasWithdrawableEnergy([
				structureById(empty.id),
				structureById(stocked.id),
			]),
		).toBe(true);
	});
});
