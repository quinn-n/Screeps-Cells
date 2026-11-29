/**
 * AC11: the repairer count over a long run of the real loop().
 *
 * runTicks doesn't simulate spawning, so this file steps the world itself (the same model as
 * allocator.upgrader.loop.test.ts): every successful spawnCreep becomes a creep record that spawns
 * for body.length × CREEP_SPAWN_TIME ticks and then lives CREEP_LIFE_TIME ticks, the spawn is busy
 * meanwhile, the spawn's cost comes out of the room's energy, and the room's energy refills by a
 * fixed amount per tick. The room holds damagedWorld's four damaged structures every tick with
 * static hits, so the repair backlog never drops below 50,000 hits. Creep stores aren't simulated:
 * repairers hold a full store except on a fixed, per-creep cadence of empty ticks (see storeFor),
 * so both the repair and the refill path run. The run starts with two harvesters and an upgrader
 * and no repairer.
 *
 * Invariants, observed after every loop():
 *   (i)   repairers live or spawning (Game.creeps by name, the id-less spawn-tick stub included,
 *         whose Memory.creeps entry has targetTask "repairing") plus queued "repairing" spawn
 *         entries never exceed MAX_REPAIRERS_PER_ROOM;
 *   (ii)  at most one "repairing" entry is ever queued;
 *   (iii) a non-spawning repairer exists by tick 300;
 *   (iv)  loop() never throws, and at least one repairer was spawned or pulled from parked workers;
 *   (v)   an emptied active repairer refills (no repair intent) and stays a repairer, then repairs
 *         again once full.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	damagedWorld,
	makeCreep,
	makeRoom,
	makeWorld,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
} from "../setup/install-globals";
import { commitMemory, type ObjectRecord } from "../setup/screeps-globals";

const TICKS = 1600;
const ROOM = "W1N1";
/** Energy the room regains per tick, up to its capacity. */
const REFILL_PER_TICK = 10;
/** AC11: a repairer is active (spawned and not spawning) by this tick. */
const FIRST_REPAIRER_BY = 300;
/** AC11: the damaged structures keep at least this many hits of repair work. */
const MIN_BACKLOG_HITS = 50_000;
/** The design's per-room repairer cap (live plus queued), pinned so the bot's constant can't drift. */
const DESIGN_CAP = 2;
/** A repairer's store is empty for EMPTY_TICKS of every EMPTY_PERIOD ticks, offset per creep. */
const EMPTY_PERIOD = 50;
const EMPTY_TICKS = 5;

interface SimCreep {
	name: string;
	body: string[];
	/** First tick the creep is no longer spawning. */
	activeAt: number;
	/** First tick the creep is gone. */
	diesAt: number;
	/** Stable per-creep offset (creation order) for the empty-store cadence. */
	phase: number;
}

/** The part of a spawn queue entry this test reads, straight from Memory. */
interface QueuedEntry {
	opts?: { memory?: { targetTask?: string } };
}

let loop: () => void;
let repair: typeof import("../../src/room.repair");

beforeEach(async () => {
	// room.repair keeps a per-tick heap memo; every test starts from a fresh module graph
	vi.resetModules();
	({ loop } = await import("../../src/main"));
	repair = await import("../../src/room.repair");
});

afterEach(() => {
	vi.restoreAllMocks();
});

function targetTaskOf(name: string): string | undefined {
	const memory = Memory.creeps[name] as { targetTask?: string } | undefined;
	return memory?.targetTask;
}

/** Names in Game.creeps (live, spawning or the id-less stub) whose memory says "repairing". */
function repairerNames(): string[] {
	return Object.keys(Game.creeps).filter(
		(name) => targetTaskOf(name) === "repairing",
	);
}

/** Repairers that exist and are not spawning (read by name: the stub's accessors throw). */
function activeRepairerCount(): number {
	return repairerNames().filter((name) => {
		const creep = Game.creeps[name];
		return Boolean(creep.id) && !creep.spawning;
	}).length;
}

function queuedRepairers(): number {
	const rooms = Memory.rooms as
		| Record<string, { spawnQueue?: QueuedEntry[] }>
		| undefined;
	const queue = rooms?.[ROOM]?.spawnQueue ?? [];
	return queue.filter((entry) => entry.opts?.memory?.targetTask === "repairing")
		.length;
}

/** Whether `creep` is on an empty-store tick of its cadence. */
function isEmptyTick(creep: SimCreep, t: number): boolean {
	return (t + creep.phase) % EMPTY_PERIOD < EMPTY_TICKS;
}

/** A creep's targetTask in a committed Memory snapshot (last tick's, before this tick's loop). */
function committedTaskOf(
	memory: Record<string, unknown>,
	name: string,
): string | undefined {
	const creepsMemory = memory.creeps as
		| Record<string, { targetTask?: string }>
		| undefined;
	return creepsMemory?.[name]?.targetTask;
}

/**
 * Creep stores aren't simulated, so a creep would stay empty forever. Repairers (by last tick's
 * committed memory) are modelled as full, except on their empty ticks (isEmptyTick), so the
 * repairing branch issues repair intents and also takes its refill path during the run.
 */
function storeFor(
	creep: SimCreep,
	t: number,
	memory: Record<string, unknown>,
): Record<string, number> {
	if (
		committedTaskOf(memory, creep.name) !== "repairing" ||
		isEmptyTick(creep, t)
	) {
		return {};
	}
	const carry = creep.body.filter((part) => part === CARRY).length;
	return { [RESOURCE_ENERGY]: carry * CARRY_CAPACITY };
}

/** damagedWorld's damaged structures (container, road, rampart, wall), unchanged every tick. */
function damagedStructures(): ObjectRecord[] {
	const types: string[] = [
		STRUCTURE_CONTAINER,
		STRUCTURE_ROAD,
		STRUCTURE_RAMPART,
		STRUCTURE_WALL,
	];
	// makeWorld always fills objects; the WorldFixture type leaves it optional
	const objects = damagedWorld(1).objects ?? [];
	return objects.filter((object) => types.includes(String(object.type)));
}

describe("AC11: repairers stay within the cap over a long run", () => {
	it(`${TICKS} ticks of loop() with spawning, refilling and a static backlog`, {
		timeout: 60_000,
	}, () => {
		const capacity = 300;
		const bodyCost: Record<string, number> = BODYPART_COST;
		const structures = damagedStructures();
		expect(structures).toHaveLength(4);
		let energy = capacity;
		let spawnBusyUntil = 0;
		let spawningName = "";
		const body = ["work", "carry", "move"];
		let creeps: SimCreep[] = [
			{ name: "h0", body, activeAt: 0, diesAt: 400, phase: 0 },
			{ name: "h1", body, activeAt: 0, diesAt: 700, phase: 1 },
			{ name: "u0", body, activeAt: 0, diesAt: 250, phase: 2 },
		];
		let nextPhase = creeps.length;
		let memory: Record<string, unknown> = commitMemory({
			creeps: {
				h0: {
					role: "worker",
					targetTask: "harvesting",
					targetSource: `${ROOM}-source-0`,
				},
				h1: {
					role: "worker",
					targetTask: "harvesting",
					targetSource: `${ROOM}-source-1`,
				},
				u0: { role: "worker", targetTask: "upgrading" },
			},
			allocator: {
				_sourceDepositTimes: {},
				_collectionTimes: { [ROOM]: [60] },
			},
		});

		/** Repairer names spawned by this run (spawnCreep intents with targetTask "repairing"). */
		const spawnedRepairers = new Set<string>();
		/** Every name ever seen as a repairer after a tick. */
		const seenRepairers = new Set<string>();
		const stats = {
			firstActiveRepairerTick: undefined as number | undefined,
			maxLiveOrSpawningPlusQueued: 0,
			maxQueued: 0,
			repairersSpawned: 0,
			repairersPulled: 0,
			repairIntents: 0,
			roomRefillTicks: 0,
			otherSpawns: 0,
			/** Ticks an emptied active repairer issued no repair and stayed "repairing". */
			repairerRefillTicks: 0,
			/** Repair intents from a repairer after one of its refill ticks. */
			repairsAfterRefill: 0,
		};
		/** Repairers that have had a refill tick. */
		const refilledRepairers = new Set<string>();

		for (let t = 1; t <= TICKS; t++) {
			creeps = creeps.filter((creep) => creep.diesAt > t);
			const busy = t < spawnBusyUntil;
			installScreepsGlobals(
				makeWorld({
					time: t,
					rooms: [
						makeRoom({
							name: ROOM,
							controllerLevel: 2,
							energyAvailable: energy,
							energyCapacityAvailable: capacity,
							spawn: {
								spawning: busy
									? {
											name: spawningName,
											needTime: 9,
											remainingTime: spawnBusyUntil - t,
										}
									: null,
							},
						}),
					],
					creeps: creeps.map((creep) =>
						makeCreep({
							name: creep.name,
							body: creep.body,
							store: storeFor(creep, t, memory),
							spawning: t < creep.activeAt,
							ticksToLive: creep.diesAt - t,
						}),
					),
					objects: structures,
					memory,
				}),
				{ tickOnly: true },
			);
			if (energy < capacity) {
				stats.roomRefillTicks++;
			}

			// Active repairers whose store this tick is empty (by last tick's committed memory)
			const emptiedRepairers = creeps
				.filter(
					(creep) =>
						t >= creep.activeAt &&
						isEmptyTick(creep, t) &&
						committedTaskOf(memory, creep.name) === "repairing",
				)
				.map((creep) => creep.name);

			expect(() => loop(), `tick ${t}: loop()`).not.toThrow();

			// The backlog is static: the fixture's hits never change
			expect(
				repair.repairWorkRemaining(Game.rooms[ROOM], []),
				`tick ${t}: backlog`,
			).toBeGreaterThanOrEqual(MIN_BACKLOG_HITS * REPAIR_COST);

			// (i) and (ii)
			const names = repairerNames();
			const queued = queuedRepairers();
			expect(
				names.length + queued,
				`tick ${t}: repairers ${names.join(",")} + ${queued} queued`,
			).toBeLessThanOrEqual(DESIGN_CAP);
			expect(queued, `tick ${t}: queued repairers`).toBeLessThanOrEqual(1);
			stats.maxLiveOrSpawningPlusQueued = Math.max(
				stats.maxLiveOrSpawningPlusQueued,
				names.length + queued,
			);
			stats.maxQueued = Math.max(stats.maxQueued, queued);
			if (
				stats.firstActiveRepairerTick === undefined &&
				activeRepairerCount() > 0
			) {
				stats.firstActiveRepairerTick = t;
			}

			// (v): an emptied repairer refills instead of repairing and keeps its task
			const intents = currentGlobals().intents;
			const repairedBy = new Set(
				intents
					.filter((intent) => intent.name === "repair")
					.map((intent) => intent.id),
			);
			for (const name of emptiedRepairers) {
				if (
					!repairedBy.has(Game.creeps[name].id) &&
					targetTaskOf(name) === "repairing"
				) {
					stats.repairerRefillTicks++;
					refilledRepairers.add(name);
				}
			}
			for (const name of refilledRepairers) {
				const id = Game.creeps[name]?.id;
				if (id !== undefined && repairedBy.has(id)) {
					stats.repairsAfterRefill++;
				}
			}

			// Turn this tick's successful spawns into creeps
			for (const intent of intents) {
				if (intent.name === "repair") {
					stats.repairIntents++;
				}
				if (intent.name !== "spawnCreep") {
					continue;
				}
				const [spawnBody, name, options] = intent.args as [
					string[],
					string,
					{ memory?: { targetTask?: string } },
				];
				const spawnTime = spawnBody.length * CREEP_SPAWN_TIME;
				creeps.push({
					name,
					body: spawnBody,
					activeAt: t + 1 + spawnTime,
					diesAt: t + 1 + spawnTime + CREEP_LIFE_TIME,
					phase: nextPhase++,
				});
				spawnBusyUntil = t + 1 + spawnTime;
				spawningName = name;
				energy -= spawnBody.reduce((sum, part) => sum + bodyCost[part], 0);
				if (options.memory?.targetTask === "repairing") {
					spawnedRepairers.add(name);
					stats.repairersSpawned++;
				} else {
					stats.otherSpawns++;
				}
			}
			// A name that turns "repairing" without a repairing spawn was pulled from parked workers
			for (const name of names) {
				if (!seenRepairers.has(name)) {
					seenRepairers.add(name);
					if (!spawnedRepairers.has(name)) {
						stats.repairersPulled++;
					}
				}
			}
			expect(energy, `tick ${t}`).toBeGreaterThanOrEqual(0);
			energy = Math.min(capacity, energy + REFILL_PER_TICK);
			memory = commitMemory(Memory);
		}

		// (iii)
		expect(stats.firstActiveRepairerTick).toBeDefined();
		expect(stats.firstActiveRepairerTick ?? Infinity).toBeLessThanOrEqual(
			FIRST_REPAIRER_BY,
		);
		// (iv)
		expect(stats.repairersSpawned + stats.repairersPulled).toBeGreaterThan(0);
		// (v)
		expect(stats.repairerRefillTicks).toBeGreaterThan(0);
		expect(stats.repairsAfterRefill).toBeGreaterThan(0);
		// The bot's cap is the design's, and the run exercised the bounds, so (i) and (ii) bite:
		// the cap and the single queued entry were both reached, alongside room-energy refills,
		// other roles' spawns and real repair work
		expect(repair.MAX_REPAIRERS_PER_ROOM).toBe(DESIGN_CAP);
		expect(stats.maxLiveOrSpawningPlusQueued).toBe(DESIGN_CAP);
		expect(stats.maxQueued).toBe(1);
		expect(stats.repairIntents).toBeGreaterThan(0);
		expect(stats.roomRefillTicks).toBeGreaterThan(0);
		expect(stats.otherSpawns).toBeGreaterThan(0);
	});
});
