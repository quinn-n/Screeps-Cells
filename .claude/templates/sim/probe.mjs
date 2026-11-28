#!/usr/bin/env node
// test/sim/probe.mjs: is the headless sim usable here? (installed by /setup --with-sim)
//   node --no-node-snapshot test/sim/probe.mjs
// JSON on stdout: {state: absent|unusable|ready, reason, versions, noNodeSnapshotRequired}.
// Exit: 0 ready, 4 absent, 5 unusable (same meanings as scripts/screeps.mjs).
// Read-only: loads modules and runs one trivial isolate; never installs or builds anything.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "package.json"));
const result = {
	state: "absent",
	reason: null,
	versions: { node: process.version },
	noNodeSnapshotRequired: null,
	execArgv: process.execArgv,
};

function done(state, reason) {
	result.state = state;
	result.reason = reason;
	process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	process.exitCode = state === "ready" ? 0 : state === "absent" ? 4 : 5;
}

function versionOf(name) {
	try {
		return JSON.parse(
			readFileSync(require.resolve(`${name}/package.json`), "utf8"),
		).version;
	} catch {
		return null;
	}
}

function firstLine(error) {
	return String(error?.message ?? error).split("\n")[0];
}

if (
	!existsSync(join(here, "package.json")) ||
	!existsSync(join(here, "node_modules"))
) {
	done("absent", "not installed (run /setup --with-sim)");
} else {
	result.versions.isolatedVm = versionOf("isolated-vm");
	result.versions.mockup = versionOf("screeps-server-mockup");
	result.versions.screeps = versionOf("screeps");
	try {
		const fromScreeps = createRequire(require.resolve("screeps/package.json"));
		result.versions.engine = JSON.parse(
			readFileSync(fromScreeps.resolve("@screeps/engine/package.json"), "utf8"),
		).version;
		result.versions.driver = JSON.parse(
			readFileSync(fromScreeps.resolve("@screeps/driver/package.json"), "utf8"),
		).version;
	} catch {
		result.versions.engine = null;
	}
	if (!process.execArgv.includes("--no-node-snapshot")) {
		done(
			"unusable",
			"probe must run as `node --no-node-snapshot test/sim/probe.mjs`",
		);
	} else {
		let stage = "isolated-vm";
		try {
			const ivm = require("isolated-vm");
			const isolate = new ivm.Isolate({ memoryLimit: 16 });
			const value = isolate
				.compileScriptSync("1 + 1")
				.runSync(isolate.createContextSync());
			isolate.dispose();
			if (value !== 2) {
				throw new Error(`isolate returned ${value}`);
			}
			stage = "screeps-server-mockup";
			const mockup = require("screeps-server-mockup");
			if (
				typeof (mockup.ScreepsServer ?? mockup.default?.ScreepsServer) !==
				"function"
			) {
				throw new Error("screeps-server-mockup exports no ScreepsServer");
			}
			// Is --no-node-snapshot still needed with this isolated-vm major? Try once without it.
			const probeChild = spawnSync(
				process.execPath,
				[
					"-e",
					"const ivm=require('isolated-vm');const i=new ivm.Isolate({memoryLimit:16});i.compileScriptSync('1').runSync(i.createContextSync());",
				],
				{ cwd: here, encoding: "utf8", timeout: 30000 },
			);
			result.noNodeSnapshotRequired = probeChild.status !== 0;
			done("ready", null);
		} catch (error) {
			done("unusable", `${stage} failed to load: ${firstLine(error)}`);
		}
	}
}
