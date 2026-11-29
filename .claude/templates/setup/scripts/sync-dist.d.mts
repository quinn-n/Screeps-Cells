/**
 * Type declarations for scripts/sync-dist.mjs (installed by /setup next to it), so the strict
 * test config can import it without allowJs. Keep in sync with the .mjs exports.
 */
export declare class SyncRefused extends Error {
	constructor(message: string);
	exitCode: 3;
}

export interface SyncPlan {
	dest: string;
	copies: { name: string; from: string; to: string }[];
	deletions: string[];
}

export declare function assertMainCheckout(dirs: {
	gitDir: string;
	commonDir: string;
}): void;

export declare function planSync(input: {
	distDir: string;
	dest: string;
	mainCheckout: string;
	env?: Record<string, string | undefined>;
}): SyncPlan;

export declare function applySync(plan: SyncPlan): void;
