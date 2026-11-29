/**
 * AC9: the upgrader cap over a long run of the real loop().
 *
 * runTicks doesn't simulate spawning, so this file steps the world itself: every successful
 * spawnCreep becomes a creep record that spawns for body.length × CREEP_SPAWN_TIME ticks and then
 * lives CREEP_LIFE_TIME ticks, the spawn is busy meanwhile, the spawn's cost comes out of the
 * room's energy, and energy refills by a fixed amount per tick. A large construction site keeps
 * constructors in demand, and the room starts with one constructor and a recorded collection time.
 *
 * Invariants, observed at the moment main's loop calls the upgrader allocator (main allocates
 * harvesters and constructors first, and those can retask workers within the tick):
 *   (i)   no upgrader is queued while the room is at or above its cap;
 *   (ii)  every upgrader that spawns was queued below the cap, and leaves the count ≤ that cap;
 *   (iii) the count only rises through such spawns; a spawn landing on a tick that is already at
 *         the cap (the accepted queued-before-the-cap-dropped case) is counted, not hidden;
 *   (iv)  the run has refill phases, cap-limited ticks and upgrader spawns, so (i)-(iii) bite.
 */
import { describe, expect, it, vi } from "vitest";
import UpgraderAllocator from "../../src/allocator.upgrader";
import { loop } from "../../src/main";
import type { BaseRoom } from "../../src/room";
import {
	makeConstructionSite,
	makeCreep,
	makeRoom,
	makeWorld,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
} from "../setup/install-globals";
import { commitMemory } from "../setup/screeps-globals";

const TICKS = 1600;
const ROOM = "W1N1";
/** Energy the room regains per tick, up to its capacity. */
const REFILL_PER_TICK = 10;

interface SimCreep {
	name: string;
	body: string[];
	/** First tick the creep is no longer spawning. */
	activeAt: number;
	/** First tick the creep is gone. */
	diesAt: number;
}

interface Observation {
	count: number;
	cap: number;
	queueBlocked: boolean;
	queuedUpgrader: string | undefined;
}

/** Upgraders in the room, counted independently of the allocator's own helper. */
function countUpgraders(): number {
	return Object.values(Game.creeps).filter((creep) => {
		if (!creep.id) {
			return false;
		}
		const memory = creep.memory as { role?: string; targetTask?: string };
		return (
			memory.role === "worker" &&
			memory.targetTask === "upgrading" &&
			creep.room.name === ROOM
		);
	}).length;
}

function upgraderNames(room: BaseRoom): Set<string> {
	return new Set(
		room.memory.spawnQueue
			.filter((entry) => entry.opts.memory?.targetTask === "upgrading")
			.map((entry) => entry.name),
	);
}

describe("AC9: the upgrader count never rises while at the cap", () => {
	it(`${TICKS} ticks of loop() with spawning, refilling and a constructor`, {
		timeout: 60_000,
	}, () => {
		const capacity = 300;
		const bodyCost: Record<string, number> = BODYPART_COST;
		let energy = capacity;
		let spawnBusyUntil = 0;
		let spawningName = "";
		let creeps: SimCreep[] = [
			{ name: "h0", body: ["work", "carry", "move"], activeAt: 0, diesAt: 400 },
			{ name: "h1", body: ["work", "carry", "move"], activeAt: 0, diesAt: 700 },
			{ name: "u0", body: ["work", "carry", "move"], activeAt: 0, diesAt: 250 },
			{ name: "c0", body: ["work", "carry", "move"], activeAt: 0, diesAt: 900 },
		];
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
				c0: { role: "worker", targetTask: "building" },
			},
			allocator: { _collectionTimes: { [ROOM]: [60] } },
		});
		const site = makeConstructionSite({
			x: 30,
			y: 30,
			structureType: "extension",
			progressTotal: 10_000_000,
		});

		// Observe the room at the moment the loop runs the upgrader allocator
		let observation: Observation | undefined;
		const original = UpgraderAllocator.prototype.allocateCreeps;
		vi.spyOn(UpgraderAllocator.prototype, "allocateCreeps").mockImplementation(
			function (this: UpgraderAllocator, room) {
				const before = upgraderNames(room);
				const count = countUpgraders();
				const cap = this.getUpgraderCap(Game.rooms[room.name]);
				const queueBlocked = room.hasRoleInSpawnQueue("worker");
				original.call(this, room);
				const added = [...upgraderNames(room)].filter(
					(name) => !before.has(name),
				);
				expect(added.length).toBeLessThanOrEqual(1);
				observation = {
					count,
					cap,
					queueBlocked,
					queuedUpgrader: added[0],
				};
			},
		);

		/** Upgraders queued below the cap and not yet spawned, by name. */
		const pending = new Map<string, { cap: number; tick: number }>();
		/** Caps the count must respect at the start of the next tick, after a spawn. */
		let capsAfterSpawn: number[] = [];
		let previous: { count: number; atCap: boolean } | undefined;
		let upgraderSpawnsLastTick = 0;
		const stats = {
			refillTicks: 0,
			capLimitedTicks: 0,
			caseBCapLimitedTicks: 0,
			upgradersQueued: 0,
			upgraderSpawns: 0,
			lateSpawns: 0,
			otherSpawns: 0,
		};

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
							spawning: t < creep.activeAt,
							ticksToLive: creep.diesAt - t,
						}),
					),
					objects: [site],
					memory,
				}),
				{ tickOnly: true },
			);
			if (energy < capacity) {
				stats.refillTicks++;
			}

			// (ii) and (iii): the count at the start of this tick
			const count = countUpgraders();
			for (const capAtQueue of capsAfterSpawn) {
				expect(count, `tick ${t}: count after a spawn`).toBeLessThanOrEqual(
					capAtQueue,
				);
			}
			capsAfterSpawn = [];
			if (previous !== undefined && count > previous.count) {
				expect(
					count - previous.count,
					`tick ${t}: the count rose without an upgrader spawn`,
				).toBeLessThanOrEqual(upgraderSpawnsLastTick);
				if (previous.atCap) {
					stats.lateSpawns++;
				}
			}

			observation = undefined;
			loop();
			// TS narrows `observation` to undefined here; loop() assigns it through the spy
			const seen = observation as Observation | undefined;
			expect(seen, `tick ${t}: the upgrader allocator ran`).toBeDefined();
			if (seen === undefined) {
				return;
			}
			const atCap = seen.count >= 1 && seen.count >= seen.cap;
			if (atCap && !seen.queueBlocked) {
				stats.capLimitedTicks++;
				if (seen.cap >= 2) {
					stats.caseBCapLimitedTicks++;
				}
			}
			// (i)
			if (seen.queuedUpgrader !== undefined) {
				expect(
					seen.count,
					`tick ${t}: upgrader queued at count ${seen.count}, cap ${seen.cap}`,
				).toBeLessThan(seen.cap);
				pending.set(seen.queuedUpgrader, { cap: seen.cap, tick: t });
				stats.upgradersQueued++;
			}

			// Turn this tick's successful spawns into creeps
			upgraderSpawnsLastTick = 0;
			for (const intent of currentGlobals().intents) {
				if (intent.name !== "spawnCreep") {
					continue;
				}
				const [body, name, options] = intent.args as [
					string[],
					string,
					{ memory?: { targetTask?: string } },
				];
				const spawnTime = body.length * CREEP_SPAWN_TIME;
				creeps.push({
					name,
					body,
					activeAt: t + 1 + spawnTime,
					diesAt: t + 1 + spawnTime + CREEP_LIFE_TIME,
				});
				spawnBusyUntil = t + 1 + spawnTime;
				spawningName = name;
				energy -= body.reduce((sum, part) => sum + bodyCost[part], 0);
				if (options.memory?.targetTask === "upgrading") {
					// (ii): only entries queued below the cap ever spawn
					const queued = pending.get(name);
					expect(
						queued,
						`tick ${t}: upgrader ${name} spawned without being queued below the cap`,
					).toBeDefined();
					if (queued !== undefined) {
						capsAfterSpawn.push(queued.cap);
					}
					pending.delete(name);
					upgraderSpawnsLastTick++;
					stats.upgraderSpawns++;
				} else {
					stats.otherSpawns++;
				}
			}
			expect(energy, `tick ${t}`).toBeGreaterThanOrEqual(0);
			energy = Math.min(capacity, energy + REFILL_PER_TICK);
			previous = { count, atCap };
			memory = commitMemory(Memory);
		}

		// (iv): the run exercised refilling, the cap and spawning
		expect(stats.refillTicks).toBeGreaterThan(0);
		expect(stats.capLimitedTicks).toBeGreaterThan(0);
		expect(stats.caseBCapLimitedTicks).toBeGreaterThan(0);
		expect(stats.upgradersQueued).toBeGreaterThan(0);
		expect(stats.upgraderSpawns).toBeGreaterThan(0);
		expect(stats.otherSpawns).toBeGreaterThan(0);
		// Late spawns are the accepted approximation; each one is still an upgrader spawn
		expect(stats.lateSpawns).toBeLessThanOrEqual(stats.upgraderSpawns);
	});
});
