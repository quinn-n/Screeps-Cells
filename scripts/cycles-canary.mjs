#!/usr/bin/env node
// cycles-canary.mjs: proves the cycle gate can still fail (npm run cycles).
//
// The real cycle check is Biome `suspicious/noImportCycles` (ignoreTypes:true) inside
// `npm run lint`, backed by the smoke harness's strict require. A cycle tool that silently
// stops seeing edges (madge under TS 7 processed 0 files and "passed") is worse than none,
// so this canary runs Biome over a committed fixture with a known runtime cycle and a known
// type-only cycle:
//   test/fixtures/cycle-canary/cycle  -> must exit 1 with a noImportCycles diagnostic
//   test/fixtures/cycle-canary/types  -> must exit 0
// The fixture has its own root biome.json; the repo's root biome.json force-ignores
// test/fixtures, so `biome ci .` never sees it as a nested root. Biome is run with cwd set to
// the fixture so it discovers the fixture's config first. /setup verifies that behaviour once
// (a wrong config would surface here as an expectation failure, never as a silent pass).
//
// Exit codes: 0 = canary behaves (gate is live), 1 = canary failed (gate cannot be trusted).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = join(repoRoot, "test", "fixtures", "cycle-canary");
const biome = join(repoRoot, "node_modules", ".bin", "biome");

function fail(message) {
	console.error(`cycles-canary: FAIL: ${message}`);
	process.exit(1);
}

if (!existsSync(biome)) {
	fail(`Biome binary not found at ${biome}. Run \`npm ci\` first.`);
}
if (!existsSync(join(fixtureDir, "biome.json"))) {
	fail(`fixture config missing: ${join(fixtureDir, "biome.json")}`);
}

function lint(subdir) {
	const result = spawnSync(
		biome,
		["lint", "--colors=off", "--max-diagnostics=20", subdir],
		{ cwd: fixtureDir, encoding: "utf8" },
	);
	if (result.error) {
		fail(`could not run Biome: ${result.error.message}`);
	}
	return {
		status: result.status,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
	};
}

const runtime = lint("cycle");
if (runtime.status !== 1 || !runtime.output.includes("noImportCycles")) {
	console.error(runtime.output);
	fail(
		`expected exit 1 with a noImportCycles diagnostic for the runtime cycle, got exit ${runtime.status}. The cycle gate would not catch a real cycle.`,
	);
}

const typeOnly = lint("types");
if (typeOnly.status !== 0) {
	console.error(typeOnly.output);
	fail(
		`expected exit 0 for the type-only cycle (ignoreTypes:true), got exit ${typeOnly.status}.`,
	);
}

console.log(
	"cycles-canary: ok (runtime cycle detected, type-only cycle ignored)",
);
