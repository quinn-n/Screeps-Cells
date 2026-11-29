/**
 * Fidelity of the harness's structure-family stubs (test/setup/screeps-globals.ts) and the fixture
 * builders that make them (test/setup/fixtures.ts): ramparts, walls, roads, minerals and
 * construction sites hydrate as real classes, find/look include and exclude them like the engine,
 * and `installScreepsGlobals(..., { tickOnly })` swaps only the per-tick globals. Ends with a probe
 * that runs the real loop() over a populated world. Also the damaged-structure fixtures
 * (makeStructure's hitsMax, damagedWorld) checked against src/room.repair's policy.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loop } from "../../src/main";
import {
	DEFAULT_USER,
	damagedWorld,
	makeConstructionSite,
	makeCreep,
	makeMineral,
	makeRoom,
	makeStructure,
	makeWorld,
	populatedWorld,
	runTicks,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
	TICK_GLOBALS,
} from "../setup/install-globals";
import type { ObjectRecord, WorldFixture } from "../setup/screeps-globals";

const HOSTILE = "u-hostile";

function globalValue(name: string): unknown {
	return (globalThis as Record<string, unknown>)[name];
}

function recordFor(type: string, x: number, y: number): ObjectRecord {
	if (type === "mineral") {
		return makeMineral({ x, y });
	}
	if (type === "constructionSite") {
		return makeConstructionSite({ x, y });
	}
	return makeStructure({ type, x, y });
}

describe("structure-family classes", () => {
	it.each([
		// [record type, global class name, extends Structure, extends OwnedStructure]
		["rampart", "StructureRampart", true, true],
		["constructedWall", "StructureWall", true, false],
		["road", "StructureRoad", true, false],
		["mineral", "Mineral", false, false],
		["constructionSite", "ConstructionSite", false, false],
	] as const)(
		"'%s' hydrates as %s (Structure: %s, OwnedStructure: %s)",
		(type, className, isStructure, isOwned) => {
			const record = recordFor(type, 12, 13);
			installScreepsGlobals(makeWorld({ objects: [record] }));
			const Ctor = globalValue(className) as abstract new (
				...args: never[]
			) => object;
			expect(Ctor).toBe(currentGlobals().classes[className]);
			const object = Game.getObjectById(
				record.id as Id<Structure | Mineral | ConstructionSite>,
			);
			expect(object).toBeInstanceOf(Ctor);
			expect(object).toBeInstanceOf(RoomObject);
			expect(object instanceof Structure).toBe(isStructure);
			expect(object instanceof OwnedStructure).toBe(isOwned);
			expect(object?.pos).toMatchObject({ x: 12, y: 13, roomName: "W1N1" });
			expect(object?.room).toBe(Game.rooms.W1N1);
			// One instance per object per tick, like the engine's register
			expect(
				Game.getObjectById(
					record.id as Id<Structure | Mineral | ConstructionSite>,
				),
			).toBe(object);
		},
	);

	it("structures report their structureType; ramparts and roads their decay countdown", () => {
		const rampart = {
			...makeStructure({ type: STRUCTURE_RAMPART, x: 5, y: 5 }),
			nextDecayTime: 110,
		};
		const road = {
			...makeStructure({ type: STRUCTURE_ROAD, x: 6, y: 5 }),
			decayTime: 150,
		};
		const wall = makeStructure({ type: STRUCTURE_WALL, x: 7, y: 5 });
		installScreepsGlobals(
			makeWorld({ time: 100, objects: [rampart, road, wall] }),
		);
		const r = Game.getObjectById(rampart.id as Id<StructureRampart>);
		const o = Game.getObjectById(road.id as Id<StructureRoad>);
		const w = Game.getObjectById(wall.id as Id<StructureWall>);
		expect(r?.structureType).toBe(STRUCTURE_RAMPART);
		expect(o?.structureType).toBe(STRUCTURE_ROAD);
		expect(w?.structureType).toBe(STRUCTURE_WALL);
		expect(r?.ticksToDecay).toBe(10);
		expect(o?.ticksToDecay).toBe(50);
	});

	it("rampart ownership and isPublic follow the record (isPublic coerced like !!o.isPublic)", () => {
		const own = makeStructure({ type: STRUCTURE_RAMPART, x: 5, y: 5 });
		const hostilePublic = makeStructure({
			type: STRUCTURE_RAMPART,
			x: 6,
			y: 5,
			user: HOSTILE,
			isPublic: true,
		});
		const hostilePrivate = makeStructure({
			type: STRUCTURE_RAMPART,
			x: 7,
			y: 5,
			user: HOSTILE,
		});
		installScreepsGlobals(
			makeWorld({ objects: [own, hostilePublic, hostilePrivate] }),
		);
		const get = (r: ObjectRecord) =>
			Game.getObjectById(r.id as Id<StructureRampart>);
		expect(get(own)).toMatchObject({ my: true, isPublic: false });
		expect(get(own)?.owner).toEqual({ username: "cells" });
		expect(get(hostilePublic)).toMatchObject({ my: false, isPublic: true });
		expect(get(hostilePublic)?.owner).toEqual({ username: HOSTILE });
		expect(get(hostilePrivate)).toMatchObject({ my: false, isPublic: false });

		const room = Game.rooms.W1N1;
		const ids = (list: { id: string }[]) => list.map((s) => s.id).sort();
		expect(
			ids(
				room.find(FIND_MY_STRUCTURES, {
					filter: { structureType: STRUCTURE_RAMPART },
				}),
			),
		).toEqual([own.id]);
		expect(ids(room.find(FIND_HOSTILE_STRUCTURES))).toEqual(
			[hostilePublic.id, hostilePrivate.id].sort(),
		);
		expect(Object.keys(Game.structures)).toContain(own.id);
		expect(Object.keys(Game.structures)).not.toContain(hostilePublic.id);
	});
});

describe("find and look over the structure family", () => {
	function mixedWorld(): {
		world: WorldFixture;
		site: ObjectRecord;
		mineral: ObjectRecord;
	} {
		const site = makeConstructionSite({ x: 12, y: 12 });
		const mineral = makeMineral({ x: 13, y: 12 });
		const world = makeWorld({
			rooms: [makeRoom({ sources: 1 })],
			objects: [
				makeStructure({ type: STRUCTURE_RAMPART, x: 10, y: 12 }),
				makeStructure({ type: STRUCTURE_WALL, x: 11, y: 12 }),
				makeStructure({ type: STRUCTURE_ROAD, x: 11, y: 11 }),
				makeStructure({
					type: STRUCTURE_CONTAINER,
					x: 9,
					y: 11,
					store: { energy: 50 },
					storeCapacity: CONTAINER_CAPACITY,
				}),
				site,
				mineral,
			],
		});
		return { world, site, mineral };
	}

	it("FIND_STRUCTURES includes rampart, wall, road, container, spawn and controller; never sites or minerals", () => {
		const { world } = mixedWorld();
		installScreepsGlobals(world);
		const found = Game.rooms.W1N1.find(FIND_STRUCTURES);
		expect(found.map((s) => s.structureType).sort()).toEqual(
			[
				STRUCTURE_CONTAINER,
				STRUCTURE_CONTROLLER,
				STRUCTURE_RAMPART,
				STRUCTURE_ROAD,
				STRUCTURE_SPAWN,
				STRUCTURE_WALL,
			].sort(),
		);
		for (const s of found) {
			expect(s).toBeInstanceOf(Structure);
			expect(s).not.toBeInstanceOf(ConstructionSite);
			expect(s).not.toBeInstanceOf(Mineral);
		}
	});

	it("LOOK_STRUCTURES asArray entries are exactly { x, y, structure } (engine shape, no `type` field)", () => {
		const { world, site } = mixedWorld();
		installScreepsGlobals(world);
		const hits = Game.rooms.W1N1.lookForAtArea(
			LOOK_STRUCTURES,
			11,
			9,
			12,
			13,
			true,
		);
		expect(hits.map((h) => h.structure.structureType).sort()).toEqual(
			[
				STRUCTURE_CONTAINER,
				STRUCTURE_RAMPART,
				STRUCTURE_ROAD,
				STRUCTURE_WALL,
			].sort(),
		);
		for (const hit of hits) {
			expect(Object.keys(hit).sort()).toEqual(["structure", "x", "y"]);
			expect(hit.structure.pos).toMatchObject({ x: hit.x, y: hit.y });
		}
		const sites = Game.rooms.W1N1.lookForAtArea(
			LOOK_CONSTRUCTION_SITES,
			11,
			9,
			12,
			13,
			true,
		);
		expect(sites).toHaveLength(1);
		expect(Object.keys(sites[0]).sort()).toEqual([
			"constructionSite",
			"x",
			"y",
		]);
		expect(sites[0].constructionSite.id).toBe(site.id);
	});

	it("FIND_MY_CONSTRUCTION_SITES and Game.constructionSites hold only own sites; FIND_CONSTRUCTION_SITES all", () => {
		const own = makeConstructionSite({ x: 20, y: 20 });
		const hostile = makeConstructionSite({
			x: 21,
			y: 20,
			structureType: STRUCTURE_EXTENSION,
			progress: 10,
			user: HOSTILE,
		});
		installScreepsGlobals(makeWorld({ objects: [own, hostile] }));
		const room = Game.rooms.W1N1;
		const mine = room.find(FIND_MY_CONSTRUCTION_SITES);
		expect(mine.map((s) => s.id)).toEqual([own.id]);
		expect(mine[0]).toBeInstanceOf(ConstructionSite);
		expect(mine[0]).toMatchObject({
			my: true,
			structureType: STRUCTURE_ROAD,
			progress: 0,
			progressTotal: CONSTRUCTION_COST[STRUCTURE_ROAD],
		});
		expect(mine[0].owner).toEqual({ username: "cells" });
		expect(
			room
				.find(FIND_CONSTRUCTION_SITES)
				.map((s) => s.id)
				.sort(),
		).toEqual([own.id, hostile.id].sort());
		expect(Object.keys(Game.constructionSites)).toEqual([own.id]);
		expect(Game.constructionSites[own.id]).toBe(mine[0]);
		const theirs = Game.getObjectById(hostile.id as Id<ConstructionSite>);
		expect(theirs).toMatchObject({
			my: false,
			structureType: STRUCTURE_EXTENSION,
			progress: 10,
			progressTotal: CONSTRUCTION_COST[STRUCTURE_EXTENSION],
		});
		expect(theirs?.owner).toEqual({ username: HOSTILE });
	});

	it("FIND_MINERALS and LOOK_MINERALS hydrate the mineral with engine defaults from constants", () => {
		const { world, mineral } = mixedWorld();
		installScreepsGlobals(world);
		const minerals = Game.rooms.W1N1.find(FIND_MINERALS);
		expect(minerals).toHaveLength(1);
		expect(minerals[0]).toBeInstanceOf(Mineral);
		expect(minerals[0]).toMatchObject({
			id: mineral.id,
			mineralType: RESOURCE_HYDROGEN,
			density: DENSITY_MODERATE,
			mineralAmount: MINERAL_DENSITY[DENSITY_MODERATE],
		});
		expect(minerals[0].ticksToRegeneration).toBeUndefined();
		const looked = Game.rooms.W1N1.lookForAtArea(
			LOOK_MINERALS,
			12,
			13,
			12,
			13,
			true,
		);
		expect(looked).toHaveLength(1);
		expect(looked[0].mineral).toBe(minerals[0]);
	});
});

describe("fixture builders", () => {
	it.each([
		[STRUCTURE_ROAD, undefined],
		[STRUCTURE_WALL, undefined],
		[STRUCTURE_CONTAINER, undefined],
		[STRUCTURE_RAMPART, DEFAULT_USER],
		[STRUCTURE_SPAWN, DEFAULT_USER],
		[STRUCTURE_EXTENSION, DEFAULT_USER],
	])("makeStructure('%s') defaults the owner to %s", (type, user) => {
		const record = makeStructure({ type, x: 3, y: 4, room: "W2N2" });
		expect(record.id).toBe(`W2N2-${type}-3-4`);
		expect(record).toMatchObject({ type, room: "W2N2", x: 3, y: 4 });
		expect(record.user).toBe(user);
		expect("user" in record).toBe(user !== undefined);
	});

	it("makeStructure honours an explicit owner, including an explicit none", () => {
		const unowned = makeStructure({
			type: STRUCTURE_RAMPART,
			x: 5,
			y: 5,
			user: undefined,
		});
		expect("user" in unowned).toBe(false);
		installScreepsGlobals(makeWorld({ objects: [unowned] }));
		const rampart = Game.getObjectById(unowned.id as Id<StructureRampart>);
		expect(rampart?.my).toBe(false);
		expect(rampart?.owner).toBeUndefined();
	});

	it("makeRoom places the controller at `controller` (default 25,5) with the controllerLevel", () => {
		installScreepsGlobals(
			makeWorld({
				rooms: [
					makeRoom({
						name: "W1N1",
						controller: { x: 3, y: 46 },
						controllerLevel: 2,
					}),
					makeRoom({ name: "W2N1" }),
				],
			}),
		);
		const moved = Game.rooms.W1N1.controller;
		expect(moved?.pos).toMatchObject({ x: 3, y: 46, roomName: "W1N1" });
		expect(moved).toMatchObject({ level: 2, my: true });
		expect(Game.rooms.W2N1.controller?.pos).toMatchObject({ x: 25, y: 5 });
		expect(Game.rooms.W2N1.controller?.level).toBe(1);
	});

	it("container stores read 0 for absent resources; a creep without CARRY has null energy capacity", () => {
		const container = makeStructure({
			type: STRUCTURE_CONTAINER,
			x: 9,
			y: 9,
			store: { energy: 50 },
			storeCapacity: CONTAINER_CAPACITY,
		});
		installScreepsGlobals(
			makeWorld({
				objects: [container],
				creeps: [makeCreep({ name: "w", body: [WORK, MOVE] })],
			}),
		);
		const c = Game.getObjectById(container.id as Id<StructureContainer>);
		expect(c?.store[RESOURCE_ENERGY]).toBe(50);
		expect(c?.store[RESOURCE_HYDROGEN]).toBe(0);
		expect(c?.store.getCapacity(RESOURCE_ENERGY)).toBe(CONTAINER_CAPACITY);
		expect(Game.creeps.w.store.getCapacity(RESOURCE_ENERGY)).toBeNull();
	});
});

describe("damaged structures", () => {
	it("makeStructure keeps an explicit hitsMax apart from hits, and the stub reads both", () => {
		const record = makeStructure({
			type: STRUCTURE_ROAD,
			x: 5,
			y: 5,
			hits: 10,
			hitsMax: 100,
		});
		expect(record).toMatchObject({ hits: 10, hitsMax: 100 });
		installScreepsGlobals(makeWorld({ objects: [record] }));
		const road = Game.getObjectById(record.id as Id<StructureRoad>);
		expect(road?.hits).toBe(10);
		expect(road?.hitsMax).toBe(100);
	});

	it("makeStructure defaults hitsMax to hits (undamaged), and both to 1", () => {
		expect(
			makeStructure({ type: STRUCTURE_ROAD, x: 5, y: 5, hits: 7 }),
		).toMatchObject({ hits: 7, hitsMax: 7 });
		expect(makeStructure({ type: STRUCTURE_ROAD, x: 5, y: 5 })).toMatchObject({
			hits: 1,
			hitsMax: 1,
		});
	});
});

describe("damagedWorld", () => {
	type RoomRepairModule = typeof import("../../src/room.repair");
	let repair: RoomRepairModule;

	// room.repair memoizes per Game.time; a fresh module per test, like a global reset
	beforeEach(async () => {
		vi.resetModules();
		repair = await import("../../src/room.repair");
	});

	const FORTIFY =
		(2 * RAMPART_DECAY_AMOUNT * CREEP_LIFE_TIME) / RAMPART_DECAY_TIME;
	/** The four damaged structures, with the goal and band the repair policy should give each. */
	const damaged = () => [
		{
			id: "W1N1-container-24-27",
			type: STRUCTURE_CONTAINER,
			hits: CONTAINER_HITS / 2,
			hitsMax: CONTAINER_HITS,
			goal: CONTAINER_HITS,
			band: 1,
		},
		{
			id: "W1N1-road-30-30",
			type: STRUCTURE_ROAD,
			hits: ROAD_HITS / 2,
			hitsMax: ROAD_HITS,
			goal: ROAD_HITS,
			band: 1,
		},
		{
			id: "W1N1-rampart-26-27",
			type: STRUCTURE_RAMPART,
			hits: RAMPART_HITS,
			hitsMax: RAMPART_HITS_MAX[2],
			goal: Math.min(RAMPART_HITS_MAX[2], FORTIFY),
			band: 0,
		},
		{
			id: "W1N1-constructedWall-35-35",
			type: STRUCTURE_WALL,
			hits: WALL_HITS,
			hitsMax: WALL_HITS_MAX,
			goal: Math.min(WALL_HITS_MAX, FORTIFY),
			band: 2,
		},
	];
	const bodyCost = () =>
		repair.REPAIRER_SEGMENT.reduce((sum, part) => sum + BODYPART_COST[part], 0);

	it("exposes the four damaged structures with hits < hitsMax, from the constants", () => {
		installScreepsGlobals(damagedWorld(1));
		for (const expected of damaged()) {
			const s = Game.getObjectById(expected.id as Id<Structure>);
			expect(s, expected.id).toBeInstanceOf(Structure);
			expect(s).toMatchObject({
				structureType: expected.type,
				hits: expected.hits,
				hitsMax: expected.hitsMax,
			});
			expect(s?.hits).toBeLessThan(s?.hitsMax ?? 0);
		}
		const container = Game.getObjectById(
			"W1N1-container-24-27" as Id<StructureContainer>,
		);
		expect(container?.store[RESOURCE_ENERGY]).toBe(50);
		expect(container?.store.getCapacity(RESOURCE_ENERGY)).toBe(
			CONTAINER_CAPACITY,
		);
		expect(Game.rooms.W1N1.controller).toMatchObject({ level: 2, my: true });
	});

	it("seeds h1, h2, u1 and the repairer r1 (50 energy at 25,26) plus the allocator memory", () => {
		installScreepsGlobals(damagedWorld(3));
		expect(Game.time).toBe(3);
		expect(Object.keys(Game.creeps).sort()).toEqual(["h1", "h2", "r1", "u1"]);
		expect(Memory.creeps.h1).toMatchObject({
			role: "worker",
			targetTask: "harvesting",
			targetSource: "W1N1-source-0",
		});
		expect(Memory.creeps.h2).toMatchObject({
			targetTask: "harvesting",
			targetSource: "W1N1-source-1",
		});
		expect(Memory.creeps.u1).toMatchObject({ targetTask: "upgrading" });
		expect(Memory.creeps.r1).toEqual({
			role: "worker",
			targetTask: "repairing",
		});
		const r1 = Game.creeps.r1;
		expect(r1.pos).toMatchObject({ x: 25, y: 26, roomName: "W1N1" });
		expect(r1.store[RESOURCE_ENERGY]).toBe(50);
		expect((Memory as unknown as Record<string, unknown>).allocator).toEqual({
			_sourceDepositTimes: {},
			_collectionTimes: { W1N1: [60] },
		});
	});

	it("honours an explicit memory seed", () => {
		installScreepsGlobals(damagedWorld(1, { marker: 1 }));
		const root = Memory as unknown as Record<string, unknown>;
		expect(root.marker).toBe(1);
		expect("allocator" in root).toBe(false);
		expect(Memory.creeps.r1).toMatchObject({ targetTask: "repairing" });
	});

	it("all four are repair candidates in their bands; the backlog is >= 50,000 hits and its energy exceeds a repairer body", () => {
		installScreepsGlobals(damagedWorld(1));
		const room = Game.rooms.W1N1;
		const expected = damaged();
		const candidates = repair.getRepairCandidates(room);
		expect(
			candidates
				.map((c) => ({ id: c.id, band: c.band, goal: c.goal, hits: c.hits }))
				.sort((a, b) => a.id.localeCompare(b.id)),
		).toEqual(
			expected
				.map((e) => ({ id: e.id, band: e.band, goal: e.goal, hits: e.hits }))
				.sort((a, b) => a.id.localeCompare(b.id)),
		);

		const backlogHits = expected.reduce((sum, e) => sum + e.goal - e.hits, 0);
		expect(backlogHits).toBeGreaterThanOrEqual(50_000);
		expect(CONTAINER_HITS - CONTAINER_HITS / 2).toBeGreaterThanOrEqual(125_000);

		const work = repair.repairWorkRemaining(room, []);
		expect(work).toBeCloseTo(backlogHits * REPAIR_COST, 6);
		expect(work).toBeGreaterThan(bodyCost());
	});

	it("the spawn can afford a repairer body, so a spawn tick happens", () => {
		installScreepsGlobals(damagedWorld(1));
		const room = Game.rooms.W1N1;
		expect(room.energyAvailable).toBe(300);
		expect(room.energyCapacityAvailable).toBe(300);
		expect(room.energyAvailable).toBeGreaterThanOrEqual(bodyCost());
		expect(
			Game.spawns.Spawn1.spawnCreep(repair.REPAIRER_SEGMENT, "probe", {
				dryRun: true,
			}),
		).toBe(OK);
	});
});

describe("installScreepsGlobals tickOnly", () => {
	it("swaps only Game, Memory, RawMemory, PathFinder and console; classes and constants stay", () => {
		installScreepsGlobals(makeWorld({ time: 1 }));
		const before = {
			Game,
			Memory,
			RawMemory,
			PathFinder,
			Room: globalValue("Room"),
			Creep: globalValue("Creep"),
			_: globalValue("_"),
		};
		// A sentinel: if tickOnly re-stubbed constants it would overwrite this
		vi.stubGlobal("FIND_SOURCES", -1);

		const g = installScreepsGlobals(
			makeWorld({ time: 7, memory: { marker: 1 } }),
			{ tickOnly: true },
		);

		expect(TICK_GLOBALS).toEqual([
			"Game",
			"Memory",
			"RawMemory",
			"PathFinder",
			"console",
		]);
		expect(Game).toBe(g.Game);
		expect(Game).not.toBe(before.Game);
		expect(Game.time).toBe(7);
		expect(Memory).toBe(g.Memory);
		expect(Memory).not.toBe(before.Memory);
		expect((Memory as unknown as { marker: number }).marker).toBe(1);
		expect(RawMemory).toBe(g.RawMemory);
		expect(RawMemory).not.toBe(before.RawMemory);
		expect(PathFinder).toBe(g.PathFinder);
		expect(PathFinder).not.toBe(before.PathFinder);
		console.log("captured");
		expect(g.logs).toEqual([{ message: "captured", escape: true }]);

		expect(globalValue("Room")).toBe(before.Room);
		expect(globalValue("Room")).toBe(g.classes.Room);
		expect(globalValue("Creep")).toBe(before.Creep);
		expect(globalValue("_")).toBe(before._);
		expect(globalValue("FIND_SOURCES")).toBe(-1);
		// Same global: the registered rooms are built from the installed classes
		expect(Game.rooms.W1N1).toBeInstanceOf(globalValue("Room") as typeof Room);
	});

	it("refuses tickOnly combined with reset", () => {
		expect(() =>
			installScreepsGlobals(makeWorld(), { tickOnly: true, reset: true }),
		).toThrow(/can't be combined with reset/);
	});
});

describe("PROBE: loop() on the populated world", () => {
	it("runs 50 ticks without throwing; harvests, withdraws from the container, Memory stays small", () => {
		const world = populatedWorld(1);
		const containerId = "W1N1-container-24-27";
		// runTicks commits Memory through JSON between ticks, like the engine
		const reports = runTicks(50, loop, {
			world,
			install: (w) => installScreepsGlobals(w, { tickOnly: true }),
		});
		expect(reports).toHaveLength(50);
		expect(reports.map((r) => r.time)).toEqual(
			Array.from({ length: 50 }, (_unused, i) => i + 1),
		);
		const intents = reports.flatMap((r) => r.intents);
		expect(intents.some((i) => i.name === "harvest")).toBe(true);
		expect(
			intents.some(
				(i) =>
					i.name === "withdraw" &&
					(i.args[0] as { id?: string } | undefined)?.id === containerId,
			),
		).toBe(true);
		// A loose ceiling: dead-creep cleanup removes each tick's never-materialized spawn
		for (const report of reports) {
			expect(report.memoryBytes).toBeLessThan(64 * 1024);
		}
	});
});
