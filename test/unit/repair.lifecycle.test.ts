/**
 * Lifecycle tests for the repair feature, over the real loop():
 * - AC13: Memory after 200 ticks of damagedWorld round-trips through JSON, adds only
 *   Memory.creeps[*].targetRepairStructure (a string id of a real structure), matches a snapshot
 *   tripwire, stays within a byte budget, and a dead repairer's entry is gone the next tick;
 * - AC14: a fresh respawn (empty Memory, RCL 1, one full spawn, two sources) never repairs;
 * - AC15: a global reset keeps the repairer's stored target;
 * - backward tolerance: a repairer written without targetRepairStructure picks one up;
 * - AC12 (loop level): one FIND_STRUCTURES-derived candidate pass per room regardless of the
 *   repairer count, <= 2 intents per repairer per tick, and no repair log spam.
 *
 * Every test re-imports the bot after vi.resetModules(): src/room.repair memoizes candidates by
 * Game.time and tests reuse small times, so each test starts with a cold memo. Cost counters are
 * read as deltas around loop(), never as absolutes. runTicks rebuilds Game from the same world
 * every tick (spawned creeps never appear), so these worlds are static.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	damagedWorld,
	makeCreep,
	makeRoom,
	makeWorld,
	runTicks,
	type TickReport,
} from "../setup/fixtures";
import {
	currentGlobals,
	installScreepsGlobals,
} from "../setup/install-globals";
import {
	commitMemory,
	type Intent,
	type WorldFixture,
} from "../setup/screeps-globals";

let loop: () => void;

/** A fresh module graph (cold heap caches), like a new global. */
async function importLoop(): Promise<() => void> {
	vi.resetModules();
	return (await import("../../src/main")).loop;
}

beforeEach(async () => {
	loop = await importLoop();
});

afterEach(() => {
	vi.restoreAllMocks();
});

const ROOM = "W1N1";
const REPAIRING = "repairing";
/** AC13: most bytes the repair feature's Memory key may add (a room's full repairer complement). */
const MEMORY_GROWTH_BUDGET_BYTES = 200;

/** Next tick on the same global (beforeEach already did a full install). */
function installTick(world: WorldFixture) {
	return installScreepsGlobals(world, { tickOnly: true });
}

// ---------------------------------------------------------------------------------------------
// Memory key allowlist. Copied from test/smoke/load-order.test.ts, which is the source of truth
// (it isn't exported); keep the two in sync. PRE_FEATURE_CREEP_KEYS is the smoke set without the
// repair feature's single addition.

const MEMORY_ROOT_KEYS = new Set(["creeps", "rooms", "allocator"]);
const ROOM_MEMORY_KEYS = new Set(["spawnQueue", "energySpentHistory"]);
const ALLOCATOR_MEMORY_KEYS = new Set([
	"_sourceDepositTimes",
	"_collectionTimes",
]);
const REPAIR_CREEP_KEY = "targetRepairStructure";
const PRE_FEATURE_CREEP_KEYS = new Set([
	// BaseCreepMemory
	"role",
	"currentTask",
	"targetTask",
	"home",
	"room",
	"spawner",
	"toRecycle",
	// WorkerCreepMemory
	"targetSource",
	"startTime",
	"returningTo",
	"targetConstructionSite",
	"collectingSince",
]);
const CREEP_MEMORY_KEYS = new Set([
	...PRE_FEATURE_CREEP_KEYS,
	REPAIR_CREEP_KEY,
]);

/** Memory as committed JSON: plain data, every level possibly missing. */
interface CommittedMemory {
	creeps?: Record<string, Record<string, unknown>>;
	rooms?: Record<
		string,
		{ spawnQueue?: { opts?: { memory?: { targetTask?: string } } }[] }
	>;
	allocator?: Record<string, unknown>;
	[key: string]: unknown;
}

/** The live Memory after this tick's loop(), as the engine would commit it. */
function committed(): CommittedMemory {
	return JSON.parse(JSON.stringify(Memory)) as CommittedMemory;
}

function unknownKeys(
	record: unknown,
	allowed: ReadonlySet<string>,
	path: string,
): string[] {
	if (record === undefined) {
		return [];
	}
	if (record === null || typeof record !== "object") {
		return [`${path} is not an object`];
	}
	return Object.keys(record)
		.filter((key) => !allowed.has(key))
		.map((key) => `${path}.${key}`);
}

function unknownChildKeys(
	record: Record<string, unknown> | undefined,
	allowed: ReadonlySet<string>,
	path: string,
): string[] {
	return Object.entries(record ?? {}).flatMap(([name, child]) =>
		unknownKeys(child, allowed, `${path}.${name}`),
	);
}

function memoryKeyViolations(memory: CommittedMemory): string[] {
	return [
		...unknownKeys(memory, MEMORY_ROOT_KEYS, "Memory"),
		...unknownChildKeys(memory.rooms, ROOM_MEMORY_KEYS, "Memory.rooms"),
		...unknownKeys(memory.allocator, ALLOCATOR_MEMORY_KEYS, "Memory.allocator"),
		...unknownChildKeys(memory.creeps, CREEP_MEMORY_KEYS, "Memory.creeps"),
	];
}

/** Creep Memory keys outside the pre-feature set, across every creep. */
function newCreepKeys(memory: CommittedMemory): string[] {
	const keys = new Set<string>();
	for (const creep of Object.values(memory.creeps ?? {})) {
		for (const key of Object.keys(creep)) {
			if (!PRE_FEATURE_CREEP_KEYS.has(key)) {
				keys.add(key);
			}
		}
	}
	return [...keys].sort();
}

/** Names of creeps whose Memory says they repair (current or target task). */
function repairingCreepNames(memory: CommittedMemory): string[] {
	return Object.entries(memory.creeps ?? {})
		.filter(
			([, creep]) =>
				creep.targetTask === REPAIRING || creep.currentTask === REPAIRING,
		)
		.map(([name]) => name);
}

function queuedRepairers(memory: CommittedMemory): number {
	return Object.values(memory.rooms ?? {})
		.flatMap((room) => room.spawnQueue ?? [])
		.filter((entry) => entry.opts?.memory?.targetTask === REPAIRING).length;
}

/** The structure id passed to each `repair` intent. */
function repairTargets(intents: readonly Intent[]): string[] {
	return intents
		.filter((intent) => intent.name === "repair")
		.map((intent) => (intent.args[0] as { id: string }).id);
}

function structureIds(world: WorldFixture): Set<string> {
	return new Set(
		(world.objects ?? [])
			.filter((o) => typeof o.hitsMax === "number" && o.type !== "creep")
			.map((o) => o.id),
	);
}

/** damagedWorld's band-0 candidate: the fresh rampart at (26,27), 1 tile from r1. */
function rampartId(): string {
	return `${ROOM}-${STRUCTURE_RAMPART}-26-27`;
}

/** damagedWorld plus a second repairer r2, holding energy and in range of the rampart. */
function twoRepairerWorld(time: number): WorldFixture {
	const base = damagedWorld(time);
	const r2 = makeCreep({
		name: "r2",
		x: 27,
		y: 28,
		store: { energy: 50 },
		memory: { role: "worker", targetTask: REPAIRING },
	});
	const memory = base.memory as CommittedMemory;
	return {
		...base,
		objects: [...(base.objects ?? []), r2.object],
		memory: { ...memory, creeps: { ...memory.creeps, r2: r2.memory ?? {} } },
	};
}

/** The world without the creep named `name` (its Memory entry is left in place). */
function withoutCreep(world: WorldFixture, name: string): WorldFixture {
	return {
		...world,
		objects: (world.objects ?? []).filter(
			(o) => !(o.type === "creep" && o.name === name),
		),
	};
}

/** runTicks that also records each tick's committed Memory. */
function runRecording(
	n: number,
	world: WorldFixture,
	run: () => void = loop,
	start?: number,
): { reports: TickReport[]; memories: CommittedMemory[] } {
	const memories: CommittedMemory[] = [];
	const reports = runTicks(n, run, {
		world,
		start,
		install: installTick,
		readMemory: () => {
			const memory = committed();
			memories.push(memory);
			return memory;
		},
	});
	return { reports, memories };
}

// ---------------------------------------------------------------------------------------------

describe("AC13: Memory over 200 ticks of the damaged world", () => {
	const TICKS = 200;

	it("round-trips, adds only creeps.*.targetRepairStructure, and matches the tripwire", () => {
		const world = damagedWorld(1);
		const ids = structureIds(world);
		const { memories } = runRecording(TICKS, world);

		expect(JSON.parse(JSON.stringify(Memory))).toEqual(Memory);
		for (const memory of memories) {
			expect(memoryKeyViolations(memory)).toEqual([]);
			// Conditional only so a failure names the tick; the every-tick check below proves r1
			// holds a target throughout, so this always expects [REPAIR_CREEP_KEY].
			expect(newCreepKeys(memory)).toEqual(
				memory.creeps?.r1?.[REPAIR_CREEP_KEY] === undefined
					? []
					: [REPAIR_CREEP_KEY],
			);
			for (const creep of Object.values(memory.creeps ?? {})) {
				const target = creep[REPAIR_CREEP_KEY];
				if (target !== undefined) {
					expect(typeof target).toBe("string");
					expect(ids.has(target as string)).toBe(true);
				}
			}
		}
		// The key really appears: r1 holds the band-0 rampart for the whole run.
		expect(memories.every((m) => m.creeps?.r1?.[REPAIR_CREEP_KEY])).toBe(true);
		expect(memories.at(-1)?.creeps?.r1?.[REPAIR_CREEP_KEY]).toBe(rampartId());

		// Snapshot tripwire: a diff here is a Memory schema change; update only with a stated reason.
		// Creep Memory in full, but only the key sets of allocator and room Memory, so values other
		// features write there (room.ts energySpentHistory) don't trip it.
		const last = memories.at(-1);
		expect({
			creeps: last?.creeps,
			allocatorKeys: Object.keys(last?.allocator ?? {}).sort(),
			roomKeys: Object.keys(last?.rooms?.[ROOM] ?? {}).sort(),
		}).toMatchSnapshot();
	});

	it(`the repair key costs < ${MEMORY_GROWTH_BUDGET_BYTES} bytes with a room's full complement of repairers`, () => {
		// The feature's own bytes: Memory as committed minus the same Memory with every
		// targetRepairStructure removed (a cross-world comparison would mix in other differences).
		const { reports, memories } = runRecording(TICKS, twoRepairerWorld(1));
		const featureBytes = memories.map((memory, i) => {
			for (const creep of Object.values(memory.creeps ?? {})) {
				delete creep[REPAIR_CREEP_KEY];
			}
			return reports[i].memoryBytes - JSON.stringify(memory).length;
		});
		expect(Math.min(...featureBytes)).toBeGreaterThan(0);
		expect(Math.max(...featureBytes)).toBeLessThan(MEMORY_GROWTH_BUDGET_BYTES);
	});

	it("drops a dead repairer's Memory entry on the next tick", () => {
		const world = damagedWorld(1);
		runRecording(1, world);
		const afterLive = committed();
		expect(afterLive.creeps?.r1?.[REPAIR_CREEP_KEY]).toBe(rampartId());

		const g = installTick({
			...withoutCreep(world, "r1"),
			time: 2,
			memory: commitMemory(afterLive),
		});
		expect(() => loop()).not.toThrow();
		const afterDeath = committed();
		expect(afterDeath.creeps !== undefined && "r1" in afterDeath.creeps).toBe(
			false,
		);
		expect(repairTargets(g.intents)).toEqual([]);
	});
});

describe("AC14: fresh respawn", () => {
	it("100 ticks from empty Memory at RCL 1 never repair or queue a repairer", () => {
		const world = makeWorld({
			time: 1,
			rooms: [
				makeRoom({
					name: ROOM,
					sources: 2,
					controllerLevel: 1,
					spawn: { energy: 300 },
				}),
			],
			memory: {},
		});
		const { reports, memories } = runRecording(100, world);

		expect(memories).toHaveLength(100);
		for (const [i, memory] of memories.entries()) {
			expect(repairingCreepNames(memory)).toEqual([]);
			expect(queuedRepairers(memory)).toBe(0);
			expect(newCreepKeys(memory)).toEqual([]);
			expect(memoryKeyViolations(memory)).toEqual([]);
			expect(repairTargets(reports[i].intents)).toEqual([]);
			expect(
				reports[i].logs.filter((log) => /repair/i.test(log.message)),
			).toEqual([]);
		}
		// The respawn really ran: the bot spawned its first creeps.
		expect(
			reports.some((r) => r.intents.some((i) => i.name === "spawnCreep")),
		).toBe(true);
	});
});

describe("AC15: global reset", () => {
	it("keeps the repairer's stored target across vi.resetModules()", async () => {
		const world = damagedWorld(1);
		const before = runRecording(10, world);
		const stored = before.memories.at(-1)?.creeps?.r1?.[REPAIR_CREEP_KEY];
		expect(stored).toBe(rampartId());
		const seed = before.memories.at(-1) ?? {};

		// The reset: a fresh global (new engine classes), then the bot's modules load again.
		vi.resetModules();
		const first = installScreepsGlobals(
			{ ...world, time: 11, memory: commitMemory(seed) },
			{ reset: true },
		);
		// Spy on the NEW global's Creep: the reset replaced the classes. The harness defines every
		// creep action (repair included) on the stub's prototype at runtime, but its class type
		// doesn't list them, so view the prototype through the engine's Creep type.
		const repairSpy = vi.spyOn(
			currentGlobals().classes.Creep.prototype as unknown as Creep,
			"repair",
		);
		const resetLoop = (await import("../../src/main")).loop;
		const structuresBefore = first.calls.findByType[FIND_STRUCTURES] ?? 0;
		expect(() => resetLoop()).not.toThrow();
		// The candidate memo came back cold and was rebuilt from the room.
		expect(
			(first.calls.findByType[FIND_STRUCTURES] ?? 0) - structuresBefore,
		).toBeGreaterThan(0);
		expect(committed().creeps?.r1?.[REPAIR_CREEP_KEY]).toBe(stored);
		expect(repairTargets(first.intents)).toContain(stored);
		expect(repairSpy).toHaveBeenCalled();

		const after = runRecording(
			9,
			{ ...world, memory: committed() },
			resetLoop,
			12,
		);
		for (const [i, memory] of after.memories.entries()) {
			expect(memory.creeps?.r1?.[REPAIR_CREEP_KEY]).toBe(stored);
			expect(repairTargets(after.reports[i].intents)).toContain(stored);
		}
	});
});

describe("backward tolerance", () => {
	it("a repairer written without targetRepairStructure runs and gets one", () => {
		const world = damagedWorld(1);
		const memory = world.memory as CommittedMemory;
		const r1 = {
			role: "worker",
			targetTask: REPAIRING,
			currentTask: REPAIRING,
		};
		const { memories, reports } = runRecording(3, {
			...world,
			memory: { ...memory, creeps: { ...memory.creeps, r1 } },
		});

		expect(memories[0].creeps?.r1?.[REPAIR_CREEP_KEY]).toBe(rampartId());
		expect(repairTargets(reports[0].intents)).toEqual([rampartId()]);
		expect(memories.at(-1)?.creeps?.r1?.[REPAIR_CREEP_KEY]).toBe(rampartId());
	});

	it("pre-feature Memory with no allocator or rooms keys runs", () => {
		const world = damagedWorld(1, {});
		const { memories } = runRecording(3, world);
		expect(memories.at(-1)?.creeps?.r1?.[REPAIR_CREEP_KEY]).toBe(rampartId());
		for (const memory of memories) {
			expect(memoryKeyViolations(memory)).toEqual([]);
		}
	});
});

describe("AC12: loop-level cost proxies", () => {
	/**
	 * FIND_STRUCTURES calls made by one loop() over `world` (a delta around the call), checking
	 * that each of its `repairers` (none holding a stored target yet) issued a repair.
	 */
	function structureFinds(world: WorldFixture, repairers: number): number {
		const g = installTick(world);
		const before = g.calls.findByType[FIND_STRUCTURES] ?? 0;
		loop();
		expect(repairTargets(g.intents)).toHaveLength(repairers);
		return (g.calls.findByType[FIND_STRUCTURES] ?? 0) - before;
	}

	it("a second repairer adds no FIND_STRUCTURES call", async () => {
		const one = structureFinds(damagedWorld(1), 1);
		loop = await importLoop();
		const two = structureFinds(twoRepairerWorld(1), 2);
		expect(one).toBeGreaterThan(0);
		expect(two).toBe(one);
	});

	it("50 steady ticks: <= 2 intents per repairer per tick, no repair log spam", () => {
		const { reports } = runRecording(50, twoRepairerWorld(1));
		const repairerIds = ["creep-r1", "creep-r2"];
		const repairLogs: string[] = [];
		for (const report of reports) {
			for (const id of repairerIds) {
				const own = report.intents.filter((intent) => intent.id === id);
				expect(own.length).toBeLessThanOrEqual(2);
				expect(own.some((intent) => intent.name === "repair")).toBe(true);
			}
			repairLogs.push(
				...report.logs
					.map((log) => log.message)
					.filter((message) => /repair/i.test(message)),
			);
		}
		const EVENT =
			/^(Assigning parked creep \S+ to repair in room |Releasing creep \S+ from repair in room |Requesting new repairer )/;
		expect(repairLogs.filter((message) => !EVENT.test(message))).toEqual([]);
		// An event logs once, not every tick.
		expect(new Set(repairLogs).size).toBe(repairLogs.length);
	});
});
