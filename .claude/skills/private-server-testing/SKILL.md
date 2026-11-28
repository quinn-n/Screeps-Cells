---
name: private-server-testing
description: The conditional live private-server pass — declared server-test targets and their isolation (shared-colony capped at ticked-clean, user-run disposable servers licensing outcome-asserted, isolated-user as a future option), preconditions (gate green, SERVER-TEST SAFE, human approval), the read-only probe and its absent / present-but-unusable / ready states, the scratch-branch session run by scripts/screeps.mjs (lease, crash recovery, snapshot, upload, verify, activate, observe, restore), the reachable / uploaded / ticked-clean / outcome-asserted tiers and what each licenses, the per-target report, retryable vs terminal degrade reasons, and the safety rules. Use for /server-test, the /feature or /implement private-server step, any probe of a Screeps server, or any claim that something was verified on a server.
---

# Private-server testing

Run the bot's final code on a real Screeps server for N ticks — **only when** a declared target is
reachable, the change is certified safe for it, and a human has said yes. Everything goes through
the repo-owned wrapper `scripts/screeps.mjs`; the studio never issues raw mutating HTTP, never
touches the server CLI, and never installs, starts, or resets a server.

**Degradation is a stated outcome, never a silent one — and never a pipeline failure.** No server,
no credentials, an UNSAFE certification: the pass becomes a no-op that reports a reason, and the
affected checks stay in the `## User Test Plan`.

## 1. Targets and isolation (decision D2 — binding)
The key fact: **Memory and game state are per user, not per branch.** A scratch branch on your
normal server runs test code against your real colony — it spawns, spends energy, and runs Memory
migrations the restored branch must survive. So the claim a run can license depends on the
target's **isolation**, declared in CLAUDE.md **Project specifics → Server-test targets**, each
`{name, SS3 server name, branch, isolation}`:

| Isolation | Example | Tier cap | Why |
|---|---|---|---|
| `shared-colony` | **default** `steam-local: server=private branch=cells-test` | **`ticked-clean`** | your real colony and Memory — outcomes are confounded by the live colony and must not be driven destructively |
| `disposable` | a server **you** run yourself (screeps-launcher/Docker, or `npx screeps init && npx screeps start`) and declare as throwaway | **`outcome-asserted`** | nothing of value can be harmed; assertions are attributable |
| `isolated-user` | *(future, not configured)* a dedicated test user on the local server | `outcome-asserted`, only for criteria that don't depend on world interaction | separate Memory, shared world |

- **The studio detects and probes a disposable server; it never installs, starts, stops, or resets
  one.** `npx screeps*` and `*screeps-launcher*` are denied to agents. You start it in your own
  terminal, add an SS3 entry for it, and declare the target. If it runs on another LAN host rather than
  loopback (127.0.0.0/8, `::1`, `localhost`), the entry must be https (`secure: true`). The wrapper
  refuses to send credentials over plain http to it (exit 3, before any network contact, no
  override). Its Steam Web API key (`.screepsrc` /
  `STEAM_KEY`) never goes in the repo.
- A target's isolation is what **you** declared. The studio doesn't upgrade it, and treats an
  undeclared server as not a target.
- An `isolated-user` target needs a human to create the user and place its spawn once
  (`place-spawn` and `createAuthToken` are denied to agents).

## 2. Preconditions (all required; the command checks them, the tester re-checks)
1. **Gate green** on the exact tree being tested: `nice -n 10 npm run check` in the cwd (worktree
   OK). This also builds `dist/`.
2. **`SERVER-TEST: SAFE`** from `game-mechanics-reviewer`, fresh for the current diff. It emits
   exactly:
   ```text
   SERVER-TEST: SAFE — <reason>          (or)   SERVER-TEST: UNSAFE — <reason>
   Certified diff: <base>..<HEAD>, working tree <clean|dirty: files>
   ```
   "Fresh" means `<HEAD>` equals `git rev-parse HEAD` now and the working-tree part matches
   `git status --porcelain -- src/` (clean, or the same changed `src/` files); any later edit voids
   it → "stale certification" (retryable: re-run `game-mechanics-reviewer`). SAFE means: Memory reads/writes
   backward-tolerant in both directions (`memory-schema` §3); no destructive intents beyond normal
   play (no `suicide`/`destroy`/`unclaim`/structure removal unless the plan scopes it); no writes to
   Memory root keys the live code depends on. `UNSAFE — <reason>` stops the pass; the reason is
   recorded.
3. **Human ⏸ before activation** showing: target, isolation, tier cap, scratch branch (and whether
   it must be created — `--create` needs an explicit yes), N ticks (default 20), and the currently
   active branch that will be restored.
4. **Run after review, on final code.** Never mid-pipeline.

## 3. Probe (read-only; cheapest first)
Before `/setup` has installed the wrapper, only presence can be checked:
```sh
curl -fsS -m 3 http://127.0.0.1:21025/api/version     # absent ⇢ connection refused / timeout
```
After setup:
```sh
node scripts/screeps.mjs probe --server <ss3-name>     # JSON on stdout, logs on stderr
```
Order inside the probe: `/api/version` → `/api/authmod` → admin-utils `/stats` → credentials file →
`/api/auth/me` → `/api/user/world-status` → `/api/user/branches` → two `/api/game/time` samples
(is time advancing?).

**Parse the JSON fields; never substring-match** (a body containing the word "ok" proves nothing).
The probe result's fields:

| Field | Meaning |
|---|---|
| `state` | `"absent"` \| `"unusable"` (present-but-unusable) \| `"ready"` |
| `reason` | `null` when ready; otherwise one short reason from the list below |
| `retryable` | boolean — how the reason is tagged in the User Test Plan |
| `server` | `{ name, host, port }` of the SS3 entry (never a token) |
| `packageVersion` | from `/api/version` (optional upstream → may be `null`) |
| `authmod` | screepsmod-auth version, or `null` |
| `activeBranch` | currently active branch (what a session will restore) |
| `branches` | branch names; `branchCount` against the 30 limit |
| `tickMs` | observed ms per tick from the two `/api/game/time` samples (`null` if time isn't advancing) |

`tickMs` feeds the Bash timeout formula in §4. If the installed wrapper's output differs from this
table, the wrapper (`scripts/screeps.mjs` and its unit test) is the source of truth — report the
drift instead of guessing.

**Wrapper exit codes** (every subcommand):

| Code | Meaning | What the caller does |
|---|---|---|
| `0` | ok — the subcommand did what it said (for `session`: ran and restored; tier in the JSON) | parse the JSON |
| `2` | usage error (bad/missing flags) | fix the invocation; never retry blindly |
| `3` | **refused** by a safety rule (official host without TTY approval, `CI` set, upload to the active branch without `--allow-active`, config path inside a repo, bad `dist`, credentials over plain http to a non-loopback host) | stop; report the refusal verbatim; never work around it |
| `4` | absent — server not reachable | degrade, retryable |
| `5` | present-but-unusable — `reason` says why | degrade with that reason |
| `6` | test-failure — the session ran and restored, but exceptions were observed or an assertion failed | a **defect** → `/fix` route, tier JSON still emitted |
| `75` | lease timeout (another session holds the server) | degrade, retryable |

**States:**
- **absent** — refused/timeout (server not running, Steam client closed).
- **present-but-unusable** — report each **distinctly** (most are a quick human fix): no
  screepsmod-auth (`/api/authmod` missing); no credentials file; auth rejected; user has no room
  (world-status not `normal`; values `empty|lost|normal`, observed in the bundled server source (backend 3.3.3 / driver 5.3.0, 2026-11-28); re-check on server upgrade); server paused (time not advancing); scratch
  branch missing (needs `--create` approval); branch limit (30) reached; a **pending restore** from
  a crashed run.
- **ready**.
- **Categorically absent — never probed, never claimed:** the official MMO (human-only, see
  `deployment`), and official-only APIs (`Game.cpu.generatePixel`, `unlock`) on a vanilla private
  server.

The server CLI port (assumed game port + 1, i.e. 21026) is **never** contacted — not even to probe.

## 4. The session (one process, teardown guaranteed)
```sh
node scripts/screeps.mjs session --server <ss3-name> --branch <scratch> --ticks <N> \
  --artifacts screeps-artifacts/<UTC-timestamp> --isolation <shared-colony|disposable|isolated-user> \
  [--create] [--assert-file test/server/<slug>.json] [--heartbeat <memory.path>]
```
- `--server` defaults to `$SCREEPS_SERVER`, else `private` (the same for every subcommand). Always
  pass it explicitly from the resolved target anyway.
- `--isolation` defaults to `shared-colony`; pass the target's declared isolation. The wrapper
  caps the tier by it.
- `--heartbeat <memory.path>` names a Memory path the bot updates every tick. The wrapper reads it
  from the end-of-run Memory as execution evidence (use the method recorded in Project specifics).
(an `ask` rule prompts; never retried destructively). Set the Bash tool timeout to
`(N × tickMs) + 120 s`, capped at 600 s; if that cap can't cover N ticks, lower N.

**Manual crash recovery:** `node scripts/screeps.mjs restore --server <ss3-name>` re-activates the
branch recorded in a pending `.restore.json` (left by a session that died, or kept because a
session's read-back failed — the record is only cleared after a successful read-back), reads it
back, and clears the record. Its JSON carries `hadRecord` (`false` means nothing was
pending, exit 0) and, when `true`, `active`, `expected` and `readBack`. Run it when the probe reports
"pending restore". It never touches Memory.

What the wrapper does, in order:
1. **Lease** — atomic `mkdir` of
   `<XDG_RUNTIME_DIR, else TMPDIR, else /tmp>/claude-screeps-locks/<host>_<port>_<user>.lock`
   (outside every worktree), with sibling `.owner`/`.meta`/`.restore.json` files. Stale = owner PID
   dead **and** mtime > 45 min. Waits up to 30 min polling every 10 s → exit 75 (degrade,
   retryable). This serializes a `/features` fan-out on one server.
2. **Crash recovery** — a pending `.restore.json` from a crashed run is restored first.
3. **Snapshot** — the active branch, game time, and a gzipped **forensic** Memory copy into the
   artifacts dir.
4. **Upload + verify** to the scratch branch (always with an explicit `branch`), then **activate**
   it (a global reset).
5. **Observe** — subscribe to `user:<id>/console` over the websocket (and `user:<id>/cpu`, which sends
   `{cpu, memory}` — observed in the bundled server source (backend 3.3.3 / driver 5.3.0, 2026-11-28); re-check on server upgrade), count ticks via `/api/game/time`, collect exceptions.
   A tick that takes longer than 3× the observed tick duration ⇒ "paused".
6. **Restore in `finally` + SIGINT/SIGTERM** — re-activate the original branch, **read it back**,
   release the lease. (`set-active-branch` takes `activeName ∈ {activeWorld, activeSim}` — observed in the bundled server source (backend 3.3.3 / driver 5.3.0, 2026-11-28); re-check on server upgrade; the
   wrapper uses `activeWorld`.)
7. Emit the tier JSON.

### Outcome assertions (`disposable` / `isolated-user` targets only)
Declared as test code, evaluated by the wrapper **before** it restores:
- The feature's `server:outcome` acceptance criteria become a committed, reviewed file
  `test/server/<slug>.json` (written by `implementer`/`test-engineer` in the feature's slice):
  ```json
  {
  	"assertions": [
  		{ "id": "AC3", "memoryPath": "creeps", "op": "countGte", "value": 2 },
  		{ "id": "AC5", "memoryPath": "cells.schema", "op": "equals", "value": 2 },
  		{ "id": "AC6", "memoryPath": "rooms.W1N1.sources", "op": "exists" }
  	]
  }
  ```
  `memoryPath` is a dotted path into the user's Memory; `op` is one of `exists`, `equals`, `gte`,
  `lte`, `countGte` (number of keys/elements). No code, no expressions — data only.
- `session --assert-file <path>` reads Memory (allow-listed `GET`) at the end of observation,
  **before** the restore, evaluates each assertion, writes `memory-end.json.gz` and the per-id
  results into the artifacts dir and the tier JSON, and exits `6` if any failed.
- `private-server-tester` passes `--assert-file` **only** for a `disposable` or `isolated-user`
  target. On `shared-colony` it never does, and the wrapper's `--isolation` cap keeps the tier at
  `ticked-clean` regardless.
- Each asserted criterion that held is licensed; a failed one is a defect; an assertion the wrapper
  couldn't evaluate (path absent, unsupported op) licenses nothing and is reported as such.
- If the installed wrapper doesn't support `--assert-file`, the tier stops at `ticked-clean` with
  reason "no outcome-assertion support" (retryable after a wrapper change). **Never** read Memory
  after the restore and attribute it to the test.

## 5. Tiers — per target (server × user × branch × isolation), never global
| Tier | Reached when | Licenses |
|---|---|---|
| `reachable` | probe got a valid `/api/version` | **nothing** |
| `uploaded` | modules accepted and the `GET` diff equals the build | the deploy plumbing only |
| `ticked-clean` | ≥ N ticks after activation, **zero console exceptions**, and **execution evidence** (cpu > 0 on the cpu channel, or the `--heartbeat` Memory path); without evidence it stays `uploaded` ("no execution evidence") | "loads and runs without exceptions on engine `<packageVersion>`" criteria |
| `outcome-asserted` | the declared Memory/state assertions held after N ticks — **only on `disposable` or `isolated-user` targets** | exactly those asserted criteria |

A zero exit code, a clean console or a tick count shows the code **ran** — not that it did the
right thing. Outcome criteria on a `shared-colony` target stay human (or sim-asserted with the
engine version stated — `headless-simulation`), tagged *terminal for this target, retryable on an
isolated target*.

## 6. Report shape (one block per target)
`private-server-tester` returns its findings under the heading **`## Private-server pass result`**:
```text
## Private-server pass result
Target steam-local (private@127.0.0.1:21025, user=<u>, branch=cells-test, isolation=shared-colony, engine=<v>)
  → Tier: ticked-clean (20/20 ticks, 0 exceptions, cpu evidence)
  · Licensed: AC2, AC4
  · Not licensed: AC3 (outcome; shared-colony caps tier — terminal for this target, retryable on an isolated target)
  · Restore: active=cells-dist ✔ read-back
  · Artifacts: screeps-artifacts/<ts>/ (local only)
```
The user name is a placeholder in anything that leaves the machine. Never paste artifacts,
endpoints or tokens into PR bodies.

## 7. Degrade reasons
- **Retryable** (re-run `/server-test` and the list shrinks): server not running; Steam client
  closed; no credentials; auth failed; no auth mod (a human installs it); no room; paused; scratch
  branch missing; branch limit; lease timeout; UNSAFE certification (after a fix); pending restore
  (run `restore`); no execution evidence; no outcome-assertion support; stale certification;
  wrapper not installed (run `/setup`).
- **Terminal** (re-running changes nothing): official-only APIs; outcome criteria on a
  shared-colony target; long-horizon behaviour beyond N; multi-player interactions; visual /
  RoomVisual judgment.

## 8. Safety rules
- **Wrapper-only HTTP.** The only raw requests an agent types are the two read-only `curl` probes
  (`/api/version`, `/api/authmod`). Mutating curl, the CLI port, destructive endpoints and CLI verbs
  are denied in `settings.json` **and** blocked by the `guard-screeps-commands` hook; the wrapper
  has a frozen endpoint allow-list. Deny rules alone aren't a boundary — the hook and wrapper are.
- **Tick rate is never changed.** No `setTickDuration`/`setTickRate`, no pause/resume.
- **Memory is never written.** The session keeps a forensic copy only; restoring Memory is a
  human act outside the studio.
- **Snapshot and restore the active branch**, in `finally` + signal handlers + crash recovery;
  confirm by read-back. Never delete branches.
- **Never install** mods, servers or tooling; never start/stop/reset a server — detect, report,
  degrade.
- **Artifacts** go to `screeps-artifacts/` only (gitignored and in `info/exclude`), never into a
  commit or PR body.
- **⏸ before activating** on any target; on a shared colony the prompt says so in words.
- Credentials live only in `$SCREEPS_CONFIG` or `~/.config/screeps/config.yaml` (see `deployment`);
  agents never read them.

## Sibling skills
`deployment` (wrapper, credentials, auth), `memory-schema` (backward tolerance behind SAFE),
`headless-simulation` (the other way to license outcomes), `steam-sync-layout` (why the scratch
branch is never a folder you write).
