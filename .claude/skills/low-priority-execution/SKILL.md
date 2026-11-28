---
name: low-priority-execution
description: How to run this project's compute-heavy commands (npm run check/lint/typecheck/build/test/test:unit/test:smoke/test:sim/coverage, the native npm ci --prefix test/sim install, and the Biome hook) at lowered OS priority so they don't lag the machine — nice -n 10 on Linux, taskpolicy -b on macOS, a BelowNormal shell on Windows — while never swallowing the exit code and never slowing CI. Use whenever invoking or wiring any long-running or CPU/IO-heavy command locally, or editing a hook that runs one.
---

# Low-priority execution

Local/interactive runs of compute-heavy commands — the `npm run check` gate (Biome, tsc twice,
Vitest), the test projects, coverage, and the native `test/sim` install — should run at **lowered
OS priority** so they don't lag the rest of the machine (including the Steam client and a running
private server). **CI runs at full priority** — there's nothing to yield to, and lowering it just
slows the run. The wrapper must **never swallow the command's exit code** — the gate depends on it.

Default niceness: **`nice -n 10`** — balanced; it yields under contention without starving.
Escalate to **`nice -n 19`** / Windows **`Idle`** only for pure-background runs you're not waiting on.

## The convention

| OS | Default low-priority form | Notes |
|----|---------------------------|-------|
| **Linux** | `nice -n 10 <cmd>` | Niceness inherits across fork/exec, so wrapping the runner (`nice -n 10 npm run check`) covers every tool npm spawns (Biome, tsc, Vitest workers). Only bites under CPU contention. `nice` is stripped before permission matching, so the underlying command's own rule (`Bash(npm run check*)`) still matches. **Do not type `ionice` in an agent-invoked command**: it's an exec wrapper no `Bash(...)` rule can auto-approve, so it prompts every time — and it's opportunistic anyway (BFQ-only). The `low_prio` hook helper below may still use it, because hook scripts run without permission matching. |
| **macOS** | `taskpolicy -b <cmd>` | Throttles **both CPU and disk I/O**; ships in `/usr/bin`. `nice -n 10 <cmd>` also works but is CPU-only. No `ionice`. Agent-typed commands still use `nice -n 10` so they match the allow rules; `taskpolicy` belongs in the hook helper. |
| **Windows (PowerShell, reliable)** | `(Get-Process -Id $PID).PriorityClass='BelowNormal'; <cmd>` | Lower the shell, then run the command normally — children inherit `BelowNormal`, and the exit code flows via `$LASTEXITCODE`. Use a subshell: `powershell -NoProfile -Command "(Get-Process -Id $PID).PriorityClass='BelowNormal'; npm run check"`. |
| **Windows (alternatives — verify-at-use-time)** | cmd: `start "" /belownormal /b /wait <cmd>` · PS: `Start-Process <cmd> -PassThru -NoNewWindow` then set `.PriorityClass` | **Exit-code propagation is NOT guaranteed** (`start /b /wait` for non-batch programs; PowerShell bug #5421/#20400 for `Start-Process`). Smoke-test that a non-zero exit propagates before relying on either in a gate. |

## Rules

1. **Never swallow the exit code.** `nice`/`ionice`/`taskpolicy` exec through and return the
   child's status. Don't pipe a gate into `tail`/`head` without `set -o pipefail`; never `|| true`.
2. **No-op in CI.** When `$CI` / `$GITHUB_ACTIONS` / `$GITLAB_CI` is set, run at full priority. The
   CI workflow runs plain `npm run check`.
3. **Contention only.** A good-neighbour tool, not a speed knob.
4. **Invocation-level only.** Never bake `nice` into `package.json` scripts or `ci.yml` — the
   scripts stay plain so CI runs full speed.
5. **No permission-rule entries for the wrapper.** No `Bash(nice*)` (redundant — it's stripped),
   no `Bash(ionice*)` (can't match), no `Bash(taskpolicy*)` (would auto-approve *any* command
   behind it). `settings.json` has none; keep it that way.
6. **Timing-sensitive runs:** `npm run test:sim` drives a real engine with timeouts; under
   contention it can trip them. Keep the `nice`, but give it a generous Bash timeout (up to the
   600000 ms tool maximum) and generous scenario timeouts rather than dropping priority.

## This project's commands, wrapped

Prefix the runner, not each inner tool:
```sh
nice -n 10 npm run check                 # the gate: lint + typecheck + build + test + cycles
nice -n 10 npm run lint                  # biome ci --error-on-warnings .
nice -n 10 npm run typecheck             # tsc --noEmit -p tsconfig.test.json
nice -n 10 npm run build                 # clean + tsc -p tsconfig.json
nice -n 10 npm test                      # unit + smoke (smoke builds .vitest/smoke-dist)
nice -n 10 npm run test:unit             # or test:smoke
nice -n 10 npm run test:sim              # opt-in sim tier — generous timeout
nice -n 10 npm run coverage
nice -n 10 npm install --prefix test/sim --ignore-scripts=false   # FIRST sim install (no nested lockfile yet); native compile (ask prompt)
nice -n 10 npm ci --prefix test/sim --ignore-scripts=false        # every later sim install; native compile (ask prompt)
nice -n 10 ./node_modules/.bin/tsc --noEmit -p tsconfig.test.json   # a single tool directly
```
Root `npm ci` is mostly I/O; wrapping it is optional.

**Not wrapped** (cheap, or they talk to a server and should finish promptly): the `curl` probes,
every `node scripts/screeps.mjs …` call (including `session`, which is timing-driven by the
server's ticks), `node scripts/cycles-canary.mjs` when run alone (it's small), `npm ls`/`npm view`,
and `git`.

## Canonical bash helper (for hooks)

`.claude/hooks/biome-check.sh` embeds this verbatim and calls `low_prio "$BIOME" check …`. Add it to
any future hook that shells out to a heavy tool:
```sh
# Run a compute-heavy command at low OS priority locally; full speed in CI.
# Preserves the command's exit code. Degrades to a plain run if no tool is available.
low_prio() {
  if [ -n "${CI:-}${GITHUB_ACTIONS:-}${GITLAB_CI:-}" ]; then "$@"; return; fi
  if [ "$(uname -s)" = "Darwin" ] && command -v taskpolicy >/dev/null 2>&1; then
    taskpolicy -b "$@"; return
  fi
  if command -v nice >/dev/null 2>&1; then
    if command -v ionice >/dev/null 2>&1; then ionice -c3 nice -n 10 "$@"; else nice -n 10 "$@"; fi
    return
  fi
  "$@"
}
```
The `${CI:-}` default-expansions are `set -u`-safe (the hooks use `set -u`). Don't change the
hook's violation/exit-code logic; `low_prio` returns the tool's own status.

## Sibling skills
- `screeps-quality` — the gate these commands run; this skill is only how to run it as a good
  neighbour locally.
- `headless-simulation` — the native install and the timing-sensitive sim tier.
