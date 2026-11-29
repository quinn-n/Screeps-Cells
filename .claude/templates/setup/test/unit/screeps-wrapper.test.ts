/**
 * Safety tests for the server wrapper and the file-drop deploy (installed by /setup as
 * test/unit/screeps-wrapper.test.ts). These pin the guarantees security-reviewer relies on:
 * the endpoint allow-list, explicit upload branches, official-server refusal, credentials
 * location, token redaction, tier capping, and sync-dist's destination rules.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assertConfigOutsideRepo,
	assertNotCliPort,
	assertTransportSafe,
	buildFetchInit,
	buildUploadBody,
	computeTier,
	DEFAULT_CLI_PORT,
	decodeGz,
	ENDPOINTS,
	EXIT,
	evaluateAssertions,
	formatError,
	isLoopbackHost,
	loadCliPorts,
	main,
	officialDecision,
	parseCliPorts,
	parseSocketFrame,
	redact,
	refuseInCi,
	safeArtifactName,
} from "../../scripts/screeps.mjs";
import {
	assertMainCheckout,
	planSync,
	SyncRefused,
} from "../../scripts/sync-dist.mjs";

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

	function refusal(args: Parameters<typeof planSync>[0]): SyncRefused {
		try {
			planSync(args);
		} catch (error) {
			expect(error).toBeInstanceOf(SyncRefused);
			return error as SyncRefused;
		}
		throw new Error("planSync did not refuse");
	}

	it("refuses a dist/ that contains a subdirectory (exit 3)", () => {
		const { main, dest, distDir } = layout();
		mkdirSync(join(distDir, "nested"));
		const error = refusal({ distDir, dest, mainCheckout: main, env: {} });
		expect(error.exitCode).toBe(3);
		expect(error.message).toBe(
			"dist/ contains a subdirectory (nested/); Screeps modules are flat",
		);
	});

	it("refuses a destination that contains a subdirectory (exit 3)", () => {
		const { main, dest, distDir } = layout();
		mkdirSync(join(dest, "nested"));
		const error = refusal({ distDir, dest, mainCheckout: main, env: {} });
		expect(error.exitCode).toBe(3);
		expect(error.message).toBe(
			"destination contains a subdirectory (nested/); not a plain branch folder",
		);
	});
});

describe("sync-dist assertMainCheckout", () => {
	it("allows the main checkout (git dir is the common dir)", () => {
		expect(() =>
			assertMainCheckout({ gitDir: "/r/main/.git", commonDir: "/r/main/.git" }),
		).not.toThrow();
		// Lexically equal paths compare equal (trailing separator, `.` segments).
		expect(() =>
			assertMainCheckout({
				gitDir: "/r/main/.git/",
				commonDir: "/r/main/./.git",
			}),
		).not.toThrow();
	});

	it("refuses a linked worktree with exit 3, whatever the destination", () => {
		const attempt = () =>
			assertMainCheckout({
				gitDir: "/r/main/.git/worktrees/feature",
				commonDir: "/r/main/.git",
			});
		expect(attempt).toThrow(SyncRefused);
		expect(attempt).toThrow(/linked worktree/);
		try {
			attempt();
		} catch (error) {
			expect((error as SyncRefused).exitCode).toBe(3);
		}
	});

	it("refuses when either directory is unknown", () => {
		expect(() =>
			assertMainCheckout({ gitDir: "", commonDir: "/r/main/.git" }),
		).toThrow(SyncRefused);
	});
});

describe("server CLI port refusal", () => {
	// The Project-specifics line as /setup ships it, plus edge cases the hook's parser drops.
	const SPECIFICS =
		"- Server CLI port (assumed 21026, confirmed: <fill in at /setup P6>; add a disposable server's port before the semicolon as `, <port>`: the guard hook blocks every number there)";

	it("parses CLI ports like the guard hook (no P6, no port + 1, no host:port, no dates, no game port)", () => {
		expect([...parseCliPorts(SPECIFICS)]).toEqual([21026]);
		expect([
			...parseCliPorts(SPECIFICS.replace("21026,", "21026, 21036,")),
		]).toEqual([21026, 21036]);
		expect([
			...parseCliPorts(
				"- Server CLI port (confirmed 2026-11-28 at 127.0.0.1:21025: 21025 and 30001 | 40001)",
			),
		]).toEqual([30001]);
		expect([
			...parseCliPorts(
				"Never touch the server CLI port (assumed game port + 1, see Project specifics)",
			),
		]).toEqual([]);
		expect([
			...parseCliPorts("port 21027 on a line without the phrase"),
		]).toEqual([]);
	});

	it("refuses the default CLI port with exit 3", () => {
		const ports = loadCliPorts({ claudeMdPaths: [], env: {} });
		expect(() =>
			assertNotCliPort({ host: "127.0.0.1", port: DEFAULT_CLI_PORT }, ports),
		).toThrow(/CLI port/);
		try {
			assertNotCliPort({ host: "127.0.0.1", port: DEFAULT_CLI_PORT }, ports);
		} catch (error) {
			expect((error as { exitCode: number }).exitCode).toBe(EXIT.REFUSED);
		}
		// A YAML string port is compared as a number.
		expect(() =>
			assertNotCliPort(
				{
					host: "127.0.0.1",
					port: String(DEFAULT_CLI_PORT) as unknown as number,
				},
				ports,
			),
		).toThrow(/CLI port/);
	});

	it("refuses a port listed on the CLAUDE.md line, allows the game port", () => {
		const ports = loadCliPorts({
			claudeMdPaths: ["/virtual/CLAUDE.md"],
			env: {},
			readFile: () => SPECIFICS.replace("21026,", "21026, 21036,"),
		});
		expect(() => assertNotCliPort({ port: 21036 }, ports)).toThrow(/CLI port/);
		expect(() => assertNotCliPort({ port: 21025 }, ports)).not.toThrow();
	});

	it("still refuses the default when CLAUDE.md is missing or unreadable", () => {
		const unreadable = loadCliPorts({
			claudeMdPaths: ["/nonexistent/CLAUDE.md", "/virtual/CLAUDE.md"],
			env: {},
			readFile: () => {
				throw new Error("EACCES");
			},
		});
		expect([...unreadable]).toEqual([DEFAULT_CLI_PORT]);
		const missing = loadCliPorts({
			claudeMdPaths: [join(tmpdir(), "no-such-dir-cli-ports", "CLAUDE.md")],
			env: {},
		});
		expect(missing.has(DEFAULT_CLI_PORT)).toBe(true);
	});

	it("lets SCREEPS_CLI_PORTS add ports but never remove the default", () => {
		const ports = loadCliPorts({
			claudeMdPaths: [],
			env: { SCREEPS_CLI_PORTS: "30001, 30002 junk -21026" },
		});
		expect([...ports].sort()).toEqual([DEFAULT_CLI_PORT, 30001, 30002].sort());
	});

	it("reads this checkout's real CLAUDE.md without crashing", () => {
		const ports = loadCliPorts({ env: {} });
		expect(ports.has(DEFAULT_CLI_PORT)).toBe(true);
		expect(ports.has(21025)).toBe(false);
	});

	describe("wiring: the client refuses before any network call", () => {
		let dir: string;

		afterEach(() => {
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		});

		it("probe exits 3 for a server entry on a CLI port", async () => {
			dir = mkdtempSync(join(tmpdir(), "cli-port-"));
			const config = join(dir, "config.yaml");
			// An unused port, added via SCREEPS_CLI_PORTS, so a regression can't reach a real CLI.
			writeFileSync(
				config,
				"servers:\n  private:\n    host: 127.0.0.1\n    port: 39999\n    token: placeholder\n",
			);
			vi.stubEnv("SCREEPS_CONFIG", config);
			vi.stubEnv("SCREEPS_SERVER", "private");
			vi.stubEnv("SCREEPS_CLI_PORTS", "39999");
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			const out: string[] = [];
			const capture = (chunk: unknown) => {
				out.push(String(chunk));
				return true;
			};
			vi.spyOn(process.stdout, "write").mockImplementation(capture);
			vi.spyOn(process.stderr, "write").mockImplementation(capture);
			const code = await main(["probe"]);
			expect(code).toBe(EXIT.REFUSED);
			expect(out.join("")).toMatch(/port 39999 is a server CLI port/);
			expect(out.join("")).not.toContain("placeholder");
			expect(fetchSpy).not.toHaveBeenCalled();
		});
	});
});
