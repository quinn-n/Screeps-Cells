/**
 * Headless-sim scenarios (installed by /setup --with-sim as test/sim/sim.test.ts; run by
 * `npm run test:sim`, never by `npm run check` or CI). Each scenario runs run-scenario.mjs in its
 * own `node --no-node-snapshot` process against a clean build in .vitest/sim-dist.
 * There is no RNG seed and invaders exist: assert tolerant outcomes, never exact state, and
 * report every result as "in simulation, engine <version>".
 */
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const SIM_DIST = join(".vitest", "sim-dist");

interface ScenarioResult {
	tier: "sim-booted" | "sim-ticked" | null;
	engine: { screeps: string | null; engine?: string | null };
	ticks: { requested: number; ran: number };
	lastUsedCpu: number[];
	samples: { tick: number; creeps: number; memoryBytes: number }[];
	memory: Record<string, unknown> | null;
	memoryBytes: number | null;
	consoleErrors: string[];
	error?: string;
}

function runScenario(ticks: number, extra: string[] = []): ScenarioResult {
	const child = spawnSync(
		process.execPath,
		[
			"--no-node-snapshot",
			join("test", "sim", "run-scenario.mjs"),
			"--modules-dir",
			SIM_DIST,
			"--ticks",
			String(ticks),
			...extra,
		],
		{ encoding: "utf8", timeout: 590_000, maxBuffer: 64 * 1024 * 1024 },
	);
	const lastLine = child.stdout.trim().split("\n").pop() ?? "{}";
	return JSON.parse(lastLine) as ScenarioResult;
}

beforeAll(() => {
	rmSync(SIM_DIST, { recursive: true, force: true });
	execFileSync(
		join("node_modules", ".bin", "tsc"),
		["-p", "tsconfig.json", "--outDir", SIM_DIST],
		{ stdio: "inherit" },
	);
});

describe("bootstrap (fresh room)", () => {
	// Example scenario; replace the assertion with the feature's `sim` acceptance criteria.
	it("runs 300 ticks without bot exceptions and has >= 2 creeps by tick 300", () => {
		const result = runScenario(300);
		expect(result.error).toBeUndefined();
		expect(result.consoleErrors).toEqual([]);
		expect(result.tier).toBe("sim-ticked");
		expect(result.ticks.ran).toBe(300);
		expect(result.samples.at(-1)?.creeps ?? 0).toBeGreaterThanOrEqual(2);
	});
});
