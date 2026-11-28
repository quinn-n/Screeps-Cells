/**
 * Safety tests for the server wrapper and the file-drop deploy (installed by /setup as
 * test/unit/screeps-wrapper.test.ts). These pin the guarantees security-reviewer relies on:
 * the endpoint allow-list, explicit upload branches, official-server refusal, credentials
 * location, token redaction, tier capping, and sync-dist's destination rules.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	assertConfigOutsideRepo,
	assertTransportSafe,
	buildFetchInit,
	buildUploadBody,
	computeTier,
	decodeGz,
	ENDPOINTS,
	EXIT,
	evaluateAssertions,
	formatError,
	isLoopbackHost,
	officialDecision,
	parseSocketFrame,
	redact,
	refuseInCi,
	safeArtifactName,
} from "../../scripts/screeps.mjs";
import { planSync } from "../../scripts/sync-dist.mjs";

describe("ENDPOINTS allow-list", () => {
	it("is frozen, entry by entry", () => {
		expect(Object.isFrozen(ENDPOINTS)).toBe(true);
		for (const endpoint of Object.values(ENDPOINTS)) {
			expect(Object.isFrozen(endpoint)).toBe(true);
		}
	});

	it("is exactly the reviewed list (any change here is a Critical security-review item)", () => {
		const list = Object.values(ENDPOINTS)
			.map((e) => `${e.method} ${e.path}`)
			.sort();
		expect(list).toEqual(
			[
				"GET /api/version",
				"GET /api/authmod",
				"GET /stats",
				"POST /api/auth/signin",
				"GET /api/auth/me",
				"GET /api/user/world-status",
				"GET /api/user/branches",
				"GET /api/user/code",
				"POST /api/user/code",
				"POST /api/user/clone-branch",
				"POST /api/user/set-active-branch",
				"GET /api/user/memory",
				"GET /api/game/time",
				"WS /socket/websocket",
			].sort(),
		);
	});

	it("contains none of the destructive endpoints", () => {
		const paths = Object.values(ENDPOINTS).map((e) => `${e.method} ${e.path}`);
		const denied = [
			/\/api\/user\/respawn/,
			/\/api\/user\/delete-branch/,
			/\/api\/user\/console/,
			/\/api\/user\/memory-segment/,
			/^POST \/api\/user\/memory$/,
			/\/api\/game\/place-spawn/,
			/\/api\/game\/(add|create|remove)-/,
			/\/api\/user\/(auth-token|password|email)/,
		];
		for (const pattern of denied) {
			expect(paths.filter((p) => pattern.test(p))).toEqual([]);
		}
	});
});

describe("uploads", () => {
	it("always carry an explicit branch", () => {
		expect(buildUploadBody("cells-test", { main: "" })).toEqual({
			branch: "cells-test",
			modules: { main: "" },
		});
		expect(() => buildUploadBody("", { main: "" })).toThrow(/explicit branch/);
		expect(() => buildUploadBody(undefined, { main: "" })).toThrow(
			/explicit branch/,
		);
	});
});

describe("refusals", () => {
	it("refuse official servers without the env flag and a TTY", () => {
		const official = { name: "main", host: "screeps.com", path: "" };
		expect(officialDecision(official, { env: {}, isTTY: true }).allowed).toBe(
			false,
		);
		expect(
			officialDecision(official, {
				env: { SCREEPS_ALLOW_OFFICIAL: "1" },
				isTTY: false,
			}).allowed,
		).toBe(false);
		expect(
			officialDecision(
				{ name: "x", host: "a.screeps.com" },
				{ env: {}, isTTY: false },
			).allowed,
		).toBe(false);
		expect(
			officialDecision(official, {
				env: { SCREEPS_ALLOW_OFFICIAL: "1" },
				isTTY: true,
			}),
		).toEqual({
			allowed: true,
			needsPrompt: true,
			reason: null,
		});
		expect(
			officialDecision(
				{ name: "private", host: "127.0.0.1" },
				{ env: {}, isTTY: false },
			).allowed,
		).toBe(true);
	});

	it("refuse a credentials file inside the repo", () => {
		expect(() =>
			assertConfigOutsideRepo(join(process.cwd(), ".screeps.yaml")),
		).toThrow(/inside a git checkout/);
	});

	it("refuse mutating subcommands in CI", () => {
		expect(() => refuseInCi("upload", { CI: "true" })).toThrow(/CI/);
		expect(() => refuseInCi("upload", { GITHUB_ACTIONS: "true" })).toThrow(
			/CI/,
		);
		expect(() => refuseInCi("upload", {})).not.toThrow();
	});
});

describe("transport", () => {
	it("only sends credentials over https or to a loopback host", () => {
		for (const host of [
			"127.0.0.1",
			"127.5.6.7",
			"localhost",
			"::1",
			"[::1]",
		]) {
			expect(isLoopbackHost(host)).toBe(true);
		}
		for (const host of [
			"192.168.1.10",
			"10.0.0.2",
			"screeps.example",
			"127.0.0.1.evil",
			"1270.0.0.1",
		]) {
			expect(isLoopbackHost(host)).toBe(false);
		}
		expect(() =>
			assertTransportSafe({ host: "192.168.1.10", secure: false }),
		).toThrow(/plain http/);
		expect(() =>
			assertTransportSafe({ host: "192.168.1.10", secure: true }),
		).not.toThrow();
		expect(() =>
			assertTransportSafe({ host: "127.0.0.1", secure: false }),
		).not.toThrow();
	});

	it("never follows redirects (credential headers must not be forwarded)", () => {
		const init = buildFetchInit({
			method: "GET",
			headers: {},
			timeoutMs: 1000,
		});
		expect(init.redirect).toBe("error");
		expect(init.body).toBeUndefined();
	});
});

describe("artifact names", () => {
	it("sanitize server-supplied module names and refuse dot-names", () => {
		expect(safeArtifactName("creep.worker")).toBe("creep.worker");
		expect(safeArtifactName("../../etc/passwd")).toBe(".._.._etc_passwd");
		expect(safeArtifactName("a/b\\c d")).toBe("a_b_c_d");
		for (const bad of ["", ".", ".."]) {
			expect(() => safeArtifactName(bad)).toThrow(/unsafe module name/);
		}
	});
});

describe("secrets", () => {
	it("are redacted from formatted errors", () => {
		// Fake secrets are built at runtime so the diff-leak-scan hook never sees a literal.
		const token = "ab12".repeat(9);
		const password = ["hun", "ter", "22"].join("");
		const header = ["X", "Token"].join("-");
		const text = formatError(
			new Error(
				`request failed with ${header}: ${token} and {"password":"${password}"}`,
			),
			[token],
		);
		expect(text).not.toContain(token);
		expect(text).not.toContain(password);
		const rotated = "Zm9v".repeat(5);
		expect(redact(`auth ok ${rotated}`)).not.toContain(rotated);
	});
});

describe("decoding", () => {
	it("decodes gz: gzip (memory) and gz: deflate (websocket) payloads", async () => {
		const { gzipSync, deflateSync } = await import("node:zlib");
		expect(decodeGz(`gz:${gzipSync('{"a":1}').toString("base64")}`)).toBe(
			'{"a":1}',
		);
		const frame = `gz:${deflateSync(JSON.stringify(["user:1/cpu", { cpu: 3 }])).toString("base64")}`;
		expect(parseSocketFrame(frame)).toEqual({
			channel: "user:1/cpu",
			data: { cpu: 3 },
		});
	});
});

describe("tiers and assertions", () => {
	const clean = {
		reachable: true,
		uploaded: true,
		ticksObserved: 20,
		ticksRequested: 20,
		exceptions: 0,
		executionEvidence: true,
	};

	it("cap shared-colony at ticked-clean even when assertions held", () => {
		const assertions = evaluateAssertions(
			{ creeps: { a: {}, b: {} } },
			{
				assertions: [
					{ id: "AC1", memoryPath: "creeps", op: "countGte", value: 2 },
				],
			},
		);
		expect(assertions[0]?.status).toBe("held");
		expect(computeTier({ ...clean, assertions }, "shared-colony").tier).toBe(
			"ticked-clean",
		);
		expect(computeTier({ ...clean, assertions }, "disposable").tier).toBe(
			"outcome-asserted",
		);
	});

	it("never reach ticked-clean without execution evidence or with exceptions", () => {
		expect(
			computeTier({ ...clean, executionEvidence: false }, "shared-colony").tier,
		).toBe("uploaded");
		expect(computeTier({ ...clean, exceptions: 1 }, "shared-colony").tier).toBe(
			"uploaded",
		);
	});

	it("report absent paths and unknown ops as unevaluated, not held", () => {
		const results = evaluateAssertions(
			{},
			{
				assertions: [
					{ id: "A", memoryPath: "x.y", op: "gte", value: 1 },
					{ id: "B", memoryPath: "x", op: "exists" },
					{ id: "C", memoryPath: "x", op: "matches" as "exists" },
				],
			},
		);
		expect(results.map((r) => r.status)).toEqual([
			"unevaluated",
			"failed",
			"unevaluated",
		]);
	});

	it("exposes the documented exit codes", () => {
		expect(EXIT).toEqual({
			OK: 0,
			USAGE: 2,
			REFUSED: 3,
			ABSENT: 4,
			UNUSABLE: 5,
			TEST_FAILURE: 6,
			LEASE_TIMEOUT: 75,
		});
	});
});

describe("sync-dist planSync", () => {
	let root: string;

	function layout() {
		root = mkdtempSync(join(tmpdir(), "sync-dist-"));
		const server = join(root, "server");
		const main = join(server, "Screeps-Cells");
		mkdirSync(join(main, ".git"), { recursive: true });
		mkdirSync(join(main, "dist"));
		writeFileSync(
			join(main, "dist", "main.js"),
			"module.exports.loop = () => {};",
		);
		writeFileSync(join(main, "dist", "room.js"), "");
		const dest = join(server, "cells-dist");
		mkdirSync(dest);
		writeFileSync(join(dest, "main.js"), "old");
		writeFileSync(join(dest, "stale.module.js"), "old");
		writeFileSync(join(dest, "notes.txt"), "keep");
		return { main, dest, distDir: join(main, "dist") };
	}

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("plans copies and lists stale .js deletions only", () => {
		const { main, dest, distDir } = layout();
		const plan = planSync({ distDir, dest, mainCheckout: main, env: {} });
		expect(plan.copies.map((c) => c.name).sort()).toEqual([
			"main.js",
			"room.js",
		]);
		expect(plan.deletions).toEqual([join(plan.dest, "stale.module.js")]);
	});

	it("refuses an in-repo, missing or non-sibling destination, and CI", () => {
		const { main, distDir } = layout();
		expect(() =>
			planSync({
				distDir,
				dest: join(main, "out"),
				mainCheckout: main,
				env: {},
			}),
		).toThrow(/does not exist/);
		mkdirSync(join(main, "out"));
		expect(() =>
			planSync({
				distDir,
				dest: join(main, "out"),
				mainCheckout: main,
				env: {},
			}),
		).toThrow(/inside a git checkout/);
		const far = join(root, "elsewhere");
		mkdirSync(far);
		expect(() =>
			planSync({ distDir, dest: far, mainCheckout: main, env: {} }),
		).toThrow(/not a sibling/);
		expect(() =>
			planSync({ distDir, dest: far, mainCheckout: main, env: { CI: "1" } }),
		).toThrow(/CI/);
	});
});
