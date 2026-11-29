/**
 * Toolchain invariants (installed by /setup as test/unit/toolchain-invariants.test.ts).
 * These guard facts the bot relies on but no compiler checks:
 *  - Vite/Oxc (which transforms tests) and tsc (which builds the bot) must agree on
 *    `useDefineForClassFields: false`: a field initializer that shadows an engine accessor must
 *    ASSIGN through the accessor, not define an own property (E18; probe P5 at /setup).
 *  - the test globals use the server's constants and lodash 3.
 */
import { describe, expect, it } from "vitest";

describe("class fields semantics (useDefineForClassFields: false)", () => {
	it("a field initializer assigns through an inherited accessor instead of shadowing it", () => {
		let setterCalls = 0;
		class Engine {
			declare memory: number;
		}
		// Engine members are prototype accessors defined at runtime (like Creep.prototype.memory).
		Object.defineProperty(Engine.prototype, "memory", {
			configurable: true,
			get() {
				return 1;
			},
			set(_value: number) {
				setterCalls++;
			},
		});
		class Bot extends Engine {
			override memory = 2;
		}
		const bot = new Bot();
		expect(Object.hasOwn(bot, "memory")).toBe(false);
		expect(setterCalls).toBe(1);
		expect(bot.memory).toBe(1);
	});
});

describe("test globals", () => {
	it("load engine constants from @screeps/common", () => {
		expect(OK).toBe(0);
		expect(typeof FIND_SOURCES).toBe("number");
		expect(BODYPART_COST[WORK]).toBeGreaterThan(0);
	});

	it("use lodash 3.10 (v4-only helpers are absent)", () => {
		// `_` is the global the server provides; read it off globalThis (it is a UMD global in TS).
		const lodash = (globalThis as unknown as { _: _.LoDashStatic })._;
		expect(lodash.VERSION.startsWith("3.10")).toBe(true);
		expect(
			(lodash as unknown as Record<string, unknown>).sumBy,
		).toBeUndefined();
		expect(lodash.max([])).toBe(Number.NEGATIVE_INFINITY);
	});

	it("provide extendable engine classes", () => {
		class Probe extends Creep {}
		expect(typeof Probe).toBe("function");
	});

	it("give Memory a null-prototype root like the engine", () => {
		expect(Object.getPrototypeOf(Memory)).toBeNull();
	});
});
