#!/usr/bin/env node
// scripts/screeps.mjs: the only way the studio talks to a Screeps server (installed by /setup).
//
// Node 24 built-ins (fetch, WebSocket, zlib) + `yaml` (loaded lazily, only to read the SS3 file).
// JSON on stdout, logs on stderr, tokens never printed. Read-only subcommands: probe, branches,
// code-get, verify, memory-get, time, console-tail. Teardown: restore. Mutating (ask-prompted):
// upload, clone, activate, session. Run `node scripts/screeps.mjs --help`.
//
// Safety model (also enforced by settings.json deny rules and the guard-screeps-commands hook):
//   - ENDPOINTS is a frozen allow-list; nothing else is ever requested. Destructive endpoints
//     (respawn, delete-branch, console/memory/memory-segment POST, place-spawn, game add/create/
//     remove, account endpoints) are absent by design. Adding one is a Critical review item.
//   - Every POST /api/user/code carries an explicit `branch` (omitting it hits $activeWorld).
//   - Official servers (screeps.com, main/season/ptr) need SCREEPS_ALLOW_OFFICIAL=1 AND a TTY y/N.
//   - upload/clone/activate/session refuse when CI or GITHUB_ACTIONS is set.
//   - The server CLI port is never contacted (the default, every CLI port recorded in CLAUDE.md
//     Project specifics, and any extra in SCREEPS_CLI_PORTS); tick rate and Memory are never
//     written.
//
// Exit codes: 0 ok, 2 usage, 3 refused, 4 absent, 5 unusable, 6 test-failure, 75 lease timeout.
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync, inflateSync } from "node:zlib";

export const EXIT = Object.freeze({
	OK: 0,
	USAGE: 2,
	REFUSED: 3,
	ABSENT: 4,
	UNUSABLE: 5,
	TEST_FAILURE: 6,
	LEASE_TIMEOUT: 75,
});

/** The complete set of HTTP/websocket endpoints this script may touch. */
export const ENDPOINTS = Object.freeze({
	version: Object.freeze({ method: "GET", path: "/api/version", auth: false }),
	authmod: Object.freeze({ method: "GET", path: "/api/authmod", auth: false }),
	stats: Object.freeze({ method: "GET", path: "/stats", auth: false }),
	signin: Object.freeze({
		method: "POST",
		path: "/api/auth/signin",
		auth: false,
	}),
	me: Object.freeze({ method: "GET", path: "/api/auth/me", auth: true }),
	worldStatus: Object.freeze({
		method: "GET",
		path: "/api/user/world-status",
		auth: true,
	}),
	branches: Object.freeze({
		method: "GET",
		path: "/api/user/branches",
		auth: true,
	}),
	codeGet: Object.freeze({ method: "GET", path: "/api/user/code", auth: true }),
	codePost: Object.freeze({
		method: "POST",
		path: "/api/user/code",
		auth: true,
	}),
	cloneBranch: Object.freeze({
		method: "POST",
		path: "/api/user/clone-branch",
		auth: true,
	}),
	setActiveBranch: Object.freeze({
		method: "POST",
		path: "/api/user/set-active-branch",
		auth: true,
	}),
	memoryGet: Object.freeze({
		method: "GET",
		path: "/api/user/memory",
		auth: true,
	}),
	time: Object.freeze({ method: "GET", path: "/api/game/time", auth: false }),
	socket: Object.freeze({
		method: "WS",
		path: "/socket/websocket",
		auth: true,
	}),
});

export const TIERS = Object.freeze([
	"reachable",
	"uploaded",
	"ticked-clean",
	"outcome-asserted",
]);
export const ISOLATIONS = Object.freeze({
	"shared-colony": "ticked-clean",
	disposable: "outcome-asserted",
	"isolated-user": "outcome-asserted",
});
/** Values set-active-branch accepts, as observed in backend-local source (user.js); verify on upgrade. */
export const ACTIVE_NAME = "activeWorld";
export const MAX_CODE_BYTES = 5 * 1024 * 1024;
export const MAX_BRANCHES = 30;
export const MAX_BRANCH_NAME = 30;
const OFFICIAL_NAMES = new Set(["main", "season", "ptr", "official"]);
const ASSERT_OPS = new Set(["exists", "equals", "gte", "lte", "countGte"]);
const LEASE_STALE_MS = 45 * 60 * 1000;

export class ScreepsError extends Error {
	constructor(message, exitCode, details = {}) {
		super(message);
		this.name = "ScreepsError";
		this.exitCode = exitCode;
		this.details = details;
	}
}

const refuse = (message, details) =>
	new ScreepsError(message, EXIT.REFUSED, details);

// ---------------------------------------------------------------------------------------------
// Secrets and output
// ---------------------------------------------------------------------------------------------
const knownSecrets = new Set();

export function registerSecret(value) {
	if (typeof value === "string" && value.length >= 4) {
		knownSecrets.add(value);
	}
}

/** Remove every known secret and any token/password-looking assignment from text. */
export function redact(text, secrets = []) {
	let out = String(text);
	for (const secret of [...knownSecrets, ...secrets]) {
		if (typeof secret === "string" && secret.length >= 4) {
			out = out.split(secret).join("[REDACTED]");
		}
	}
	return out
		.replace(
			/(x-token|x-server-password|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
			"$1$2[REDACTED]",
		)
		.replace(/("?(?:token|password)"?\s*[:=]\s*"?)[^\s"',}]+/gi, "$1[REDACTED]")
		.replace(/\bauth (ok )?[A-Za-z0-9+/=_-]{8,}/g, "auth $1[REDACTED]");
}

export function formatError(error, secrets = []) {
	const message =
		error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return redact(message, secrets);
}

function log(message) {
	process.stderr.write(`${redact(message)}\n`);
}

function emit(result) {
	process.stdout.write(`${redact(JSON.stringify(result, null, 2))}\n`);
}

// ---------------------------------------------------------------------------------------------
// Config (SS3 unified credentials file) and refusals
// ---------------------------------------------------------------------------------------------
export function resolveConfigPath(env = process.env, home = homedir()) {
	if (env.SCREEPS_CONFIG) {
		return resolve(env.SCREEPS_CONFIG);
	}
	return join(home, ".config", "screeps", "config.yaml");
}

/** Nearest directory at or above `start` containing a `.git` entry, or null. */
export function findGitToplevel(start) {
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

/** Credentials must live outside every git checkout and outside the Steam-synced scripts dir. */
export function assertConfigOutsideRepo(configPath) {
	const full = resolve(configPath);
	const toplevel = findGitToplevel(dirname(full));
	if (toplevel !== null) {
		throw refuse(
			`refusing a credentials file inside a git checkout (${toplevel}); keep it at ~/.config/screeps/config.yaml or $SCREEPS_CONFIG outside any repo`,
		);
	}
	if (/[\\/]Screeps[\\/]scripts[\\/]/.test(full)) {
		throw refuse(
			"refusing a credentials file inside the Steam Screeps scripts directory (it syncs)",
		);
	}
	return full;
}

export function parseServers(doc) {
	const servers = doc && typeof doc === "object" ? doc.servers : undefined;
	if (!servers || typeof servers !== "object") {
		throw new ScreepsError(
			"credentials file has no `servers:` map (SS3 format)",
			EXIT.UNUSABLE,
			{ reason: "no-credentials" },
		);
	}
	return servers;
}

async function loadServer(name, env = process.env) {
	const configPath = assertConfigOutsideRepo(resolveConfigPath(env));
	if (!existsSync(configPath)) {
		throw new ScreepsError(
			`no credentials file at ${configPath}`,
			EXIT.UNUSABLE,
			{ reason: "no-credentials" },
		);
	}
	let YAML;
	try {
		YAML = await import("yaml");
	} catch {
		throw new ScreepsError(
			"the `yaml` devDependency is not installed (run npm ci)",
			EXIT.UNUSABLE,
			{ reason: "no-yaml" },
		);
	}
	const servers = parseServers(
		(YAML.default ?? YAML).parse(readFileSync(configPath, "utf8")),
	);
	const entry = servers[name];
	if (!entry || typeof entry !== "object" || !entry.host) {
		throw new ScreepsError(
			`server '${name}' not found in the credentials file`,
			EXIT.UNUSABLE,
			{ reason: "no-credentials" },
		);
	}
	for (const secret of [entry.token, entry.password]) {
		registerSecret(secret);
	}
	return normalizeServer(name, entry);
}

export function normalizeServer(name, entry) {
	const secure = Boolean(entry.secure);
	const port = Number(entry.port ?? (secure ? 443 : 21025));
	return {
		name,
		host: String(entry.host),
		port,
		secure,
		path: entry.path ? String(entry.path).replace(/\/$/, "") : "",
		token: entry.token,
		username: entry.username,
		password: entry.password,
	};
}

export function isOfficialServer(server) {
	return (
		OFFICIAL_NAMES.has(String(server.name)) ||
		/(^|\.)screeps\.com$/i.test(String(server.host)) ||
		/^\/(season|ptr)\b/.test(String(server.path ?? ""))
	);
}

/** Pure check: { allowed, needsPrompt, reason }. Official needs the env flag AND a TTY. */
export function officialDecision(
	server,
	{ env = process.env, isTTY = Boolean(process.stdin.isTTY) } = {},
) {
	if (!isOfficialServer(server)) {
		return { allowed: true, needsPrompt: false, reason: null };
	}
	if (env.SCREEPS_ALLOW_OFFICIAL !== "1") {
		return {
			allowed: false,
			needsPrompt: false,
			reason:
				"official server: set SCREEPS_ALLOW_OFFICIAL=1 in your own terminal (never from Claude or CI)",
		};
	}
	if (!isTTY) {
		return {
			allowed: false,
			needsPrompt: false,
			reason:
				"official server: an interactive terminal (TTY) confirmation is required",
		};
	}
	return { allowed: true, needsPrompt: true, reason: null };
}

async function assertOfficialAllowed(server, subcommand) {
	const decision = officialDecision(server);
	if (!decision.allowed) {
		throw refuse(decision.reason);
	}
	if (decision.needsPrompt) {
		const rl = createInterface({
			input: process.stdin,
			output: process.stderr,
		});
		const answer = await rl.question(
			`About to run '${subcommand}' against the OFFICIAL server '${server.name}'. Type y to continue: `,
		);
		rl.close();
		if (answer.trim().toLowerCase() !== "y") {
			throw refuse("official server: not confirmed");
		}
	}
}

export function refuseInCi(subcommand, env = process.env) {
	if (env.CI || env.GITHUB_ACTIONS) {
		throw refuse(`'${subcommand}' never runs in CI (CI/GITHUB_ACTIONS is set)`);
	}
}

export function assertBranchName(name) {
	if (typeof name !== "string" || name.length === 0) {
		throw new ScreepsError("a branch name is required (--branch)", EXIT.USAGE);
	}
	if (
		name.length > MAX_BRANCH_NAME ||
		name.startsWith("$") ||
		/^tutorial-\d$/.test(name)
	) {
		throw refuse(
			`invalid branch name '${name}' (≤ ${MAX_BRANCH_NAME} chars, no leading $, not tutorial-N)`,
		);
	}
	return name;
}

// ---------------------------------------------------------------------------------------------
// Modules (dist/) and upload body
// ---------------------------------------------------------------------------------------------
/** Read a flat dist/ into {name: source}; refuse anything the server would mangle. */
export function collectDistModules(distDir = "dist", srcDir = "src") {
	if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
		throw refuse(`no build at ${distDir}/ (run npm run build)`);
	}
	const modules = {};
	const problems = [];
	for (const entry of readdirSync(distDir)) {
		const full = join(distDir, entry);
		if (statSync(full).isDirectory()) {
			problems.push(`subdirectory ${entry}/ (Screeps modules are flat)`);
		} else if (entry.endsWith(".wasm")) {
			problems.push(
				`${entry}: binary modules are out of scope (wire format unverified)`,
			);
		} else if (!entry.endsWith(".js")) {
			problems.push(`unexpected file ${entry}`);
		} else {
			const name = entry.slice(0, -3);
			if (name.startsWith("$")) {
				problems.push(
					`${entry}: names starting with $ are dropped by the server`,
				);
			}
			modules[name] = readFileSync(full, "utf8");
		}
	}
	if (existsSync(srcDir)) {
		const sources = new Set(
			readdirSync(srcDir)
				.filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
				.map((f) => f.slice(0, -3)),
		);
		for (const name of Object.keys(modules)) {
			if (!sources.has(name)) {
				problems.push(
					`stale module ${name}.js has no src/${name}.ts (run npm run build for a clean dist)`,
				);
			}
		}
	}
	if (!("main" in modules)) {
		problems.push("no main.js");
	}
	const bytes = JSON.stringify(modules).length;
	if (bytes > MAX_CODE_BYTES) {
		problems.push(`payload ${bytes} B exceeds the 5 MB code limit`);
	}
	if (problems.length > 0) {
		throw refuse(`dist/ is not uploadable: ${problems.join("; ")}`, {
			problems,
		});
	}
	return { modules, bytes };
}

/** The ONLY way an upload body is built: `branch` is always present. */
export function buildUploadBody(branch, modules) {
	if (typeof branch !== "string" || branch.length === 0) {
		throw new ScreepsError(
			"refusing to build an upload without an explicit branch (the server would default to the active branch)",
			EXIT.REFUSED,
		);
	}
	if (
		!modules ||
		typeof modules !== "object" ||
		Object.keys(modules).length === 0
	) {
		throw new ScreepsError("refusing an empty module set", EXIT.REFUSED);
	}
	return { branch, modules: { ...modules } };
}

export function diffModules(expected, actual) {
	const missing = Object.keys(expected).filter((n) => !(n in actual));
	const extra = Object.keys(actual).filter((n) => !(n in expected));
	const differing = Object.keys(expected).filter(
		(n) => n in actual && actual[n] !== expected[n],
	);
	return {
		match: missing.length + extra.length + differing.length === 0,
		missing,
		extra,
		differing,
	};
}

// ---------------------------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------------------------
export function baseUrl(server) {
	return `${server.secure ? "https" : "http"}://${server.host}:${server.port}${server.path ?? ""}`;
}

export function decodeGz(data) {
	if (typeof data !== "string" || !data.startsWith("gz:")) {
		return data;
	}
	const bytes = Buffer.from(data.slice(3), "base64");
	const raw =
		bytes[0] === 0x1f && bytes[1] === 0x8b
			? gunzipSync(bytes)
			: inflateSync(bytes);
	return raw.toString("utf8");
}

/** True for 127.0.0.0/8, ::1 and localhost: the only hosts plain http may carry credentials to. */
export function isLoopbackHost(host) {
	const h = String(host)
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	return (
		h === "localhost" ||
		h === "::1" ||
		/^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)
	);
}

/** Refuse to send tokens/passwords over plain http to anything but loopback (no override). */
export function assertTransportSafe(server) {
	if (!server.secure && !isLoopbackHost(server.host)) {
		throw refuse(
			`refusing to send credentials over plain http to ${server.host}; use an https (secure: true) server entry or a loopback host`,
		);
	}
	return server;
}

/** The server CLI port everyone assumes (game port + 1). Always refused, whatever else is listed. */
export const DEFAULT_CLI_PORT = 21026;
const GAME_PORT = 21025;

/**
 * CLI ports recorded in a CLAUDE.md, parsed exactly like .claude/hooks/guard-screeps-commands.sh:
 * on each line naming "CLI port", take the text after its last mention, cut it at the first ';'
 * or '|', drop host:port pairs and dates, then keep whole 4-5 digit numbers in 1024-65535 other
 * than the game port. So "P6", "port + 1" or "127.0.0.1:21025" never yield a port.
 */
export function parseCliPorts(markdown) {
	const ports = new Set();
	for (const line of String(markdown).split("\n")) {
		if (!/cli port/i.test(line)) {
			continue;
		}
		const tail = line
			.replace(/.*cli port/i, "")
			.replace(/[;|].*/, "")
			.replace(/[0-9.]+:[0-9]+/g, "")
			.replace(/[0-9]{4}-[0-9]{2}(-[0-9]{2})?/g, "");
		for (const digits of tail.match(/[0-9]+/g) ?? []) {
			const port = Number(digits);
			if (
				/^[0-9]{4,5}$/.test(digits) &&
				port >= 1024 &&
				port <= 65535 &&
				port !== GAME_PORT
			) {
				ports.add(port);
			}
		}
	}
	return ports;
}

/** CLAUDE.md of this checkout and of the main checkout (the hook reads the same two). */
function defaultClaudeMdPaths() {
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const paths = [join(repoRoot, "CLAUDE.md")];
	const git = spawnSync(
		"git",
		["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
		{ encoding: "utf8" },
	);
	const common = git.status === 0 ? git.stdout.trim() : "";
	if (common !== "" && basename(common) === ".git") {
		paths.push(join(dirname(common), "CLAUDE.md"));
	}
	return [...new Set(paths)];
}

/**
 * Every port this script refuses to contact: DEFAULT_CLI_PORT, the CLI ports recorded in each
 * readable CLAUDE.md, and any listed in SCREEPS_CLI_PORTS (comma/space separated). Sources only
 * ever add ports; an unreadable CLAUDE.md is skipped, never fatal.
 */
export function loadCliPorts({
	claudeMdPaths = defaultClaudeMdPaths(),
	env = process.env,
	readFile = (path) => readFileSync(path, "utf8"),
} = {}) {
	const ports = new Set([DEFAULT_CLI_PORT]);
	for (const path of claudeMdPaths) {
		let text;
		try {
			text = readFile(path);
		} catch {
			continue;
		}
		for (const port of parseCliPorts(text)) {
			ports.add(port);
		}
	}
	for (const item of String(env.SCREEPS_CLI_PORTS ?? "").split(/[\s,]+/)) {
		const port = Number(item);
		if (/^[0-9]{1,5}$/.test(item) && port >= 1 && port <= 65535) {
			ports.add(port);
		}
	}
	return ports;
}

/** Refuse (exit 3) a server entry whose port is a CLI port; runs before any network contact. */
export function assertNotCliPort(server, ports = loadCliPorts()) {
	const port = Number(server.port);
	if (ports.has(port)) {
		throw refuse(
			`port ${port} is a server CLI port (default, CLAUDE.md Project specifics or SCREEPS_CLI_PORTS); this script never contacts it`,
		);
	}
	return server;
}

/** Every fetch goes through this: redirects are errors, so credential headers never follow one. */
export function buildFetchInit({ method, headers, body, timeoutMs }) {
	return {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		redirect: "error",
		signal: AbortSignal.timeout(timeoutMs),
	};
}

/** A server-supplied module name as a safe artifact file name (no path separators, no dot-names). */
export function safeArtifactName(name) {
	const cleaned = String(name).replace(/[^A-Za-z0-9._-]/g, "_");
	if (cleaned === "" || cleaned === "." || cleaned === "..") {
		throw refuse(
			`refusing unsafe module name ${JSON.stringify(String(name))} for an artifact file`,
		);
	}
	return cleaned;
}

class Client {
	constructor(server, { timeoutMs = 10000 } = {}) {
		assertNotCliPort(server);
		assertTransportSafe(server);
		this.server = server;
		this.timeoutMs = timeoutMs;
		this.token = server.token;
		this.userId = undefined;
		this.username = server.username;
	}

	async request(endpointKey, { query, body, timeoutMs } = {}) {
		const endpoint = ENDPOINTS[endpointKey];
		if (!endpoint || endpoint.method === "WS") {
			throw new ScreepsError(
				`endpoint '${endpointKey}' is not allow-listed`,
				EXIT.REFUSED,
			);
		}
		const url = new URL(baseUrl(this.server) + endpoint.path);
		for (const [key, value] of Object.entries(query ?? {})) {
			if (value !== undefined) {
				url.searchParams.set(key, String(value));
			}
		}
		const headers = { "content-type": "application/json" };
		if (endpoint.auth) {
			if (!this.token) {
				throw new ScreepsError("not authenticated", EXIT.UNUSABLE, {
					reason: "auth-failed",
				});
			}
			headers["x-token"] = this.token;
			headers["x-username"] = this.username || "screeps-bot-studio";
		}
		if (process.env.SCREEPS_SERVER_PASSWORD) {
			registerSecret(process.env.SCREEPS_SERVER_PASSWORD);
			headers["x-server-password"] = process.env.SCREEPS_SERVER_PASSWORD;
		}
		let response;
		try {
			response = await fetch(
				url,
				buildFetchInit({
					method: endpoint.method,
					headers,
					body,
					timeoutMs: timeoutMs ?? this.timeoutMs,
				}),
			);
		} catch (error) {
			throw new ScreepsError(
				`server unreachable: ${formatError(error)}`,
				EXIT.ABSENT,
				{ reason: "server-not-running" },
			);
		}
		const rotated = response.headers.get("x-token");
		if (rotated) {
			registerSecret(rotated);
			this.token = rotated;
		}
		const text = await response.text();
		let json;
		try {
			json = text ? JSON.parse(text) : {};
		} catch {
			json = { raw: text.slice(0, 200) };
		}
		if (response.status === 401) {
			throw new ScreepsError("authentication rejected", EXIT.UNUSABLE, {
				reason: "auth-failed",
				status: 401,
			});
		}
		if (!response.ok || (json && typeof json === "object" && json.error)) {
			throw new ScreepsError(
				`${endpoint.method} ${endpoint.path} failed (${response.status}): ${redact(json?.error ?? text.slice(0, 200))}`,
				EXIT.UNUSABLE,
				{ status: response.status, error: json?.error },
			);
		}
		return json;
	}

	async authenticate() {
		if (!this.token) {
			if (!this.server.username || !this.server.password) {
				throw new ScreepsError(
					"no token and no username/password in the credentials entry",
					EXIT.UNUSABLE,
					{ reason: "no-credentials" },
				);
			}
			const result = await this.request("signin", {
				body: { email: this.server.username, password: this.server.password },
			});
			if (!result.token) {
				throw new ScreepsError("sign-in returned no token", EXIT.UNUSABLE, {
					reason: "auth-failed",
				});
			}
			registerSecret(result.token);
			this.token = result.token;
		}
		const me = await this.request("me");
		this.userId = String(me._id);
		this.username = me.username || this.username;
		return me;
	}

	async branchList() {
		const result = await this.request("branches");
		return (result.list ?? []).map((b) => ({
			branch: b.branch,
			activeWorld: Boolean(b.activeWorld),
			activeSim: Boolean(b.activeSim),
			modules: b.modules ? Object.keys(b.modules).length : 0,
			timestamp: b.timestamp ?? null,
		}));
	}

	async gameTime() {
		const result = await this.request("time");
		return Number(result.time);
	}
}

export function activeBranchOf(list) {
	return list.find((b) => b.activeWorld)?.branch ?? null;
}

async function connect(serverName) {
	const server = await loadServer(serverName);
	return new Client(server);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Console websocket (read-only: subscribe to console and cpu)
// ---------------------------------------------------------------------------------------------
export function parseSocketFrame(raw) {
	const text = decodeGz(String(raw));
	if (!text.startsWith("[")) {
		return { control: text };
	}
	try {
		const [channel, data] = JSON.parse(text);
		return { channel, data };
	} catch {
		return { control: text };
	}
}

export function looksLikeException(message) {
	return /(^|\n)\s*(Error|TypeError|ReferenceError|RangeError|SyntaxError)\b|\n\s+at\s/.test(
		String(message),
	);
}

class ConsoleWatch {
	constructor(client) {
		this.client = client;
		this.logs = [];
		this.errors = [];
		this.cpu = [];
		this.socket = undefined;
	}

	open(timeoutMs = 10000) {
		const url =
			baseUrl(this.client.server).replace(/^http/, "ws") +
			ENDPOINTS.socket.path;
		return new Promise((resolvePromise, rejectPromise) => {
			// The WHATWG WebSocket handshake fails on any non-101 response, so a redirect is never
			// followed; the token is only sent after the socket is open (auth <token>), and
			// assertTransportSafe already restricted plain ws: to loopback.
			const socket = new WebSocket(url);
			this.socket = socket;
			const timer = setTimeout(
				() =>
					rejectPromise(
						new ScreepsError("websocket auth timed out", EXIT.UNUSABLE, {
							reason: "auth-failed",
						}),
					),
				timeoutMs,
			);
			socket.addEventListener("open", () =>
				socket.send(`auth ${this.client.token}`),
			);
			socket.addEventListener("error", () => {
				clearTimeout(timer);
				rejectPromise(
					new ScreepsError("websocket connection failed", EXIT.ABSENT, {
						reason: "server-not-running",
					}),
				);
			});
			socket.addEventListener("message", (event) => {
				const frame = parseSocketFrame(event.data);
				if (frame.control !== undefined) {
					if (frame.control.startsWith("auth ok")) {
						const rotated = frame.control.slice("auth ok ".length).trim();
						if (rotated) {
							registerSecret(rotated);
						}
						socket.send(`subscribe user:${this.client.userId}/console`);
						socket.send(`subscribe user:${this.client.userId}/cpu`);
						clearTimeout(timer);
						resolvePromise();
					} else if (frame.control.startsWith("auth failed")) {
						clearTimeout(timer);
						rejectPromise(
							new ScreepsError("websocket auth failed", EXIT.UNUSABLE, {
								reason: "auth-failed",
							}),
						);
					}
					return;
				}
				this.onEvent(frame.channel, frame.data);
			});
		});
	}

	onEvent(channel, data) {
		const at = Date.now();
		if (/\/console$/.test(channel)) {
			if (data?.error) {
				this.errors.push({ at, message: redact(String(data.error)) });
			}
			for (const line of data?.messages?.log ?? []) {
				const message = redact(String(line));
				this.logs.push({ at, message });
				if (looksLikeException(message)) {
					this.errors.push({ at, message });
				}
			}
		} else if (/\/cpu$/.test(channel)) {
			this.cpu.push({ at, cpu: data?.cpu, memory: data?.memory });
		}
	}

	close() {
		try {
			this.socket?.close();
		} catch {
			// already closed
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Lease, restore record, assertions, tiers
// ---------------------------------------------------------------------------------------------
export function leasePaths(server, user, env = process.env) {
	const root = join(
		env.XDG_RUNTIME_DIR || env.TMPDIR || "/tmp",
		"claude-screeps-locks",
	);
	const key = `${server.host}_${server.port}_${user || "user"}`.replace(
		/[^A-Za-z0-9._-]/g,
		"_",
	);
	return {
		root,
		lock: join(root, `${key}.lock`),
		owner: join(root, `${key}.owner`),
		meta: join(root, `${key}.meta`),
		restore: join(root, `${key}.restore.json`),
	};
}

function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}

/**
 * Stale = owner PID dead AND the lock older than 45 min. `restore` (crash teardown) passes
 * deadOwnerOnThisHost: a lease whose owner process provably died on this machine is reclaimable
 * at once, so a crashed session's scratch branch doesn't stay live for 45 minutes.
 */
export function isLeaseStale(
	paths,
	now = Date.now(),
	{ deadOwnerOnThisHost = false } = {},
) {
	let owner;
	try {
		owner = JSON.parse(readFileSync(paths.owner, "utf8"));
	} catch {
		owner = undefined;
	}
	const pidDead =
		!owner || !Number.isInteger(owner.pid) || !pidAlive(owner.pid);
	let mtime = now;
	try {
		mtime = statSync(paths.lock).mtimeMs;
	} catch {
		return true;
	}
	if (deadOwnerOnThisHost && owner && owner.host === hostname() && pidDead) {
		return true;
	}
	return pidDead && now - mtime > LEASE_STALE_MS;
}

export function leaseHeldByOther(paths) {
	if (!existsSync(paths.lock)) {
		return false;
	}
	try {
		const owner = JSON.parse(readFileSync(paths.owner, "utf8"));
		return owner.pid !== process.pid && !isLeaseStale(paths);
	} catch {
		return !isLeaseStale(paths);
	}
}

async function acquireLease(
	paths,
	meta,
	{
		timeoutMs = 30 * 60 * 1000,
		pollMs = 10000,
		deadOwnerOnThisHost = false,
	} = {},
) {
	mkdirSync(paths.root, { recursive: true, mode: 0o700 });
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			mkdirSync(paths.lock);
			writeFileSync(
				paths.owner,
				JSON.stringify({
					pid: process.pid,
					host: hostname(),
					startedAt: new Date().toISOString(),
				}),
			);
			writeFileSync(paths.meta, JSON.stringify(meta));
			return () => releaseLease(paths);
		} catch (error) {
			if (error.code !== "EEXIST") {
				throw error;
			}
		}
		if (isLeaseStale(paths, Date.now(), { deadOwnerOnThisHost })) {
			log("lease: removing a stale lease (owner process is dead)");
			rmSync(paths.lock, { recursive: true, force: true });
			rmSync(paths.owner, { force: true });
			rmSync(paths.meta, { force: true });
			continue;
		}
		if (Date.now() >= deadline) {
			throw new ScreepsError(
				"lease timeout: another session holds this server",
				EXIT.LEASE_TIMEOUT,
				{ reason: "lease-timeout", retryable: true },
			);
		}
		log(
			`lease: held by another session; waiting ${Math.round(pollMs / 1000)} s`,
		);
		await sleep(pollMs);
	}
}

function releaseLease(paths) {
	try {
		const owner = JSON.parse(readFileSync(paths.owner, "utf8"));
		if (owner.pid !== process.pid) {
			return;
		}
	} catch {
		// no owner file: nothing of ours to release beyond the dir
	}
	rmSync(paths.owner, { force: true });
	rmSync(paths.meta, { force: true });
	rmSync(paths.lock, { recursive: true, force: true });
}

/** Re-activate the branch a pending restore record names, read it back, clear only on success. */
async function performRestore(client, paths) {
	if (!existsSync(paths.restore)) {
		return { hadRecord: false };
	}
	const record = JSON.parse(readFileSync(paths.restore, "utf8"));
	const target = assertBranchName(record.originalActive);
	await client.request("setActiveBranch", {
		body: { branch: target, activeName: ACTIVE_NAME },
	});
	const active = activeBranchOf(await client.branchList());
	const readBack = active === target;
	if (readBack) {
		rmSync(paths.restore, { force: true });
	}
	return { hadRecord: true, active, expected: target, readBack };
}

export function getPath(root, dotted) {
	let current = root;
	for (const part of String(dotted).split(".").filter(Boolean)) {
		if (current === null || typeof current !== "object" || !(part in current)) {
			return { found: false, value: undefined };
		}
		current = current[part];
	}
	return { found: true, value: current };
}

/** Data-only outcome assertions: {assertions:[{id, memoryPath, op, value}]}. */
export function evaluateAssertions(memory, spec) {
	const list = Array.isArray(spec?.assertions) ? spec.assertions : null;
	if (list === null) {
		throw new ScreepsError(
			'assert file must be {"assertions": [...]}',
			EXIT.USAGE,
		);
	}
	return list.map((a) => {
		const base = {
			id: String(a.id ?? "?"),
			memoryPath: a.memoryPath,
			op: a.op,
		};
		if (!ASSERT_OPS.has(a.op)) {
			return {
				...base,
				status: "unevaluated",
				detail: `unsupported op '${a.op}'`,
			};
		}
		const { found, value } = getPath(memory, a.memoryPath);
		if (a.op === "exists") {
			return { ...base, status: found ? "held" : "failed", actual: found };
		}
		if (!found) {
			return { ...base, status: "unevaluated", detail: "path absent" };
		}
		let held;
		let actual = value;
		if (a.op === "equals") {
			held = JSON.stringify(value) === JSON.stringify(a.value);
		} else if (a.op === "countGte") {
			actual =
				value !== null && typeof value === "object"
					? Object.keys(value).length
					: Number.NaN;
			held = actual >= Number(a.value);
		} else {
			held =
				typeof value === "number" &&
				(a.op === "gte" ? value >= a.value : value <= a.value);
		}
		return {
			...base,
			status: held ? "held" : "failed",
			actual,
			expected: a.value,
		};
	});
}

/** Tier from what was observed, capped by the target's isolation. */
export function computeTier(obs, isolation) {
	const cap = ISOLATIONS[isolation];
	if (cap === undefined) {
		throw new ScreepsError(`unknown isolation '${isolation}'`, EXIT.USAGE);
	}
	const reasons = [];
	if (!obs.reachable) {
		return { tier: null, reasons: ["server not reachable"] };
	}
	if (!obs.uploaded) {
		return { tier: "reachable", reasons: ["upload not verified"] };
	}
	let tier = "uploaded";
	const ticksOk = obs.ticksObserved >= obs.ticksRequested;
	if (!ticksOk) {
		reasons.push(
			`only ${obs.ticksObserved}/${obs.ticksRequested} ticks observed`,
		);
	}
	if (obs.exceptions > 0) {
		reasons.push(`${obs.exceptions} console exception(s)`);
	}
	if (!obs.executionEvidence) {
		reasons.push("no execution evidence");
	}
	if (ticksOk && obs.exceptions === 0 && obs.executionEvidence) {
		tier = "ticked-clean";
		if (Array.isArray(obs.assertions) && obs.assertions.length > 0) {
			if (cap !== "outcome-asserted") {
				reasons.push(
					`${isolation} caps the tier at ticked-clean (outcome criteria: terminal for this target)`,
				);
			} else if (obs.assertions.every((a) => a.status === "held")) {
				tier = "outcome-asserted";
			} else {
				reasons.push("not every outcome assertion held");
			}
		}
	}
	return { tier, reasons };
}

// ---------------------------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------------------------
function artifactsDir(requested) {
	const toplevel = findGitToplevel(process.cwd()) ?? process.cwd();
	const root = join(toplevel, "screeps-artifacts");
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const dir = resolve(requested ?? join(root, stamp));
	const rel = relative(root, dir);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw refuse(`artifacts must go under ${root}${sep}`);
	}
	mkdirSync(dir, { recursive: true });
	return dir;
}

// ---------------------------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------------------------
const USAGE = `usage: node scripts/screeps.mjs <subcommand> [options]

Read-only:
  probe        --server <ss3> [--branch <scratch>] [--sample-ms 4000]
                 JSON {state: absent|unusable|ready, reason, retryable, server, packageVersion,
                 authmod, activeBranch, branches, branchCount, tickMs, ...}
  branches     --server <ss3>                       list branches (no module bodies)
  code-get     --server <ss3> --branch <b> [--out screeps-artifacts/<dir>]
  verify       --server <ss3> --branch <b> [--dist dist] [--src src]   exit 6 on mismatch
  memory-get   --server <ss3> [--path a.b] [--out screeps-artifacts/<file>.json.gz] [--print]
  time         --server <ss3>
  console-tail --server <ss3> [--seconds 30]
Teardown:
  restore      --server <ss3>        re-activate the branch in a pending .restore.json, read back
Mutating (ask-prompted; refused in CI):
  upload       --server <ss3> --branch <b> [--dist dist] [--src src] [--allow-active]
  clone        --server <ss3> --name <new> [--from <branch>]
  activate     --server <ss3> --branch <b>
  session      --server <ss3> --branch <scratch> --ticks <N> [--artifacts screeps-artifacts/<ts>]
               [--isolation shared-colony|disposable|isolated-user] [--create]
               [--assert-file test/server/<slug>.json] [--heartbeat <memory.path>]
               [--lease-timeout-ms 1800000]
               assert file: {"assertions":[{"id","memoryPath","op":"exists|equals|gte|lte|countGte","value"}]}
               (evaluated before restore; only licenses outcome-asserted on disposable/isolated-user)

--server defaults to $SCREEPS_SERVER, else "private". Credentials: $SCREEPS_CONFIG or
~/.config/screeps/config.yaml (SS3 format), never inside a repo. Credentials are only
sent over https (secure: true) or to a loopback host (127.0.0.0/8, ::1, localhost); redirects
are never followed.
Exit: 0 ok, 2 usage, 3 refused, 4 absent, 5 unusable, 6 test-failure, 75 lease timeout.`;

const OPTIONS = {
	help: { type: "boolean", short: "h" },
	server: { type: "string" },
	branch: { type: "string" },
	name: { type: "string" },
	from: { type: "string" },
	dist: { type: "string", default: "dist" },
	src: { type: "string", default: "src" },
	out: { type: "string" },
	path: { type: "string" },
	print: { type: "boolean" },
	seconds: { type: "string", default: "30" },
	ticks: { type: "string", default: "20" },
	artifacts: { type: "string" },
	isolation: { type: "string", default: "shared-colony" },
	create: { type: "boolean" },
	"assert-file": { type: "string" },
	heartbeat: { type: "string" },
	"allow-active": { type: "boolean" },
	"sample-ms": { type: "string", default: "4000" },
	"lease-timeout-ms": { type: "string", default: String(30 * 60 * 1000) },
};

export function parseCli(argv) {
	let parsed;
	try {
		parsed = parseArgs({
			args: argv,
			options: OPTIONS,
			allowPositionals: true,
			strict: true,
		});
	} catch (error) {
		throw new ScreepsError(error.message, EXIT.USAGE);
	}
	const [subcommand, ...rest] = parsed.positionals;
	if (rest.length > 0) {
		throw new ScreepsError(
			`unexpected arguments: ${rest.join(" ")}`,
			EXIT.USAGE,
		);
	}
	const values = {
		...parsed.values,
		server: parsed.values.server ?? process.env.SCREEPS_SERVER ?? "private",
	};
	return { subcommand, values };
}

function positiveInt(value, flag) {
	const n = Number(value);
	if (!Number.isInteger(n) || n <= 0) {
		throw new ScreepsError(`${flag} must be a positive integer`, EXIT.USAGE);
	}
	return n;
}

async function cmdProbe(v) {
	const result = {
		state: "absent",
		reason: null,
		retryable: true,
		server: { name: v.server, host: null, port: null },
		packageVersion: null,
		authmod: null,
		adminUtils: null,
		worldStatus: null,
		activeBranch: null,
		branches: [],
		branchCount: 0,
		scratch: v.branch ? { name: v.branch, exists: null } : null,
		tickMs: null,
		pendingRestore: false,
		notes: [
			"GET /api/user/branches inserts a 'default' branch if the user has none",
		],
	};
	const unusable = (reason, retryable = true) =>
		Object.assign(result, { state: "unusable", reason, retryable });
	let server;
	try {
		server = await loadServer(v.server);
	} catch (error) {
		if (error instanceof ScreepsError && error.exitCode === EXIT.REFUSED) {
			throw error;
		}
		if (v.server !== "private") {
			return unusable(error.details?.reason ?? "no-credentials");
		}
		// No credentials for the default local target: still report presence on its conventional
		// address (the Steam server, 127.0.0.1:21025) so "absent" and "no credentials" stay distinct.
		server = normalizeServer(v.server, { host: "127.0.0.1", port: 21025 });
		result.server = { name: server.name, host: server.host, port: server.port };
		const client = new Client(server, { timeoutMs: 3000 });
		try {
			const version = await client.request("version");
			result.packageVersion = version.packageVersion ?? null;
			unusable("no-credentials");
		} catch {
			result.reason = "server-not-running";
		}
		return result;
	}
	await assertOfficialAllowed(server, "probe");
	result.server = { name: server.name, host: server.host, port: server.port };
	const client = new Client(server, { timeoutMs: 3000 });
	try {
		const version = await client.request("version");
		result.packageVersion = version.packageVersion ?? null;
	} catch (error) {
		result.reason = error.details?.reason ?? "server-not-running";
		return result;
	}
	try {
		const authmod = await client.request("authmod");
		result.authmod = authmod.version ?? authmod.name ?? "present";
	} catch {
		return unusable("no-auth-mod");
	}
	try {
		await client.request("stats");
		result.adminUtils = true;
	} catch {
		result.adminUtils = false;
	}
	try {
		await client.authenticate();
	} catch (error) {
		return unusable(error.details?.reason ?? "auth-failed");
	}
	const paths = leasePaths(server, client.username);
	result.pendingRestore = existsSync(paths.restore);
	const status = await client.request("worldStatus");
	result.worldStatus = status.status ?? null;
	const list = await client.branchList();
	result.branches = list.map((b) => b.branch);
	result.branchCount = list.length;
	result.activeBranch = activeBranchOf(list);
	if (result.scratch) {
		result.scratch.exists = result.branches.includes(v.branch);
	}
	const sampleMs = positiveInt(v["sample-ms"], "--sample-ms");
	const t1 = await client.gameTime();
	const start = Date.now();
	await sleep(sampleMs);
	const t2 = await client.gameTime();
	result.tickMs = t2 > t1 ? Math.round((Date.now() - start) / (t2 - t1)) : null;

	if (result.pendingRestore) {
		return unusable("pending-restore");
	}
	if (result.worldStatus !== "normal") {
		return unusable(`no-room (world-status: ${result.worldStatus})`);
	}
	if (result.tickMs === null) {
		return unusable("paused");
	}
	if (result.scratch && !result.scratch.exists) {
		return unusable(
			result.branchCount >= MAX_BRANCHES ? "branch-limit" : "scratch-missing",
		);
	}
	return Object.assign(result, {
		state: "ready",
		reason: null,
		retryable: false,
	});
}

const PROBE_EXIT = {
	absent: EXIT.ABSENT,
	unusable: EXIT.UNUSABLE,
	ready: EXIT.OK,
};

async function authed(v, subcommand) {
	const client = await connect(v.server);
	await assertOfficialAllowed(client.server, subcommand);
	await client.authenticate();
	return client;
}

async function cmdBranches(v) {
	const client = await authed(v, "branches");
	const list = await client.branchList();
	return { server: v.server, active: activeBranchOf(list), branches: list };
}

async function cmdCodeGet(v) {
	const branch = assertBranchName(v.branch);
	const client = await authed(v, "code-get");
	const code = await client.request("codeGet", { query: { branch } });
	const modules = code.modules ?? {};
	const summary = Object.fromEntries(
		Object.entries(modules).map(([n, s]) => [n, { bytes: String(s).length }]),
	);
	if (v.out) {
		const dir = artifactsDir(v.out);
		for (const [n, s] of Object.entries(modules)) {
			writeFileSync(join(dir, `${safeArtifactName(n)}.js.txt`), String(s));
		}
		return { branch, modules: summary, out: dir };
	}
	return { branch, modules: summary };
}

async function cmdVerify(v) {
	const branch = assertBranchName(v.branch);
	const { modules } = collectDistModules(v.dist, v.src);
	const client = await authed(v, "verify");
	const code = await client.request("codeGet", { query: { branch } });
	const diff = diffModules(modules, code.modules ?? {});
	return {
		result: { branch, ...diff },
		exitCode: diff.match ? EXIT.OK : EXIT.TEST_FAILURE,
	};
}

async function uploadAndVerify(client, branch, modules) {
	await client.request("codePost", { body: buildUploadBody(branch, modules) });
	const code = await client.request("codeGet", { query: { branch } });
	return diffModules(modules, code.modules ?? {});
}

async function cmdUpload(v) {
	refuseInCi("upload");
	const branch = assertBranchName(v.branch);
	const { modules, bytes } = collectDistModules(v.dist, v.src);
	const client = await authed(v, "upload");
	if (leaseHeldByOther(leasePaths(client.server, client.username))) {
		throw new ScreepsError(
			"a server-test session holds this server; try later",
			EXIT.LEASE_TIMEOUT,
			{ reason: "lease-timeout" },
		);
	}
	const list = await client.branchList();
	if (!list.some((b) => b.branch === branch)) {
		throw refuse(
			`branch '${branch}' does not exist; create it with the clone subcommand first`,
		);
	}
	if (activeBranchOf(list) === branch && !v["allow-active"]) {
		throw refuse(
			`'${branch}' is the active branch; uploading changes the live bot (pass --allow-active only from /deploy)`,
		);
	}
	const diff = await uploadAndVerify(client, branch, modules);
	return {
		result: {
			branch,
			modules: Object.keys(modules).length,
			bytes,
			verify: diff,
		},
		exitCode: diff.match ? EXIT.OK : EXIT.TEST_FAILURE,
	};
}

async function cmdClone(v) {
	refuseInCi("clone");
	const name = assertBranchName(v.name);
	const client = await authed(v, "clone");
	const list = await client.branchList();
	if (list.some((b) => b.branch === name)) {
		return { created: false, branch: name, reason: "already exists" };
	}
	if (list.length >= MAX_BRANCHES) {
		throw refuse(`branch limit (${MAX_BRANCHES}) reached`);
	}
	const body = { newName: name };
	if (v.from) {
		body.branch = assertBranchName(v.from);
	}
	await client.request("cloneBranch", { body });
	return { created: true, branch: name, from: v.from ?? null };
}

async function cmdActivate(v) {
	refuseInCi("activate");
	const branch = assertBranchName(v.branch);
	const client = await authed(v, "activate");
	if (leaseHeldByOther(leasePaths(client.server, client.username))) {
		throw new ScreepsError(
			"a server-test session holds this server; try later",
			EXIT.LEASE_TIMEOUT,
			{ reason: "lease-timeout" },
		);
	}
	const before = activeBranchOf(await client.branchList());
	await client.request("setActiveBranch", {
		body: { branch, activeName: ACTIVE_NAME },
	});
	const after = activeBranchOf(await client.branchList());
	return {
		result: { previous: before, active: after, readBack: after === branch },
		exitCode: after === branch ? EXIT.OK : EXIT.UNUSABLE,
	};
}

async function cmdRestore(v) {
	const client = await authed(v, "restore");
	const paths = leasePaths(client.server, client.username);
	if (!existsSync(paths.restore)) {
		return { pending: false, detail: "nothing pending" };
	}
	const release = await acquireLease(
		paths,
		{ subcommand: "restore" },
		{ timeoutMs: 0, deadOwnerOnThisHost: true },
	);
	try {
		const restored = await performRestore(client, paths);
		return {
			result: restored,
			exitCode: restored.readBack ? EXIT.OK : EXIT.UNUSABLE,
		};
	} finally {
		release();
	}
}

async function cmdMemoryGet(v) {
	const client = await authed(v, "memory-get");
	const response = await client.request("memoryGet", {
		query: { path: v.path },
	});
	const out = { path: v.path ?? null };
	if (response.data === undefined) {
		return { ...out, found: false };
	}
	const text = decodeGz(response.data);
	out.bytes = String(text).length;
	if (v.out) {
		const target = resolve(v.out);
		artifactsDir(dirname(target));
		writeFileSync(
			target,
			typeof response.data === "string" && response.data.startsWith("gz:")
				? Buffer.from(response.data.slice(3), "base64")
				: String(text),
		);
		out.out = target;
	}
	try {
		const value = JSON.parse(text);
		out.keys =
			value && typeof value === "object" ? Object.keys(value) : undefined;
		if (v.print) {
			out.value = value;
		}
	} catch {
		out.raw = String(text).slice(0, 200);
	}
	return out;
}

async function cmdTime(v) {
	const client = await connect(v.server);
	await assertOfficialAllowed(client.server, "time");
	return { time: await client.gameTime() };
}

async function cmdConsoleTail(v) {
	const client = await authed(v, "console-tail");
	const watch = new ConsoleWatch(client);
	await watch.open();
	await sleep(positiveInt(v.seconds, "--seconds") * 1000);
	watch.close();
	return { logs: watch.logs, errors: watch.errors, cpu: watch.cpu };
}

async function cmdSession(v) {
	refuseInCi("session");
	const branch = assertBranchName(v.branch);
	const ticks = positiveInt(v.ticks, "--ticks");
	const isolation = v.isolation;
	if (!(isolation in ISOLATIONS)) {
		throw new ScreepsError(
			`--isolation must be one of ${Object.keys(ISOLATIONS).join(", ")}`,
			EXIT.USAGE,
		);
	}
	let assertSpec = null;
	if (v["assert-file"]) {
		assertSpec = JSON.parse(readFileSync(v["assert-file"], "utf8"));
		evaluateAssertions({}, assertSpec); // validates the shape before anything touches the server
	}
	const { modules } = collectDistModules(v.dist, v.src);
	const artifacts = artifactsDir(v.artifacts);
	const client = await authed(v, "session");
	const paths = leasePaths(client.server, client.username);
	const report = {
		target: {
			server: client.server.name,
			host: client.server.host,
			port: client.server.port,
			branch,
			isolation,
		},
		engine: null,
		tier: "reachable",
		ticks: { requested: ticks, observed: 0 },
		exceptions: [],
		evidence: { cpu: false, heartbeat: null },
		assertions: [],
		degrade: [],
		restore: null,
		artifacts,
	};
	report.engine = (await client.request("version")).packageVersion ?? null;

	const release = await acquireLease(
		paths,
		{ subcommand: "session", branch, ticks, cwd: process.cwd() },
		{ timeoutMs: positiveInt(v["lease-timeout-ms"], "--lease-timeout-ms") },
	);
	let originalActive = null;
	let activated = false;
	let tornDown = false;
	const watch = new ConsoleWatch(client);
	const teardown = async () => {
		if (tornDown) {
			return;
		}
		tornDown = true;
		watch.close();
		try {
			if (activated || existsSync(paths.restore)) {
				report.restore = await performRestore(client, paths);
			}
		} catch (error) {
			report.restore = {
				hadRecord: true,
				readBack: false,
				error: formatError(error),
			};
		} finally {
			release();
		}
	};
	const onSignal = (signal) => {
		log(`session: ${signal} received, restoring the active branch`);
		teardown().finally(() => {
			emit(report);
			process.exit(signal === "SIGINT" ? 130 : 143);
		});
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);

	try {
		if (existsSync(paths.restore)) {
			log("session: a crashed run left a pending restore; restoring it first");
			const recovered = await performRestore(client, paths);
			if (!recovered.readBack) {
				throw new ScreepsError(
					"pending restore could not be confirmed by read-back",
					EXIT.UNUSABLE,
					{ reason: "pending-restore" },
				);
			}
		}
		let list = await client.branchList();
		originalActive = activeBranchOf(list);
		if (originalActive === null) {
			throw new ScreepsError(
				"could not determine the active branch",
				EXIT.UNUSABLE,
				{ reason: "no-active-branch" },
			);
		}
		if (originalActive === branch) {
			throw refuse(
				`'${branch}' is the active branch; a session needs a separate scratch branch`,
			);
		}
		if (!list.some((b) => b.branch === branch)) {
			if (!v.create) {
				throw new ScreepsError(
					`scratch branch '${branch}' is missing (pass --create after human approval)`,
					EXIT.UNUSABLE,
					{ reason: "scratch-missing" },
				);
			}
			if (list.length >= MAX_BRANCHES) {
				throw new ScreepsError("branch limit reached", EXIT.UNUSABLE, {
					reason: "branch-limit",
				});
			}
			await client.request("cloneBranch", { body: { newName: branch } });
			list = await client.branchList();
		}

		// Snapshot (forensic only; Memory is never written back by this script).
		const t1 = await client.gameTime();
		const memory = await client.request("memoryGet", {});
		if (typeof memory.data === "string" && memory.data.startsWith("gz:")) {
			writeFileSync(
				join(artifacts, "memory-before.json.gz"),
				Buffer.from(memory.data.slice(3), "base64"),
			);
		}
		const sampleStart = Date.now();
		await sleep(positiveInt(v["sample-ms"], "--sample-ms"));
		const t2 = await client.gameTime();
		if (t2 <= t1) {
			throw new ScreepsError("game time is not advancing", EXIT.UNUSABLE, {
				reason: "paused",
			});
		}
		const tickMs = (Date.now() - sampleStart) / (t2 - t1);

		const diff = await uploadAndVerify(client, branch, modules);
		if (!diff.match) {
			throw new ScreepsError("upload verify mismatch", EXIT.TEST_FAILURE, {
				reason: "upload-mismatch",
				diff,
			});
		}
		report.tier = "uploaded";

		writeFileSync(
			paths.restore,
			JSON.stringify({
				server: client.server.name,
				host: client.server.host,
				port: client.server.port,
				originalActive,
				scratch: branch,
				pid: process.pid,
				createdAt: new Date().toISOString(),
			}),
		);
		await watch.open();
		await client.request("setActiveBranch", {
			body: { branch, activeName: ACTIVE_NAME },
		});
		activated = true;

		const activationTime = await client.gameTime();
		const target = activationTime + 1 + ticks; // the activation tick itself is not counted
		const perTickTimeout = Math.max(3 * tickMs, 3000);
		let last = activationTime;
		let lastChange = Date.now();
		let countingFrom = Number.POSITIVE_INFINITY;
		while (last < target) {
			await sleep(Math.min(Math.max(tickMs / 2, 250), 2000));
			const now = await client.gameTime();
			if (now > last) {
				if (countingFrom === Number.POSITIVE_INFINITY && now > activationTime) {
					countingFrom = Date.now();
				}
				last = now;
				lastChange = Date.now();
			} else if (Date.now() - lastChange > perTickTimeout) {
				report.degrade.push({ reason: "paused", retryable: true });
				break;
			}
		}
		report.ticks.observed = Math.max(
			0,
			Math.min(ticks, last - activationTime - 1),
		);
		const counted = (e) => e.at >= countingFrom;
		report.exceptions = watch.errors.filter(counted);
		report.evidence.cpu = watch.cpu.some(
			(s) => counted(s) && typeof s.cpu === "number" && s.cpu > 0,
		);
		writeFileSync(
			join(artifacts, "console.json"),
			JSON.stringify(
				{ logs: watch.logs, errors: watch.errors, cpu: watch.cpu },
				null,
				2,
			),
		);

		if (v.heartbeat || assertSpec) {
			const end = await client.request("memoryGet", {});
			const text = decodeGz(end.data ?? "{}");
			if (typeof end.data === "string" && end.data.startsWith("gz:")) {
				writeFileSync(
					join(artifacts, "memory-end.json.gz"),
					Buffer.from(end.data.slice(3), "base64"),
				);
			}
			const endMemory = JSON.parse(text);
			if (v.heartbeat) {
				const { found, value } = getPath(endMemory, v.heartbeat);
				report.evidence.heartbeat =
					found && typeof value === "number" && value > activationTime;
			}
			if (assertSpec) {
				report.assertions = evaluateAssertions(endMemory, assertSpec);
				writeFileSync(
					join(artifacts, "assertions.json"),
					JSON.stringify(report.assertions, null, 2),
				);
			}
		}
	} catch (error) {
		report.degrade.push({
			reason: error.details?.reason ?? formatError(error),
			retryable: error.exitCode !== EXIT.REFUSED,
		});
		await teardown();
		const tier = report.tier;
		report.summary = summarize(report, tier);
		error.details = { ...error.details, report };
		throw error;
	}
	await teardown();
	process.removeListener("SIGINT", onSignal);
	process.removeListener("SIGTERM", onSignal);

	const { tier, reasons } = computeTier(
		{
			reachable: true,
			uploaded: true,
			ticksObserved: report.ticks.observed,
			ticksRequested: ticks,
			exceptions: report.exceptions.length,
			executionEvidence:
				report.evidence.cpu || report.evidence.heartbeat === true,
			assertions: report.assertions,
		},
		isolation,
	);
	report.tier = tier;
	for (const reason of reasons) {
		report.degrade.push({
			reason,
			retryable: !reason.includes("caps the tier"),
		});
	}
	report.summary = summarize(report, tier);
	const failed =
		report.exceptions.length > 0 ||
		report.assertions.some((a) => a.status === "failed");
	const restoredOk = report.restore?.readBack === true;
	return {
		result: report,
		exitCode: !restoredOk
			? EXIT.UNUSABLE
			: failed
				? EXIT.TEST_FAILURE
				: EXIT.OK,
	};
}

function summarize(report, tier) {
	const t = report.target;
	const restore = report.restore?.readBack
		? `active=${report.restore.active} read-back ok`
		: "NOT CONFIRMED (run: node scripts/screeps.mjs restore)";
	return `Target ${t.server} (${t.host}:${t.port}, branch=${t.branch}, isolation=${t.isolation}, engine=${report.engine}) -> Tier: ${tier} (${report.ticks.observed}/${report.ticks.requested} ticks, ${report.exceptions.length} exceptions, evidence: cpu=${report.evidence.cpu} heartbeat=${report.evidence.heartbeat}) · Restore: ${restore}`;
}

const HANDLERS = {
	probe: cmdProbe,
	branches: cmdBranches,
	"code-get": cmdCodeGet,
	verify: cmdVerify,
	upload: cmdUpload,
	clone: cmdClone,
	activate: cmdActivate,
	restore: cmdRestore,
	"memory-get": cmdMemoryGet,
	time: cmdTime,
	"console-tail": cmdConsoleTail,
	session: cmdSession,
};

export async function main(argv = process.argv.slice(2)) {
	try {
		const { subcommand, values } = parseCli(argv);
		if (values.help || subcommand === undefined || subcommand === "help") {
			process.stdout.write(`${USAGE}\n`);
			return values.help || subcommand === "help" ? EXIT.OK : EXIT.USAGE;
		}
		const handler = HANDLERS[subcommand];
		if (handler === undefined) {
			throw new ScreepsError(`unknown subcommand '${subcommand}'`, EXIT.USAGE);
		}
		const outcome = await handler(values);
		if (subcommand === "probe") {
			emit(outcome);
			return PROBE_EXIT[outcome.state];
		}
		if (
			outcome &&
			typeof outcome === "object" &&
			"exitCode" in outcome &&
			"result" in outcome
		) {
			emit(outcome.result);
			return outcome.exitCode;
		}
		emit(outcome);
		return EXIT.OK;
	} catch (error) {
		const exitCode = error instanceof ScreepsError ? error.exitCode : 1;
		const payload = {
			error: formatError(error),
			exitCode,
			reason: error.details?.reason ?? null,
		};
		if (error.details?.report) {
			payload.report = error.details.report;
		}
		if (error.details?.problems) {
			payload.problems = error.details.problems;
		}
		emit(payload);
		log(formatError(error));
		if (exitCode === EXIT.USAGE) {
			process.stderr.write(`\n${USAGE}\n`);
		}
		return exitCode;
	}
}

const entry = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
	main().then((code) => {
		process.exitCode = code;
	});
}
