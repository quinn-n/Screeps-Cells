/**
 * Engine-faithful module loader for the smoke tests (installed by /setup as
 * test/smoke/screeps-vm.ts). Mirrors @screeps/engine game.js `requireFn` and the driver's
 * `evalCode` wrapper:
 *   - `require` is a context global; a leading "./" is stripped; module keys are flat
 *     (dots allowed, no folders); `lodash` is pre-seeded in require.cache as the global `_`.
 *   - An unknown name throws `Unknown module '<name>'`.
 *   - While a module evaluates, its cache entry is -1; re-entry throws
 *     `Circular reference to module '<name>'` (no partial exports like Node).
 *   - A module whose evaluation throws is removed from the cache (the next require retries).
 *   - Module code runs as `(function __module(module, exports){ <code> \n})`.
 * The node:vm context holds ONLY the Screeps globals you pass (no process, Buffer, setTimeout,
 * Node require), so Node/DOM API use in src fails here exactly as it would on the server.
 */
import vm from "node:vm";

export type ModuleMap = Readonly<Record<string, string>>;

export interface LoadedBot {
	/** Exports of the entry module (for "main": { loop }). */
	exports: Record<string, unknown>;
	context: vm.Context;
	require: (name: string) => unknown;
	/** Replace globals between ticks (e.g. Game, Memory, RawMemory) without a global reset. */
	setGlobals(globals: Record<string, unknown>): void;
	/** Call exports.loop() like the engine's `module.exports.loop();`. */
	tick(): void;
}

type CacheValue = unknown;

export function loadModules(
	modules: ModuleMap,
	globals: Record<string, unknown>,
	entry = "main",
): LoadedBot {
	const context = vm.createContext({ ...globals });
	vm.runInContext("globalThis.global = globalThis;", context);

	const cache: Record<string, CacheValue> = { lodash: globals._ };
	const requireFn = (rawName: string): unknown => {
		const name = String(rawName).replace(/^\.\//, "");
		if (!(name in cache)) {
			if (!Object.hasOwn(modules, name)) {
				throw new Error(`Unknown module '${name}'`);
			}
			cache[name] = -1;
			const moduleObject: { exports: Record<string, unknown> } = {
				exports: {},
			};
			try {
				const wrapped = vm.runInContext(
					`(function __module(module, exports){ ${modules[name]}\n})`,
					context,
					{ filename: name },
				) as (module: unknown, exports: unknown) => void;
				wrapped(moduleObject, moduleObject.exports);
			} catch (error) {
				delete cache[name];
				throw error;
			}
			cache[name] = moduleObject.exports;
		} else if (cache[name] === -1) {
			throw new Error(`Circular reference to module '${name}'`);
		}
		return cache[name];
	};
	Object.assign(requireFn, { cache });
	context.require = requireFn;

	const exports = requireFn(entry) as Record<string, unknown>;
	return {
		exports,
		context,
		require: requireFn,
		setGlobals(next) {
			Object.assign(context, next);
		},
		tick() {
			const loop = exports.loop;
			if (typeof loop !== "function") {
				throw new Error(
					`module '${entry}' exports no loop function (the engine would silently skip every tick)`,
				);
			}
			loop();
		},
	};
}
