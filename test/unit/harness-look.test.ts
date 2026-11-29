/**
 * Fidelity of the harness's Room.lookForAtArea stub (test/setup/screeps-globals.ts), which the
 * bot's harvesting-slot count calls with LOOK_STRUCTURES and asArray=true.
 */
import { describe, expect, it } from "vitest";
import { makeRoom, makeWorld } from "../setup/fixtures";
import { installScreepsGlobals } from "../setup/install-globals";

describe("Room.lookForAtArea (asArray)", () => {
	it("returns { x, y, structure } for structures inside the inclusive bounds only", () => {
		const g = installScreepsGlobals(
			makeWorld({ rooms: [makeRoom({ spawn: { x: 25, y: 25 } })] }),
		);
		const room = Game.rooms.W1N1;
		const hits = room.lookForAtArea(LOOK_STRUCTURES, 24, 24, 25, 25, true);
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ x: 25, y: 25 });
		expect(hits[0].structure).toBeInstanceOf(StructureSpawn);
		expect(hits[0].structure).toBe(Game.spawns.Spawn1);
		expect(room.lookForAtArea(LOOK_STRUCTURES, 9, 9, 11, 11, true)).toEqual([]);
		expect(g.calls.lookForAtArea).toBe(2);
	});

	it("keys each entry by the look type", () => {
		installScreepsGlobals(makeWorld({ rooms: [makeRoom({ sources: 1 })] }));
		const hits = Game.rooms.W1N1.lookForAtArea(
			LOOK_SOURCES,
			10,
			10,
			10,
			10,
			true,
		);
		expect(hits).toHaveLength(1);
		expect(hits[0].source).toBeInstanceOf(Source);
	});

	it("throws on the unmodeled nested (asArray=false) form", () => {
		installScreepsGlobals(makeWorld());
		expect(() =>
			Game.rooms.W1N1.lookForAtArea(LOOK_STRUCTURES, 0, 0, 49, 49),
		).toThrow(/not modeled/);
	});
});
