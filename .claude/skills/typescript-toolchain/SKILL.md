---
name: typescript-toolchain
description: The Screeps-Cells build toolchain — TypeScript 7 native tsc (no compiler JS API, which tools break, which flags exist, removed options, the tsconfig and tsconfig.test.json and why each option is set), the CommonJS emit the engine loads, Biome 2.6 configuration and CLI behaviour (preset, force-ignores, nested roots, per-file hook flags, local $schema), npm discipline (npm run not npx, lockfile, ignore-scripts, min-release-age, Node 24), and tool scoping inside .worktrees. Use when editing tsconfig/biome.json/package.json/.npmrc, adding a dependency or tool, debugging a compile/lint error, or setting up a worktree.
---

# TypeScript 7 + Biome + npm toolchain

Facts here were run against the installed toolchain on 2026-11-28 (tsc 7.0.2, Biome 2.6.9,
Node 24.22.3, npm 11.19.1). **Versions drift — check what's installed before relying on a
version-specific behaviour:**
```sh
npm ls typescript @biomejs/biome vitest vite @vitest/coverage-v8 @types/screeps lodash
./node_modules/.bin/tsc --version
./node_modules/.bin/biome --version
node --version && npm --version
```
If a behaviour below doesn't match the installed version, ask `fact-checker`; don't guess.

## 1. TypeScript 7 (native compiler)
- The bin is **`tsc`** (a Node launcher for the native binary shipped as an **optionalDependency**,
  e.g. `@typescript/typescript-linux-x64`). **Never install with `--omit=optional`** — locally or in
  CI. Biome ships its binary the same way.
- **There is no compiler JS API.** `require("typescript")` exposes only version info. Everything
  that calls the TS API is out: **ts-jest, ts-node, rollup-plugin-typescript2,
  `@rollup/plugin-typescript`, typescript-eslint, madge (`--ts-config` or otherwise — it crashes
  under TS 7 via hoisted `ts-api-utils`)**. Before adding any tool, check whether it imports
  `typescript`; if it does, it's a planned decision, not a drop-in.
- The TS-6 escape hatch exists but is **not adopted** (decision D1): an npm alias
  `"typescript": "npm:@typescript/typescript6@^6.0.2"` + `"@typescript/native": "npm:typescript@^7.0.2"`.
  Only revisit through `/plan`, and verify the latest 6.x with `npm view @typescript/typescript6 version`.
- **Flags (verified):** `--noEmit`, `-p <tsconfig> --outDir <dir>` (override), `--listEmittedFiles`,
  `--showConfig`, `--checkers <n>`, `--builders <n>`, `--singleThreaded`. Use `--showConfig` to see
  the resolved config instead of reasoning about `extends`.
- **Removed:** `target: ES5` and `moduleResolution: node10` are hard errors (**TS5108**) —
  run-verified against tsc 7.0.2. Other legacy options (`baseUrl`, `outFile`, `downlevelIteration`,
  `amd/umd/system` modules, …) are removed per the TS 6.0/7.0 announcements, not run-verified here;
  read the error code if `tsc` rejects an option, rather than re-adding it.
- `moduleResolution: "bundler"` with `module: "CommonJS"` is accepted, and is what unset resolution
  means for CommonJS in TS 7 — set it explicitly.

### `useDefineForClassFields: false` — always, explicitly
At `target ≥ ES2022` it defaults to **true** (emit-verified), which turns field declarations and
initializers into own data properties via `[[Define]]`. On an engine subclass that **shadows the
prototype accessor** (`memory`, `room`, `name`) — the object stops reading the engine. Vitest's
transform (Vite 8 / Oxc) must agree with tsc; Oxc defaults to true at ≥ es2022 and it's
**unconfirmed** whether Vite passes the tsconfig through. So:
- `tsconfig.json` sets `useDefineForClassFields: false`;
- `test/unit/toolchain-invariants.test.ts` asserts it under the real transform:
  `class B { get f(){return 1} set f(_){} } class S extends B { f = 2 }` →
  `Object.hasOwn(new S(), "f") === false`. If that test fails after a Vite/Vitest upgrade, the
  tests no longer model the engine — stop and report.
- Independently: narrow engine members with `declare`, never with an initialized field.

### Avoid `verbatimModuleSyntax`
With CommonJS output it rejects the ESM syntax the source uses: **TS1295** (ESM imports/exports in
a CJS file) and **TS1287** (top-level `export` on value declarations). Use `isolatedModules: true`
and Biome's `useImportType` instead.

### The emit the engine loads
- `export function loop(): void {}` emits `exports.loop = loop` — **use this**, not
  `module.exports = { loop }` (which only type-checks with Node types and trips `noCommonJs`).
- `import _ from "lodash"` with `esModuleInterop` emits `__importDefault(require("lodash"))`; the
  engine's pre-seeded lodash gets wrapped as `{ default: _ }` — the smoke harness proves it loads.
- `./` relative imports only; each `src/<name>.ts` becomes a flat `dist/<name>.js` module key.

## 2. The configs (`/setup` installs them from `.claude/templates/setup/`)

**`tsconfig.json`** (production; what `build` uses):
| Option | Value | Why |
|---|---|---|
| `target` / `lib` | `ES2022` / `["ES2022"]` | chosen by `/setup` probe P1 (ES2018 fallback); recorded in Project specifics |
| `module` / `moduleResolution` | `CommonJS` / `bundler` | engine loads flat CJS; explicit |
| `types` | `["screeps", "lodash"]` | **no `node`, no `dom`** — bot code can't see globals the VM lacks |
| `rootDir` / `outDir` | `src` / `dist` | flat in-repo output; never `../cells-dist` |
| `strict`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch` | `true` | correctness; `override` required on shadowing members |
| `useDefineForClassFields` | `false` | see above |
| `isolatedModules` | `true` | per-file transforms (Vitest/Oxc) stay valid |
| `noEmitOnError` | `true` | no half-built `dist/` |
| `esModuleInterop`, `forceConsistentCasingInFileNames` | `true` | kept from the current config |
| `skipLibCheck` | `true` | TS 7 no longer hides conflicting declarations this way; dropping `@types/node`/`dom` removed the real conflict source |
| `include` / `exclude` | `["src/**/*.ts"]` / `["**/*.test.ts", ".worktrees", ".claude/worktrees", "test"]` | explicit scoping (worktrees live inside the repo) |

`noUncheckedIndexedAccess` is a `/harden` candidate, not a default.

**`tsconfig.test.json`** (what `typecheck` uses): extends it; `noEmit`, `rootDir: "."`,
`types: ["screeps", "lodash", "node"]`, `include: ["src/**/*.ts", "test/**/*.ts"]`,
`exclude: ["test/fixtures/**", "test/sim/**"]`. Node types are for tests and harness only. If a
test imports a `scripts/*.mjs` module and typecheck reports TS7016 (no declaration), the module
needs types — add the declaration the template pattern uses rather than loosening `strict`.

**`src/globals.d.ts`** (a global script, no import/export):
```ts
interface Console {
	log(...args: unknown[]): void;
	logUnsafe?(...args: unknown[]): void;
}
declare var console: Console;
```
Use an `interface` + `var`, never `declare const`. A `const` collides with `@types/node`'s console
under `tsconfig.test.json` (TS2339). The interface merges cleanly there, and the build config
(no Node types) gets exactly this shape.
— no ES lib or `@types/screeps` declares `console` (it fixed 10× TS2584 in the current code).

**Current-code compile delta (verified):** under the new config the repo has exactly 16 errors —
10× TS2584 (`console`), 5× TS4114 missing `override` (`creep.base.ts:22,23`,
`creep.worker.ts:240,241`, `room.ts:256`), 1× TS2591 `module` (`main.ts:86` → `export function loop`).
`/setup` commit C3 fixes exactly these, behaviour-preserving.

## 3. Biome 2.6
- `$schema`: the **local** `./node_modules/@biomejs/biome/configuration_schema.json` (always matches
  the installed version). `biome init` would write a URL schema, tabs, `preset: "recommended"`,
  double quotes, vcs off — the studio writes its template instead. After
  `./node_modules/.bin/biome migrate --write`, **check that `$schema` is still the local path**
  (whether `migrate` preserves it is unverified).
- `linter.rules.preset: "recommended"` — `linter.rules.recommended` is **deprecated** in 2.6.
- `files.includes`: `!` excludes, **`!!` force-ignores** (the scanner never enters). The template
  force-ignores `dist`, `.worktrees`, `.claude`, `.vitest`, `coverage`, `screeps-artifacts`,
  `test/fixtures`, `test/sim/node_modules`.
- **Nested roots (verified):** without `!!**/.worktrees`, a `.worktrees/x/biome.json` makes
  `biome ci .` exit 1 ("Found a nested root configuration"). With it, the root checks its own files
  and a run inside the worktree uses the worktree's own root. Same reason the cycle-canary fixture
  has its **own root `biome.json`**: run from inside it, Biome uses the fixture's root. This is **verified**:
  the runtime pair exits 1, the type-only pair exits 0, and turning the rule off makes the canary
  fail. `npm run cycles` re-checks it on every gate run.
- `vcs`: `enabled`, `clientKind: "git"`, `useIgnoreFile: true`, `defaultBranch: "master"` (needed
  for `--changed`).
- Rules beyond the preset: `style.useImportType` and `style.noNonNullAssertion` → error;
  `suspicious.noImportCycles` → `{ level: "error", options: { ignoreTypes: true } }` (project
  domain, not in the preset); overrides for `src/**`: `correctness.noNodejsModules` and
  `style.noCommonJs` → error. No `noFloatingPromises` (the tick is synchronous).
- Formatter: tabs, width 80 (matches the repo); organize-imports is enforced by `ci`.
- **Per-file hook form** (what `.claude/hooks/biome-check.sh` runs):
  `biome check --write --no-errors-on-unmatched --files-ignore-unknown=true --skip=project -- "$FILE"`.
  `--skip=project` skips cycle analysis (left to the gate). A **nonexistent file exits 1 even with
  these flags** — the hook checks `[ -f "$FILE" ]` first.
- Exit codes: `screeps-quality`.

## 4. npm discipline
- **`npm run <script>` or `./node_modules/.bin/<tool>` — never `npx`.** `npm exec` assumes `--yes`
  without a TTY, so a typo downloads and runs an arbitrary package; `npm exec --no` suppresses the
  prompt but refusing the download is not documented — don't rely on it.
- Add dependencies with `npm install -D <pkg>@<range>`, range from `npm view <pkg> version`
  (checked by `fact-checker`). `package.json` and `package-lock.json` change **together**, in one
  commit/slice. **Never hand-edit the lockfile**; repair with `npm install --package-lock-only`.
- `@vitest/coverage-v8`'s vitest peer is **exact** — pin it to the installed vitest version.
- `.npmrc`: `ignore-scripts=true` (it also skips the project's own `pre`/`post` scripts; the named
  script still runs → chain explicitly) and `min-release-age=7` (days; npm ≥ 11.10.0; recent npm 11
  also has `min-release-age-exclude`). After adding devDependencies, Grep `package-lock.json` for
  `"hasInstallScript": true` and report any hit — a package that needs its install script is a
  decision, not an accident. The nested `test/sim` install is the one place scripts run (see
  `headless-simulation`).
- **Node:** `.nvmrc` = `24`. Node 24 is **Maintenance LTS** since 2026-10-20 (EOL 2028-04-30);
  Node 26 is Active LTS — the forward option once isolated-vm (for the sim) is confirmed on it.
  npm 12 is not bundled with any Node LTS yet; the studio is written for npm 11 (+ `ignore-scripts`).
  On npm 12, re-evaluate `allowScripts` vs `ignore-scripts`.
- Never install host tooling (`npm i -g`, apt, brew, pip) — report what's missing.

## 5. Worktrees
Worktrees live **inside** the repo (`.worktrees/<slug>`; Claude's own under `.claude/worktrees/`),
so every tool scopes inputs explicitly or it will scan nested checkouts:
- tsc: positive `include` + defensive `exclude` of `.worktrees`, `.claude/worktrees`.
- Biome: positive `files.includes` + `!!` force-ignores (nested roots otherwise fail `ci`).
- Vitest: explicit `include`/`exclude` (adds `.worktrees/**`, `.claude/**`, `dist/**`,
  `test/fixtures/**`). Vitest 5 no longer looks up a config in parent dirs, so each worktree uses
  its own `vitest.config.ts`.
- **`npm ci` in each new worktree.** Without it, Node resolution walks up into the main checkout's
  `node_modules` and silently hides dependency changes. The `biome-check` hook skips a worktree
  that has no `node_modules/.bin/biome` yet.
- Each worktree builds to its own `dist/` and **never deploys** (see `steam-sync-layout`).

## Sibling skills
`screeps-quality` (the gate these configs serve), `bot-testing` (Vitest config),
`steam-sync-layout` (why worktrees and `.js` placement are special here),
`low-priority-execution` (`nice -n 10` for heavy runs).
