#!/usr/bin/env node
// scripts/sync-dist.mjs: file-drop deploy of dist/ into a Steam-synced branch folder
// (installed by /setup; run by `npm run deploy:local` = build + `sync-dist.mjs ../cells-dist`).
//
//   node scripts/sync-dist.mjs <dest> [--dry-run]
//
// Refuses to run from a linked git worktree (its `git rev-parse --git-dir` differs from
// `--git-common-dir`), so a deploy only ever ships the main checkout's dist/, even when <dest> is
// an absolute path to the real branch folder. Then refuses unless <dest> exists, is outside every
// git checkout, and is a sibling of the main checkout (the parent of the common dir): that is the
// Steam server's scripts dir, where each depth-1 folder is a code branch. The sibling check alone
// does not cover worktrees. Never runs in CI. dist/ must be flat; <dest>
// must not contain subdirectories. Each file is written to a temporary non-.js name and renamed
// into place (the client never sees a half-written module), then depth-1 *.js files that are
// not in dist/ are deleted, so renamed or removed modules don't linger on the branch.
// Whether the Steam client propagates local deletions is recorded by /setup (probe P2).
//
// JSON plan/result on stdout. Exit: 0 ok, 2 usage, 3 refused.
import { spawnSync } from "node:child_process";
import {
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export class SyncRefused extends Error {
	constructor(message) {
		super(message);
		this.name = "SyncRefused";
		this.exitCode = 3;
	}
}

function findGitToplevel(start) {
	let dir = resolve(start);
	for (;;) {
		if (existsSync(join(dir, ".git"))) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

/**
 * Pure check: refuse unless `gitDir` and `commonDir` (absolute real paths from `git rev-parse
 * --git-dir` / `--git-common-dir`) are the same directory. A linked worktree has its own git dir
 * under <common>/worktrees/<name>, so the two differ there.
 * @param {{gitDir: string, commonDir: string}} dirs
 */
export function assertMainCheckout({ gitDir, commonDir }) {
	if (!gitDir || !commonDir) {
		throw new SyncRefused("could not determine the git directories");
	}
	if (resolve(gitDir) !== resolve(commonDir)) {
		throw new SyncRefused(
			`refusing to deploy from a linked worktree (git dir ${resolve(gitDir)} is not the common dir ${resolve(commonDir)}); deploy from the main checkout via /deploy`,
		);
	}
}

/**
 * Pure planning step (fs reads only).
 * @param {{distDir: string, dest: string, mainCheckout: string, env?: Record<string, string|undefined>}} input
 * @returns {{dest: string, copies: {name: string, from: string, to: string}[], deletions: string[]}}
 */
export function planSync({ distDir, dest, mainCheckout, env = process.env }) {
	if (env.CI || env.GITHUB_ACTIONS) {
		throw new SyncRefused(
			"sync-dist never runs in CI (CI/GITHUB_ACTIONS is set)",
		);
	}
	if (!dest) {
		throw new SyncRefused(
			"a destination folder is required (e.g. ../cells-dist)",
		);
	}
	const target = resolve(dest);
	if (!existsSync(target) || !statSync(target).isDirectory()) {
		throw new SyncRefused(
			`destination ${target} does not exist (create the branch folder via the Steam client first)`,
		);
	}
	const realTarget = realpathSync(target);
	const toplevel = findGitToplevel(realTarget);
	if (toplevel !== null) {
		throw new SyncRefused(
			`destination ${realTarget} is inside a git checkout (${toplevel}); refusing`,
		);
	}
	const realMain = realpathSync(resolve(mainCheckout));
	if (dirname(realTarget) !== dirname(realMain) || realTarget === realMain) {
		throw new SyncRefused(
			`destination ${realTarget} is not a sibling of the main checkout ${realMain}`,
		);
	}
	if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
		throw new SyncRefused(`no build at ${distDir}/ (run npm run build)`);
	}
	const copies = [];
	for (const entry of readdirSync(distDir)) {
		const from = join(distDir, entry);
		if (statSync(from).isDirectory()) {
			throw new SyncRefused(
				`dist/ contains a subdirectory (${entry}/); Screeps modules are flat`,
			);
		}
		if (!entry.endsWith(".js")) {
			throw new SyncRefused(`dist/ contains a non-module file (${entry})`);
		}
		copies.push({ name: entry, from, to: join(realTarget, entry) });
	}
	if (!copies.some((c) => c.name === "main.js")) {
		throw new SyncRefused("dist/ has no main.js");
	}
	const keep = new Set(copies.map((c) => c.name));
	const deletions = [];
	for (const entry of readdirSync(realTarget)) {
		const full = join(realTarget, entry);
		if (statSync(full).isDirectory()) {
			throw new SyncRefused(
				`destination contains a subdirectory (${entry}/); not a plain branch folder`,
			);
		}
		if (entry.endsWith(".js") && !keep.has(entry)) {
			deletions.push(full);
		}
	}
	return { dest: realTarget, copies, deletions };
}

export function applySync(plan) {
	for (const copy of plan.copies) {
		const temp = join(plan.dest, `.${copy.name}.${process.pid}.tmp`);
		writeFileSync(temp, readFileSync(copy.from));
		renameSync(temp, copy.to);
	}
	for (const file of plan.deletions) {
		rmSync(file, { force: true });
	}
}

/** The git dir and common dir of the cwd's checkout, as absolute real paths. */
function gitDirs() {
	const result = spawnSync(
		"git",
		["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
		{ encoding: "utf8" },
	);
	if (result.status !== 0) {
		throw new SyncRefused(
			"not inside a git checkout (git rev-parse --git-dir --git-common-dir failed)",
		);
	}
	const [gitDir, commonDir] = result.stdout.trim().split(/\r?\n/);
	if (!gitDir || !commonDir) {
		throw new SyncRefused("could not determine the git directories");
	}
	return { gitDir: realpathSync(gitDir), commonDir: realpathSync(commonDir) };
}

function main(argv) {
	const args = argv.filter((a) => a !== "--dry-run");
	const dryRun = args.length !== argv.length;
	if (args.length !== 1 || args[0].startsWith("-")) {
		process.stderr.write(
			"usage: node scripts/sync-dist.mjs <dest> [--dry-run]\n",
		);
		return 2;
	}
	try {
		const dirs = gitDirs();
		assertMainCheckout(dirs);
		const repoRoot = findGitToplevel(process.cwd()) ?? process.cwd();
		const plan = planSync({
			distDir: join(repoRoot, "dist"),
			dest: args[0],
			mainCheckout: dirname(dirs.commonDir),
		});
		if (!dryRun) {
			applySync(plan);
		}
		process.stdout.write(
			`${JSON.stringify({ dryRun, dest: plan.dest, copied: plan.copies.map((c) => c.name), deleted: plan.deletions }, null, 2)}\n`,
		);
		return 0;
	} catch (error) {
		process.stdout.write(
			`${JSON.stringify({ error: String(error.message), exitCode: error.exitCode ?? 1 })}\n`,
		);
		return error.exitCode ?? 1;
	}
}

const entry = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
	process.exitCode = main(process.argv.slice(2));
}
