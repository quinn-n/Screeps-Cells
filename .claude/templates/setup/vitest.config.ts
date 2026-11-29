import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Installed by /setup as vitest.config.ts. Vitest 5 does not look up parent configs, writes its
// own output under .vitest/ (gitignored), and defaults `exclude` to node_modules/.git only, so
// every project lists explicit includes and excludes (nested .worktrees must never be scanned).
// Type-checking is `npm run typecheck` (tsc); Vite/Oxc only strips types here.
const exclude = [
	"**/node_modules/**",
	"**/.git/**",
	".worktrees/**",
	".claude/**",
	".vitest/**",
	"dist/**",
	"coverage/**",
	"test/fixtures/**",
];

// The headless sim is opt-in (/setup --with-sim installs test/sim/ with its own package.json).
const hasSim = existsSync(new URL("./test/sim/package.json", import.meta.url));

export default defineConfig({
	// Vite applies a tsconfig's compilerOptions only to the files that tsconfig includes, and
	// tsconfig.json includes only src/**. These two Oxc options are its documented equivalent of
	// `useDefineForClassFields: false`, so test files get the same class-field semantics as the
	// bot (asserted by test/unit/toolchain-invariants.test.ts).
	oxc: {
		assumptions: { setPublicClassFields: true },
		typescript: { removeClassFieldsWithoutInitializer: true },
	},
	test: {
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			exclude: ["src/**/*.d.ts"],
		},
		projects: [
			{
				extends: true,
				test: {
					name: "unit",
					include: ["test/unit/**/*.test.ts"],
					exclude,
					setupFiles: ["test/setup/install-globals.ts"],
					unstubGlobals: true,
				},
			},
			{
				extends: true,
				test: {
					name: "smoke",
					include: ["test/smoke/**/*.test.ts"],
					exclude,
					globalSetup: ["test/smoke/global-setup.ts"],
				},
			},
			...(hasSim
				? [
						{
							extends: true as const,
							test: {
								name: "sim",
								include: ["test/sim/**/*.test.ts"],
								exclude: [...exclude, "test/sim/node_modules/**"],
								fileParallelism: false,
								testTimeout: 600_000,
								hookTimeout: 600_000,
							},
						},
					]
				: []),
		],
	},
});
