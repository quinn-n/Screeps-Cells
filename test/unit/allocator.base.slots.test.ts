/**
 * AC11 characterization: BaseAllocator.getHarvestingSlots must keep its HEAD behaviour while the
 * obstacle test moves into src/room.slots.ts. Written and run green against the unmodified
 * src/allocator.base.ts first. Pinned behaviour: box clamped to 0..49 (an x=0 plain tile counts),
 * the source tile itself excluded, walls and obstacle structures excluded, ramparts blocked only
 * when neither mine nor public, and neighbouring sources/minerals NOT excluded.
 */
import { describe, expect, it } from "vitest";
import BaseAllocator from "../../src/allocator.base";
import {
	makeMineral,
	makeRoom,
	makeStructure,
	makeWorld,
	terrainGrid,
} from "../setup/fixtures";
import { installScreepsGlobals } from "../setup/install-globals";
import type { ObjectRecord } from "../setup/screeps-globals";

const HOSTILE = "u-hostile";

interface SlotCase {
	name: string;
	source: { x: number; y: number };
	terrain?: Record<string, string>;
	/** Extra sources beyond the one under test (index 1+). */
	extraSources?: { x: number; y: number }[];
	objects?: () => ObjectRecord[];
	expected: number;
}

const cases: SlotCase[] = [
	{ name: "open source", source: { x: 10, y: 10 }, expected: 8 },
	{
		// Box x 0..2, y 9..11: the x=0 tiles are plain here, and the 0..49 clamp counts them.
		name: "x=0 clamp counts plain edge tiles",
		source: { x: 1, y: 10 },
		terrain: { "0,9": ".", "0,10": ".", "0,11": "." },
		expected: 8,
	},
	{
		name: "fully walled ring",
		source: { x: 10, y: 10 },
		terrain: {
			"9,9": "#",
			"10,9": "#",
			"11,9": "#",
			"9,10": "#",
			"11,10": "#",
			"9,11": "#",
			"10,11": "#",
			"11,11": "#",
		},
		expected: 0,
	},
	{
		name: "swamp counts",
		source: { x: 10, y: 10 },
		terrain: { "9,9": "~", "11,11": "~" },
		expected: 8,
	},
	{
		name: "adjacent spawn blocks one tile",
		source: { x: 10, y: 10 },
		objects: () => [makeStructure({ type: STRUCTURE_SPAWN, x: 11, y: 11 })],
		expected: 7,
	},
	{
		name: "constructedWall blocks one tile",
		source: { x: 10, y: 10 },
		objects: () => [makeStructure({ type: STRUCTURE_WALL, x: 9, y: 11 })],
		expected: 7,
	},
	{
		name: "hostile ramparts: non-public blocks, public counts",
		source: { x: 10, y: 10 },
		objects: () => [
			makeStructure({
				type: STRUCTURE_RAMPART,
				x: 9,
				y: 9,
				user: HOSTILE,
				isPublic: false,
			}),
			makeStructure({
				type: STRUCTURE_RAMPART,
				x: 11,
				y: 9,
				user: HOSTILE,
				isPublic: true,
			}),
		],
		expected: 7,
	},
	{
		name: "own rampart, road and container count",
		source: { x: 10, y: 10 },
		objects: () => [
			makeStructure({ type: STRUCTURE_RAMPART, x: 9, y: 9 }),
			makeStructure({ type: STRUCTURE_ROAD, x: 10, y: 9 }),
			makeStructure({ type: STRUCTURE_CONTAINER, x: 11, y: 9 }),
		],
		expected: 8,
	},
	{
		name: "neighbouring mineral and source are not excluded",
		source: { x: 10, y: 10 },
		extraSources: [{ x: 11, y: 10 }],
		objects: () => [makeMineral({ x: 9, y: 10 })],
		expected: 8,
	},
	{
		name: "structures outside the box are ignored",
		source: { x: 10, y: 10 },
		objects: () => [
			makeStructure({ type: STRUCTURE_SPAWN, x: 12, y: 12 }),
			makeStructure({ type: STRUCTURE_WALL, x: 8, y: 10 }),
		],
		expected: 8,
	},
];

describe("BaseAllocator.getHarvestingSlots (AC11 characterization)", () => {
	it.each(cases)("$name → $expected", (c) => {
		const g = installScreepsGlobals(
			makeWorld({
				rooms: [
					makeRoom({
						sources: [c.source, ...(c.extraSources ?? [])],
						spawn: false,
						terrain: terrainGrid(c.terrain),
					}),
				],
				objects: c.objects?.() ?? [],
			}),
		);
		const source = Game.getObjectById("W1N1-source-0" as Id<Source>);
		expect(source).toBeInstanceOf(Source);
		if (source === null) {
			return;
		}
		const allocator = new BaseAllocator();
		const lookBefore = g.calls.lookForAtArea;
		const terrainBefore = g.calls.getTerrain;

		expect(allocator.getHarvestingSlots(source)).toBe(c.expected);
		// One area look and one terrain fetch per call, no more.
		expect(g.calls.lookForAtArea - lookBefore).toBe(1);
		expect(g.calls.getTerrain - terrainBefore).toBe(1);
	});
});
