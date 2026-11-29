/**
 * Type declarations for scripts/screeps.mjs (installed by /setup next to it), so the strict
 * test config can import the wrapper without allowJs. Keep in sync with the .mjs exports;
 * test/unit/screeps-wrapper.test.ts exercises every symbol declared here.
 */
export declare const EXIT: Readonly<{
	OK: 0;
	USAGE: 2;
	REFUSED: 3;
	ABSENT: 4;
	UNUSABLE: 5;
	TEST_FAILURE: 6;
	LEASE_TIMEOUT: 75;
}>;

export interface Endpoint {
	readonly method: "GET" | "POST" | "WS";
	readonly path: string;
	readonly auth: boolean;
}

export declare const ENDPOINTS: Readonly<Record<string, Endpoint>>;
export declare const TIERS: readonly [
	"reachable",
	"uploaded",
	"ticked-clean",
	"outcome-asserted",
];
export declare const ISOLATIONS: Readonly<
	Record<"shared-colony" | "disposable" | "isolated-user", string>
>;
export declare const ACTIVE_NAME: string;
export declare const MAX_CODE_BYTES: number;
export declare const MAX_BRANCHES: number;
export declare const MAX_BRANCH_NAME: number;

export declare class ScreepsError extends Error {
	constructor(
		message: string,
		exitCode: number,
		details?: Record<string, unknown>,
	);
	exitCode: number;
	details: Record<string, unknown>;
}

export interface ServerEntry {
	name: string;
	host: string;
	port: number;
	secure: boolean;
	path: string;
	token?: string;
	username?: string;
	password?: string;
}

export declare function registerSecret(value: unknown): void;
export declare function redact(text: unknown, secrets?: string[]): string;
export declare function formatError(error: unknown, secrets?: string[]): string;
export declare function resolveConfigPath(
	env?: Record<string, string | undefined>,
	home?: string,
): string;
export declare function findGitToplevel(start: string): string | null;
export declare function assertConfigOutsideRepo(configPath: string): string;
export declare function parseServers(doc: unknown): Record<string, unknown>;
export declare function normalizeServer(
	name: string,
	entry: Record<string, unknown>,
): ServerEntry;
export declare function isOfficialServer(server: Partial<ServerEntry>): boolean;
export declare function officialDecision(
	server: Partial<ServerEntry>,
	options?: { env?: Record<string, string | undefined>; isTTY?: boolean },
): { allowed: boolean; needsPrompt: boolean; reason: string | null };
export declare function refuseInCi(
	subcommand: string,
	env?: Record<string, string | undefined>,
): void;
export declare function assertBranchName(name: unknown): string;
export declare function collectDistModules(
	distDir?: string,
	srcDir?: string,
): { modules: Record<string, string>; bytes: number };
export declare function buildUploadBody(
	branch: unknown,
	modules: Record<string, string>,
): { branch: string; modules: Record<string, string> };
export declare function diffModules(
	expected: Record<string, string>,
	actual: Record<string, string>,
): { match: boolean; missing: string[]; extra: string[]; differing: string[] };
export declare function isLoopbackHost(host: unknown): boolean;
export declare function assertTransportSafe<T extends Partial<ServerEntry>>(
	server: T,
): T;
export declare const DEFAULT_CLI_PORT: number;
export declare function parseCliPorts(markdown: unknown): Set<number>;
export declare function loadCliPorts(options?: {
	claudeMdPaths?: string[];
	env?: Record<string, string | undefined>;
	readFile?: (path: string) => string;
}): Set<number>;
export declare function assertNotCliPort<T extends Partial<ServerEntry>>(
	server: T,
	ports?: Set<number>,
): T;
export declare function buildFetchInit(input: {
	method: string;
	headers: Record<string, string>;
	body?: unknown;
	timeoutMs: number;
}): RequestInit & { redirect: "error" };
export declare function safeArtifactName(name: unknown): string;
export declare function baseUrl(server: Partial<ServerEntry>): string;
export declare function decodeGz(data: unknown): unknown;
export declare function parseSocketFrame(raw: unknown): {
	control?: string;
	channel?: string;
	data?: unknown;
};
export declare function looksLikeException(message: unknown): boolean;
export declare function activeBranchOf(
	list: { branch: string; activeWorld: boolean }[],
): string | null;

export interface LeasePaths {
	root: string;
	lock: string;
	owner: string;
	meta: string;
	restore: string;
}
export declare function leasePaths(
	server: Partial<ServerEntry>,
	user: string | undefined,
	env?: Record<string, string | undefined>,
): LeasePaths;
export declare function isLeaseStale(
	paths: LeasePaths,
	now?: number,
	options?: { deadOwnerOnThisHost?: boolean },
): boolean;
export declare function leaseHeldByOther(paths: LeasePaths): boolean;

export interface Assertion {
	id: string;
	memoryPath: string;
	op: "exists" | "equals" | "gte" | "lte" | "countGte";
	value?: unknown;
}
export interface AssertionResult {
	id: string;
	memoryPath: string;
	op: string;
	status: "held" | "failed" | "unevaluated";
	actual?: unknown;
	expected?: unknown;
	detail?: string;
}
export declare function getPath(
	root: unknown,
	dotted: string,
): { found: boolean; value: unknown };
export declare function evaluateAssertions(
	memory: unknown,
	spec: { assertions: Assertion[] },
): AssertionResult[];
export declare function computeTier(
	observation: {
		reachable: boolean;
		uploaded: boolean;
		ticksObserved: number;
		ticksRequested: number;
		exceptions: number;
		executionEvidence: boolean;
		assertions?: AssertionResult[];
	},
	isolation: string,
): { tier: string | null; reasons: string[] };
export declare function parseCli(argv: string[]): {
	subcommand: string | undefined;
	values: Record<string, unknown>;
};
export declare function main(argv?: string[]): Promise<number>;
