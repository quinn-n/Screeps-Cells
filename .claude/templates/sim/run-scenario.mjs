#!/usr/bin/env node
// test/sim/run-scenario.mjs: one headless-sim run (installed by /setup --with-sim).
//   node --no-node-snapshot test/sim/run-scenario.mjs --modules-dir .vitest/sim-dist --ticks 300
//        [--room W0N1] [--x 15] [--y 15] [--sample-every 10]
// Always its own process, started with --no-node-snapshot on the command line: the mockup forks
// children with a small explicit env (NODE_OPTIONS does not reach them) but they inherit execArgv,
// and it mutates process.env (MODFILE, DRIVER_MODULE, STORAGE_PORT).
// Uses a fresh temp server path and an explicit free port; refuses to run if the mockup's ports
// would land on the Steam server's (21025 game, 21026 CLI), checking the game, STORAGE_PORT and CLI_PORT values.
// JSON on stdout: {tier, engine, ticks, lastUsedCpu[], memory, memoryBytes, samples[], consoleErrors[]}.
// Exit: 0 ran (tier in JSON), 5 unusable, 6 bot exceptions observed.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "package.json"));
const FORBIDDEN_PORTS = new Set([21025, 21026]);

const { values } = parseArgs({
	options: {
		"modules-dir": { type: "string", default: ".vitest/sim-dist" },
		ticks: { type: "string", default: "100" },
		room: { type: "string", default: "W0N1" },
		x: { type: "string", default: "15" },
		y: { type: "string", default: "15" },
		"sample-every": { type: "string", default: "10" },
	},
	strict: true,
});

function freePort() {
	return new Promise((resolvePort, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolvePort(port));
		});
	});
}

function versionOf(name, from = require) {
	try {
		return JSON.parse(
			readFileSync(from.resolve(`${name}/package.json`), "utf8"),
		).version;
	} catch {
		return null;
	}
}

function exceptionLike(text) {
	return /(^|\n)\s*(Error|TypeError|ReferenceError|RangeError|SyntaxError)\b|\n\s+at\s/.test(
		text,
	);
}

const out = {
	tier: null,
	engine: {
		screeps: versionOf("screeps"),
		mockup: versionOf("screeps-server-mockup"),
	},
	ticks: { requested: Number(values.ticks), ran: 0 },
	lastUsedCpu: [],
	samples: [],
	memory: null,
	memoryBytes: null,
	consoleErrors: [],
	logLines: 0,
};

let server;
const serverPath = mkdtempSync(join(tmpdir(), "screeps-sim-"));
function cleanup() {
	try {
		server?.stop();
	} catch {
		// stop() is not clean in the mockup; the children are killed below
	}
	rmSync(serverPath, { recursive: true, force: true });
}
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.once(signal, () => process.exit(signal === "SIGINT" ? 130 : 143));
}

try {
	try {
		const fromScreeps = createRequire(require.resolve("screeps/package.json"));
		out.engine.engine = versionOf("@screeps/engine", fromScreeps);
	} catch {
		out.engine.engine = null;
	}
	const mockup = require("screeps-server-mockup");
	const ScreepsServer = mockup.ScreepsServer ?? mockup.default?.ScreepsServer;
	const port = await freePort();
	server = new ScreepsServer({
		path: serverPath,
		logdir: join(serverPath, "logs"),
		port,
	});
	// The mockup sets STORAGE_PORT (and possibly CLI_PORT) in process.env from its options; how
	// they are derived is [VERIFY at use-time] against the pinned SHA. Whatever they are, none
	// may land on the Steam server's game port (21025) or its unauthenticated CLI port (21026).
	const derived = {
		port,
		storage: process.env.STORAGE_PORT,
		cli: process.env.CLI_PORT,
	};
	const clash = Object.entries(derived).filter(([, value]) =>
		FORBIDDEN_PORTS.has(Number(value)),
	);
	if (clash.length > 0) {
		throw Object.assign(
			new Error(
				`refusing: sim ports ${JSON.stringify(derived)} collide with the Steam server (21025 game, 21026 CLI)`,
			),
			{ exitCode: 5 },
		);
	}
	out.ports = derived;

	const modulesDir = resolve(values["modules-dir"]);
	const modules = {};
	for (const entry of readdirSync(modulesDir)) {
		if (entry.endsWith(".js")) {
			modules[entry.slice(0, -3)] = readFileSync(
				join(modulesDir, entry),
				"utf8",
			);
		}
	}
	if (!("main" in modules)) {
		throw Object.assign(new Error(`no main.js in ${modulesDir}`), {
			exitCode: 5,
		});
	}

	await server.world.reset();
	await server.world.stubWorld();
	const bot = await server.world.addBot({
		username: "cells",
		room: values.room,
		x: Number(values.x),
		y: Number(values.y),
		modules,
	});
	// Console event shape differs across mockup versions: accept log arrays, strings and {error}.
	bot.on("console", (...args) => {
		for (const arg of args.flat()) {
			if (arg && typeof arg === "object" && "error" in arg) {
				out.consoleErrors.push(String(arg.error));
			} else if (typeof arg === "string") {
				out.logLines++;
				if (exceptionLike(arg)) {
					out.consoleErrors.push(arg);
				}
			}
		}
	});
	await server.start();
	out.tier = "sim-booted";

	const sampleEvery = Number(values["sample-every"]);
	for (let tick = 1; tick <= out.ticks.requested; tick++) {
		await server.tick();
		out.ticks.ran = tick;
		out.lastUsedCpu.push(Number(await bot.lastUsedCpu));
		if (tick % sampleEvery === 0 || tick === out.ticks.requested) {
			const memory = JSON.parse((await bot.memory) || "{}");
			out.samples.push({
				tick,
				creeps: Object.keys(memory.creeps ?? {}).length,
				memoryBytes: JSON.stringify(memory).length,
			});
		}
	}
	const finalMemory = JSON.parse((await bot.memory) || "{}");
	out.memory = finalMemory;
	out.memoryBytes = JSON.stringify(finalMemory).length;
	if (out.consoleErrors.length === 0) {
		out.tier = "sim-ticked";
	}
	process.stdout.write(`${JSON.stringify(out)}\n`);
	process.exitCode = out.consoleErrors.length === 0 ? 0 : 6;
} catch (error) {
	out.error = String(error?.stack ?? error).split("\n")[0];
	process.stdout.write(`${JSON.stringify(out)}\n`);
	process.exitCode = error?.exitCode ?? 5;
} finally {
	cleanup();
	// The mockup leaves forked engine processes behind; exit explicitly so they are torn down.
	setTimeout(() => process.exit(), 500).unref();
}
