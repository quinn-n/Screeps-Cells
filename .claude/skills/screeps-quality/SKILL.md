---
name: screeps-quality
description: The Screeps-Cells quality gate (npm run check = lint, typecheck, build, test, cycles), what each step catches and what its failure means, Biome/tsc/Vitest exit-code semantics, the three-layer import-cycle gate, the npm task vocabulary, the suppression policy, and the definition of done. Use whenever writing, reviewing, refactoring or testing bot code, wiring a script, or deciding whether a change is finished.
---

# Screeps quality standards

The bar every change clears, and the one command that proves it. CLAUDE.md's hard rules say
*what* the bot must do; this skill says *how you know* it does.

## The gate

```sh
nice -n 10 npm run check     # locally (see low-priority-execution)
npm run check                # CI — same gate, full priority, no nice
```

`check` is `npm run lint && npm run typecheck && npm run build && npm test && npm run cycles`.
It stops at the first failing step. **Green `check` is the floor of "done", not the whole of it**
(see Definition of done).

| Step | Runs | Catches | A failure means |
|---|---|---|---|
| `lint` | `biome ci --error-on-warnings .` | formatting drift, unorganized imports, lint rules (incl. **runtime import cycles** via `suspicious.noImportCycles`, `useImportType`, `noNonNullAssertion`, and in `src/**` `noCommonJs` + `noNodejsModules`), **zero files processed** | Fix the code. Formatting and import order: `npm run fmt`, then re-read the file. Zero files: the `files.includes` globs are broken — never "fix" with `--no-errors-on-unmatched`. |
| `typecheck` | `tsc --noEmit -p tsconfig.test.json` | type errors across `src/**` **and** `test/**` (with Node types for tests only) | A real type error, a missing `override`, a stray `any`. Fix it; don't widen types to make it pass. |
| `build` | `npm run clean && tsc -p tsconfig.json` | the production config: no Node/DOM types, `noEmitOnError`, flat emit to `dist/` | `src/` doesn't compile for the engine. Common cause: a Node/DOM global leaked into bot code. |
| `test` | `vitest run --project unit --project smoke` | unit behaviour under mocked globals; the smoke harness loading the real compiled modules under the engine's strict `require` | A behaviour regression, or a load-order/cycle/Node-API problem in the emitted code. Read the failing test, never weaken it. |
| `cycles` | `node scripts/cycles-canary.mjs` | the cycle **detector** itself going blind (Biome upgrade, config drift, fixture root not honoured) | Not your code — the canary fixture no longer behaves. Investigate before trusting any lint result. |

Optional, outside the gate: `npm run test:sim` (headless simulation, opt-in — see
`headless-simulation`) and `npm run coverage` (unit project, v8 provider).

### Exit-code semantics (verified 2026-11-28 against Biome 2.6.9 / tsc 7.0.2)
- Biome: errors → exit 1; warnings only → exit 0, **exit 1 with `--error-on-warnings`** (which `lint`
  uses); **zero files processed → exit 1** unless `--no-errors-on-unmatched`. `--skip=project`
  suppresses `noImportCycles` — fine for the per-file hook, never for the gate.
- tsc: non-zero on any diagnostic; `noEmitOnError` means a failed build leaves no partial `dist/`
  (the `clean` step already removed the old one).
- A gate whose exit code is swallowed is broken. Never pipe a gate step into `tail`/`head` without
  `set -o pipefail`; never wrap it in `|| true`.

## The cycle gate (decision D1 — binding)

The engine's `require` **throws** on a circular reference (`Circular reference to module '<n>'`);
there is no Node-style partial-exports fallback. A runtime cycle crashes the global at load. Three
layers, each independently owned and verified:

1. **Biome `noImportCycles`** (`ignoreTypes: true`) inside `npm run lint` — catches value-import
   cycles in `src/`, ignores `import type`. Verified: 0 runtime cycles in current `src/`; the 5
   existing type-only edges (`allocator.base.ts`, `allocator.ts`, `creep.base.ts`,
   `creep.worker.ts`, `room.ts`) are harmless **only while they stay `import type`**. Mixed imports
   (`import { type X, y }`) carry a value edge; prefer a separate `import type { X }`.
2. **The smoke harness's strict `require`** — loads the real emitted `.js` in a `node:vm` context
   that throws on re-entry exactly like the engine, with every module tried as the entry.
3. **The canary** (`npm run cycles`) — runs Biome in `test/fixtures/cycle-canary/` (its own root
   `biome.json`): must exit 1 with a `noImportCycles` diagnostic on `cycle/` and exit 0 on `types/`.
   Verified: the fixture's own root is honoured, and turning the rule off makes the canary fail.
   A harness unit test also asserts synthetic cyclic modules throw `/Circular/`.

**madge is not used.** madge 8.0.0 crashes at module load under TS 7 in every mode (hoisted
`ts-api-utils` resolves TS 7, which has no JS API), and with a `.madgerc` it passes silently on 0
files. `/setup` offers to remove the dead devDependency.

**Any cycle or graph tool must prove it saw a non-empty graph** (module count > 0, or a canary that
must fail). A check that can silently process nothing is worse than no check. If someone proposes
dpdm/skott later, that's a planned change with a use-time verification under TS 7 hoisting, not a
drop-in.

## The task vocabulary

Everything runs through npm scripts — never `npx`, never a global binary.

| Task | Command |
|---|---|
| clean | `npm run clean` (`node -e "require('node:fs').rmSync('dist',{recursive:true,force:true})"`) |
| build | `npm run build` (`npm run clean && tsc -p tsconfig.json`) |
| fmt | `npm run fmt` (`biome check --write .`) |
| lint | `npm run lint` (`biome ci --error-on-warnings .`, incl. noImportCycles) |
| typecheck | `npm run typecheck` (`tsc --noEmit -p tsconfig.test.json`) |
| test / test:unit / test:smoke | `vitest run --project unit --project smoke` / `--project unit` / `--project smoke` |
| test:sim (opt-in) | `vitest run --project sim` (spawns `node --no-node-snapshot`) |
| coverage | `vitest run --coverage --project unit` |
| cycles | `node scripts/cycles-canary.mjs` |
| check (gate) | `npm run lint && npm run typecheck && npm run build && npm test && npm run cycles` |
| deploy:local (human) | `npm run build && node scripts/sync-dist.mjs ../cells-dist` |
| screeps (wrapper) | `node scripts/screeps.mjs <probe\|branches\|code-get\|verify\|upload\|clone\|activate\|restore\|memory-get\|console-tail\|time\|session>` |

Scripts are chained explicitly (`npm run clean && …`) because `.npmrc` sets `ignore-scripts=true`,
which skips `pre`/`post` hooks (it still runs the named script). Single-tool runs go through the
local binary: `./node_modules/.bin/biome …`, `./node_modules/.bin/tsc …`,
`./node_modules/.bin/vitest …`.

## Suppressions and test integrity
- **Never weaken a test to make it pass** — no deleted assertions, loosened expectations, skipped
  cases, or `test.todo` replacing a failing test. A test that is genuinely wrong is fixed with a
  stated reason in the change log.
- `// biome-ignore lint/<group>/<rule>: <reason>` and `// @ts-expect-error <reason>` are allowed
  **only** with a specific rule and a reason a reviewer can check. Never a blanket ignore, never
  `@ts-ignore`, never a config-level rule downgrade to silence one site.
- No snapshot update (`-u`) without reading the diff and saying why the shape changed (a Memory
  snapshot change is a schema change — see `memory-schema`).

## Hand-review checklist (quality-reviewer)
- Correctness first; then the rules the gate can't see:
  - `declare` (never initialize) fields that narrow engine members; `override` where shadowing;
    no stray `any` or `!`; `import type` for type-only imports.
  - Flat module names, `./` relative imports only, no index/folder imports, no Node/DOM API.
  - Lodash 3.10 API only (the v4-only list is in `screeps-runtime`); prefer native ES.
  - Every action's return code checked; no game object held across ticks.
  - Tests use real class stubs and meaningful assertions; mocks match engine behaviour
    (see `bot-testing`).
  - Simplicity: no speculative abstraction, no dead code.
- Defer CPU cost to `cpu-performance-reviewer`, game rules and Memory safety to
  `game-mechanics-reviewer`, credentials/network/supply chain to `security-reviewer`.

## Definition of done
1. `npm run check` green (locally under `nice -n 10`; CI runs the same gate).
2. `simulation-tester` mapped **every** acceptance criterion to the test that evidences it; an
   unmapped criterion is a coverage gap, not a user item.
3. Review verdicts APPROVED (quality always; security, cpu-performance and game-mechanics on the
   board); no open Must-fix.
4. Memory changes ship with an initializer/migration and a round-trip test; the feature states and
   meets a per-tick CPU budget.
5. New dependencies arrived via `npm install -D`, with `package.json` and `package-lock.json`
   committed together.
6. Anything automation couldn't reach is in the `## User Test Plan`, with its reason.

## Sibling skills
`typescript-toolchain` (the configs behind each step), `bot-testing` (what the `test` step runs),
`low-priority-execution` (how to run the gate locally), `screeps-runtime` (the engine rules the
hand review enforces).
