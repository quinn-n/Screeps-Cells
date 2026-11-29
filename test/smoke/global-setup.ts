/**
 * Vitest globalSetup for the `smoke` project (installed by /setup as test/smoke/global-setup.ts).
 * Builds the real output with the real tsconfig into .vitest/smoke-dist (a clean dir every run),
 * so the smoke tests load exactly what an upload would send, without touching dist/.
 * Paths are relative to the package root: Vitest is always run through `npm run` from there.
 */
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

export const SMOKE_DIST = join(".vitest", "smoke-dist");

export default function setup(): void {
	const root = process.cwd();
	if (!existsSync(join(root, "tsconfig.json"))) {
		throw new Error(
			`smoke global-setup: run from the package root (no tsconfig.json in ${root})`,
		);
	}
	const outDir = join(root, SMOKE_DIST);
	rmSync(outDir, { recursive: true, force: true });
	execFileSync(
		join(root, "node_modules", ".bin", "tsc"),
		["-p", "tsconfig.json", "--outDir", outDir],
		{ cwd: root, stdio: "inherit" },
	);
}
