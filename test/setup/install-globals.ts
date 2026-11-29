/**
 * Vitest setupFile for the `unit` project (installed by /setup as test/setup/install-globals.ts).
 *
 * - At load: installs a baseline world directly on globalThis, so bot modules that run
 *   `class BaseRoom extends Room` at import time find real engine classes.
 * - beforeEach: a fresh Game/Memory for every test via vi.stubGlobal (the config sets
 *   `unstubGlobals: true`, so Vitest restores the baseline between tests).
 * - The engine classes come from ONE runtime per test file (one "global"), so prototype
 *   extensions installed at module load survive across tests and ticks. To simulate a global
 *   reset: `vi.resetModules()`, `installScreepsGlobals(world, { reset: true })`, then re-import.
 *
 * Tests read what the bot did via `currentGlobals().intents / .logs / .calls`.
 */
import { beforeEach, vi } from "vitest";
import {
	createRuntime,
	createScreepsGlobals,
	type ScreepsGlobals,
	type ScreepsRuntime,
	toGlobalScope,
	type WorldFixture,
} from "./screeps-globals";

let runtime: ScreepsRuntime = createRuntime();
let current: ScreepsGlobals = createScreepsGlobals({}, runtime);
const nodeConsole = globalThis.console;

function scopeFor(g: ScreepsGlobals): Record<string, unknown> {
	const scope = toGlobalScope(g);
	// Keep Node's console for test diagnostics (error/warn/...); capture log/logUnsafe like the server.
	scope.console = Object.assign(
		Object.create(nodeConsole) as Console,
		g.console,
	);
	return scope;
}

Object.assign(globalThis, scopeFor(current));

export interface InstallOptions {
	/** Start a new runtime (fresh engine classes): a global reset. Re-import bot modules after it. */
	reset?: boolean;
	/**
	 * Next tick on the same global: re-stub only the per-tick globals (TICK_GLOBALS) and leave the
	 * classes, constants and `_` already installed. Cheap enough for long multi-tick loops. Requires
	 * a full install earlier in the test (beforeEach does one); can't be combined with `reset`.
	 */
	tickOnly?: boolean;
}

/** The globals the engine rebuilds every tick; everything else lives as long as the global. */
export const TICK_GLOBALS = [
	"Game",
	"Memory",
	"RawMemory",
	"PathFinder",
	"console",
] as const;

/** Install one tick's world on globalThis (Vitest-stubbed, restored after the test). */
export function installScreepsGlobals(
	world: WorldFixture = {},
	options: InstallOptions = {},
): ScreepsGlobals {
	if (options.tickOnly && options.reset) {
		throw new Error(
			"installScreepsGlobals: tickOnly keeps the current global, so it can't be combined with reset",
		);
	}
	if (options.reset) {
		runtime = createRuntime();
	}
	current = createScreepsGlobals(world, runtime);
	const scope = scopeFor(current);
	const names = options.tickOnly ? TICK_GLOBALS : Object.keys(scope);
	for (const name of names) {
		vi.stubGlobal(name, scope[name]);
	}
	return current;
}

/** The globals installed for the running test (intents, logs, cost counters, classes). */
export function currentGlobals(): ScreepsGlobals {
	return current;
}

beforeEach(() => {
	installScreepsGlobals();
});
