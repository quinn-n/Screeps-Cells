/**
 * Smoke / load-order tests (installed by /setup as test/smoke/load-order.test.ts).
 * Loads the compiled bot (.vitest/smoke-dist, built by global-setup.ts) the way the engine does
 * and proves: the module set is exactly src/, flat, uploadable; every module loads as an entry in
 * a fresh engine-like context (no cycles, no Node APIs, no unresolvable requires); `loop` exists
 * and survives a few ticks; Memory stays JSON round-trip safe. Plus a canary proving the harness
 * itself still throws on a circular require.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, test } from "vitest";
import {
	damagedWorld,
	makeRoom,
	makeWorld,
	populatedWorld,
} from "../setup/fixtures";
import {
	commitMemory,
	createRuntime,
	createScreepsGlobals,
	type ScreepsRuntime,
	toGlobalScope,
	type WorldFixture,
} from "../setup/screeps-globals";
import { SMOKE_DIST } from "./global-setup";
import { loadModules, type ModuleMap } from "./screeps-vm";

const MAX_CODE_BYTES = 5 * 1024 * 1024;

function readModules(dir: string): ModuleMap {
	const modules: Record<string, string> = {};
	for (const entry of readdirSync(dir)) {
		if (entry.endsWith(".js")) {
			modules[entry.slice(0, -3)] = readFileSync(join(dir, entry), "utf8");
		}
	}
	return modules;
}

function sourceModuleNames(): string[] {
	return readdirSync("src")
		.filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
		.map((f) => f.slice(0, -3))
		.sort();
}

/**
 * Minimal world: one owned RCL1 room, two sources, one spawn, no creeps. The spawn has energy 0
 * so nothing spawns: the spawn tick (an id-less stub creep in Game.creeps) is a separate,
 * known-bug scenario below until /fix lands it as a regression test.
 */
function minimalWorld(time: number, memory: unknown): WorldFixture {
	return makeWorld({
		time,
		rooms: [
			makeRoom({
				name: "W1N1",
				sources: 2,
				spawn: { energy: 0 },
				controllerLevel: 1,
				energyCapacityAvailable: 300,
			}),
		],
		memory: commitMemory(memory),
	});
}

function globalsFor(world: WorldFixture, runtime: ScreepsRuntime) {
	return createScreepsGlobals(world, runtime);
}

/**
 * Paths of values that would not survive the engine's end-of-tick JSON commit: undefined,
 * non-finite numbers, functions/symbols/bigints, and non-plain objects (Map, Set, Date, class
 * instances such as game objects). Realm-independent, because bot objects come from the vm context.
 */
function nonJsonValues(value: unknown, path = "Memory"): string[] {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean"
	) {
		return [];
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? [] : [`${path} = ${value}`];
	}
	if (typeof value !== "object") {
		return [`${path} is ${typeof value}`];
	}
	const tag = Object.prototype.toString.call(value);
	const proto = Object.getPrototypeOf(value) as {
		constructor?: { name?: string };
	} | null;
	const plain =
		tag === "[object Array]" ||
		(tag === "[object Object]" &&
			(proto === null ||
				Object.getPrototypeOf(proto) === null ||
				proto.constructor?.name === "Object"));
	if (!plain) {
		return [
			`${path} is ${tag} (${proto?.constructor?.name ?? "no prototype"})`,
		];
	}
	return Object.entries(value).flatMap(([key, child]) =>
		child === undefined
			? [`${path}.${key} is undefined`]
			: nonJsonValues(child, `${path}.${key}`),
	);
}

const modules = readModules(SMOKE_DIST);
const names = Object.keys(modules).sort();

describe("emitted module set", () => {
	it("is exactly src/*.ts minus .d.ts, non-empty", () => {
		expect(names.length).toBeGreaterThan(0);
		expect(names).toEqual(sourceModuleNames());
	});

	it("is flat (no subdirectories) and has no $-prefixed names (the server drops them)", () => {
		const subdirs = readdirSync(SMOKE_DIST).filter((e) =>
			statSync(join(SMOKE_DIST, e)).isDirectory(),
		);
		expect(subdirs).toEqual([]);
		expect(names.filter((n) => n.startsWith("$"))).toEqual([]);
		expect(names).toContain("main");
	});

	it("fits the 5 MB upload limit (JSON payload size)", () => {
		expect(JSON.stringify(modules).length).toBeLessThan(MAX_CODE_BYTES);
	});
});

describe("engine-like loading", () => {
	it("main exports a loop function", () => {
		const runtime = createRuntime();
		const g = globalsFor(minimalWorld(1, {}), runtime);
		const bot = loadModules(modules, toGlobalScope(g), "main");
		expect(typeof bot.exports.loop).toBe("function");
	});

	it.each(names)(
		"module '%s' loads as the entry in a fresh context",
		(name) => {
			const runtime = createRuntime();
			const g = globalsFor(minimalWorld(1, {}), runtime);
			expect(() => loadModules(modules, toGlobalScope(g), name)).not.toThrow();
		},
	);

	it("loop() runs 3 ticks on the minimal world without throwing; Memory round-trips", () => {
		const runtime = createRuntime();
		let memory: unknown = {};
		const first = globalsFor(minimalWorld(1, memory), runtime);
		const bot = loadModules(modules, toGlobalScope(first), "main");
		for (let time = 1; time <= 3; time++) {
			const g =
				time === 1 ? first : globalsFor(minimalWorld(time, memory), runtime);
			bot.setGlobals({
				Game: g.Game,
				Memory: g.Memory,
				RawMemory: g.RawMemory,
			});
			expect(() => bot.tick()).not.toThrow();
			expect(nonJsonValues(g.Memory)).toEqual([]);
			memory = JSON.parse(JSON.stringify(g.Memory));
		}
	});
});

/**
 * Memory key allowlist: the pre-feature keys plus the repair feature's one addition,
 * creeps.*.targetRepairStructure (the upgrader cap adds no Memory). Creep keys are exactly the
 * fields of BaseCreepMemory and WorkerCreepMemory in src/creep.types.ts.
 */
const MEMORY_ROOT_KEYS = new Set(["creeps", "rooms", "allocator"]);
const ROOM_MEMORY_KEYS = new Set(["spawnQueue", "energySpentHistory"]);
const ALLOCATOR_MEMORY_KEYS = new Set([
	"_sourceDepositTimes",
	"_collectionTimes",
]);
const CREEP_MEMORY_KEYS = new Set([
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
	"targetRepairStructure",
]);

/**
 * The optional fields of BaseCreepMemory/WorkerCreepMemory. The bot clears these by assigning
 * `undefined` (pre-existing, e.g. creep.worker.ts drops targetSource on upgrading/building); the
 * engine's end-of-tick JSON commit drops such a key, which is exactly "absent" for an optional
 * field. Any other undefined value, and every non-finite or non-plain value, is still an error.
 */
const CLEARED_CREEP_FIELD =
	/^Memory\.creeps\.[^.]+\.(currentTask|targetTask|targetSource|returningTo|targetConstructionSite|collectingSince|targetRepairStructure) is undefined$/;

/** Key paths of `record` outside `allowed`; an absent record has none. */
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

/** Key paths of each child of `record` (keyed by room or creep name) outside `allowed`. */
function unknownChildKeys(
	record: unknown,
	allowed: ReadonlySet<string>,
	path: string,
): string[] {
	if (record === undefined || record === null || typeof record !== "object") {
		return unknownKeys(record, allowed, path);
	}
	return Object.entries(record).flatMap(([name, child]) =>
		unknownKeys(child, allowed, `${path}.${name}`),
	);
}

function memoryKeyViolations(memory: Record<string, unknown>): string[] {
	return [
		...unknownKeys(memory, MEMORY_ROOT_KEYS, "Memory"),
		...unknownChildKeys(memory.rooms, ROOM_MEMORY_KEYS, "Memory.rooms"),
		...unknownKeys(memory.allocator, ALLOCATOR_MEMORY_KEYS, "Memory.allocator"),
		...unknownChildKeys(memory.creeps, CREEP_MEMORY_KEYS, "Memory.creeps"),
	];
}

/**
 * Run the compiled loop for `ticks` ticks on one global (one runtime, one module load), rebuilding
 * Game from `build` each tick and committing Memory through JSON in between, like the engine.
 * Returns the last tick's live Memory (before its end-of-tick commit) and the names of every
 * intent issued during the run.
 */
function runWorld(
	build: (time: number, memory?: Record<string, unknown>) => WorldFixture,
	ticks: number,
): {
	memory: Record<string, unknown>;
	intentNames: Set<string>;
} {
	const runtime = createRuntime();
	const intentNames = new Set<string>();
	let memory: Record<string, unknown> | undefined;
	let live: Record<string, unknown> = {};
	const first = globalsFor(build(1), runtime);
	const bot = loadModules(modules, toGlobalScope(first), "main");
	for (let time = 1; time <= ticks; time++) {
		const g = time === 1 ? first : globalsFor(build(time, memory), runtime);
		bot.setGlobals({
			Game: g.Game,
			Memory: g.Memory,
			RawMemory: g.RawMemory,
		});
		expect(() => bot.tick(), `tick ${time}`).not.toThrow();
		for (const intent of g.intents) {
			intentNames.add(intent.name);
		}
		live = g.Memory as unknown as Record<string, unknown>;
		memory = commitMemory(live);
	}
	return { memory: live, intentNames };
}

describe("upgrader cap: populated world", () => {
	it("(AC13) loop() runs 50 ticks under the strict engine-like require without throwing", () => {
		const { memory, intentNames } = runWorld(populatedWorld, 50);
		// The run reached the creep logic and the spawn tick (spawnCreep's id-less stub creep).
		expect(intentNames).toContain("harvest");
		expect(intentNames).toContain("spawnCreep");
		// The seeded creeps are still in Game every tick, so dead-creep cleanup keeps their Memory.
		expect(Object.keys(memory.creeps ?? {})).toEqual(
			expect.arrayContaining(["h1", "h2", "u1", "u2", "b1"]),
		);
	});

	it("(AC14) after 50 ticks Memory is JSON-safe, round-trips, and adds no keys", () => {
		const { memory } = runWorld(populatedWorld, 50);
		expect(
			nonJsonValues(memory).filter((v) => !CLEARED_CREEP_FIELD.test(v)),
		).toEqual([]);
		expect(JSON.parse(JSON.stringify(memory))).toEqual(memory);
		expect(memoryKeyViolations(memory)).toEqual([]);
	});
});

describe("repair: damaged world", () => {
	it("(AC16) the repair modules are part of the emitted set", () => {
		expect(names).toContain("room.repair");
		expect(names).toContain("allocator.repairer");
	});

	it("(AC16) loop() runs 50 ticks under the strict engine-like require; Memory stays safe", () => {
		const { memory, intentNames } = runWorld(damagedWorld, 50);
		// The repairer reached its action, and a spawn tick (the id-less stub creep) was survived.
		expect(intentNames).toContain("repair");
		expect(intentNames).toContain("spawnCreep");
		expect(
			nonJsonValues(memory).filter((v) => !CLEARED_CREEP_FIELD.test(v)),
		).toEqual([]);
		expect(JSON.parse(JSON.stringify(memory))).toEqual(memory);
		expect(memoryKeyViolations(memory)).toEqual([]);
	});
});

describe("harness canary", () => {
	it("a circular require throws like the engine", () => {
		const g = createScreepsGlobals({});
		const cyclic: ModuleMap = {
			main: 'module.exports.a = require("./a");',
			a: 'module.exports.b = require("./b");',
			b: 'module.exports.a = require("./a");',
		};
		expect(() => loadModules(cyclic, toGlobalScope(g), "main")).toThrow(
			/Circular reference to module 'a'/,
		);
	});

	it("an unknown module throws and Node globals are absent", () => {
		const g = createScreepsGlobals({});
		expect(() =>
			loadModules({ main: 'require("./nope");' }, toGlobalScope(g), "main"),
		).toThrow(/Unknown module 'nope'/);
		const probe = loadModules(
			{
				main: "module.exports.kinds = [typeof process, typeof setTimeout, typeof Buffer];",
			},
			toGlobalScope(g),
			"main",
		);
		expect(probe.exports.kinds).toEqual([
			"undefined",
			"undefined",
			"undefined",
		]);
	});
});

// Known bugs found by the /setup survey. Each becomes a failing regression test in a /fix run
// (bug-fixer), then a passing one; delete the todo when its test lands.
describe("known bugs (/fix targets)", () => {
	test.todo(
		"spawn tick: loop() survives the id-less stub creep spawnCreep inserts into Game.creeps (new WorkerCreep(undefined) throws)",
	);
	test.todo(
		"getCreepsByRole returns raw Creeps, so subclass accessors (targetTask) are absent and assignments are lost across ticks",
	);
	test.todo(
		"HarvesterAllocator.tick() uses `return` where `continue` is meant (second room skipped)",
	);
	test.todo(
		"the harvest ratio is computed in two places (allocator vs main.ts) and disagrees",
	);
	test.todo(
		"BaseRoom (a `new Room(name)`) always reports energyAvailable 0 and no storage",
	);
	test.todo(
		'creep names built as role + "-" + Game.time collide when two spawns spawn in one tick',
	);
});
