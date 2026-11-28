---
name: deployment
description: How Screeps-Cells code reaches a server — SS3 credentials (location rules for this repo), private-server auth (X-Token plus X-Username, token rotation, screepsmod-auth createAuthToken run by the human), the scripts/screeps.mjs wrapper's subcommands, endpoint allow-list and refusals, why every upload passes an explicit branch, API upload vs file-drop into ../cells-dist (O4), the human-gated /deploy flow, the official-MMO path that Claude never executes, rate limits, and the legacy tools to avoid. Use when running or reviewing /deploy, touching scripts/screeps.mjs or scripts/sync-dist.mjs, handling credentials, or answering how code gets onto a server.
---

# Deployment

Deploy is **never** part of the pipeline. It is the human-run `/deploy`, from the main checkout,
never from a worktree and never from CI. Everything else in the studio talks to servers only to
probe or to run a scratch-branch `/server-test` (see `private-server-testing`).

## 1. Credentials (SS3 Unified Credentials File)
- SS3 search order: `$SCREEPS_CONFIG` → project `.screeps.yaml` → cwd → `$XDG_CONFIG_HOME/screeps/config.yaml`
  → `~/.config/screeps/config.yaml` → `%APPDATA%` → `~/.screeps.yaml`.
- **This repo: `$SCREEPS_CONFIG` or `~/.config/screeps/config.yaml` only.** The repo root is a
  Steam-synced branch folder (`steam-sync-layout`), so a credentials file there could be uploaded
  or committed. The wrapper **refuses a config path inside any git toplevel**. `.screeps.y*ml`,
  `.screeps.json`, `screeps.json`, `.screepsrc`, `.env*` are gitignored, hook-protected, and
  denied to `Read`.
- Shape (placeholders only — the human fills it in; agents never read or print it):
  ```yaml
  servers:
    private:
      host: 127.0.0.1
      port: 21025
      secure: false
      username: <your-username>
      token: <persistent token from auth.createAuthToken>
      # or password: <password> — the wrapper then signs in via /api/auth/signin
  ```
  SS3 has **no `branch` field** — branches are always explicit flags. node-screeps-api also accepts
  `path`/`ptr`/`season` keys (for the official server's PTR and `/season`) — verify in its docs at
  use-time before relying on them.
- `.screepsrc` (a `npx screeps` server's config) holds a **Steam Web API key** — never in the repo.

## 2. Private-server auth
- **screepsmod-auth** provides HTTP auth on a private server (detect: `GET /api/authmod`).
  Without it, the server is present-but-unusable for the wrapper.
- Raw HTTP needs **`X-Token` plus a non-empty `X-Username`** (passport-token). The `_token` query
  parameter works **only on the official server**. The backend may return a **rotated `X-Token`** in
  a response — the wrapper adopts it. `X-Server-Password` is sent from `SCREEPS_SERVER_PASSWORD` when
  the server sets `SERVER_PASSWORD`.
- Prefer a persistent token from **`auth.createAuthToken(user, desc?)`** in the **server CLI, run by
  you** (no password on disk). Agents never touch the server CLI: it has no authentication and
  evaluates arbitrary JS with full admin access. Its port is assumed to be game port + 1 (21026);
  read the server's config if it matters — it's denied either way.
- Websocket console: `ws://<host>:<port>/socket/websocket`, `auth <token>` → `auth ok <newtoken>`,
  `subscribe user:<id>/console` (id from `/api/auth/me`). `gz:` frames are base64 of zlib
  **deflate** and only appear after the client sends `gzip on`.

## 3. The wrapper (`scripts/screeps.mjs`)
Node 24 `fetch` + global `WebSocket` + `yaml`. `--server` defaults to `$SCREEPS_SERVER`, else
`private`. Run `node scripts/screeps.mjs` with no subcommand for the full usage. JSON on stdout, logs on stderr, tokens redacted in
every error. Exit codes: `0` ok · `2` usage · `3` refused · `4` absent · `5` unusable · `6`
test-failure · `75` lease timeout (meanings: `private-server-testing` §3).

| Subcommand | Effect | Permission |
|---|---|---|
| `probe` (JSON `state: absent\|unusable\|ready`), `branches`, `code-get`, `verify`, `memory-get`, `time`, `console-tail` | read-only | allowed |
| `restore` | re-activates a recorded branch after a crash | allowed |
| `upload`, `clone`, `activate`, `session` | mutating | **ask** prompt |

- **Frozen endpoint allow-list:** version, authmod, admin-utils `GET /stats` (read-only; detection
  probe), auth/signin, auth/me, user/branches, user/code GET/POST, clone-branch,
  set-active-branch, user/memory GET, game/time, world-status, plus the console websocket. Any addition is a **Critical** security-review item. Destructive
  endpoints (respawn, delete-branch, console POST, memory POST, memory-segment, place-spawn,
  `game/add-*`/`create-*`/`remove-*`, account endpoints) are absent by design.
- **Every `POST /api/user/code` passes `branch`.** Omitting it defaults to **`$activeWorld`** — the
  live branch. Errors come only for a *named* nonexistent branch ("branch does not exist").
  Module names starting with `$` are dropped; `main` is forced to exist; `.`/`/` in names are
  escaped. The upload **replaces the whole module set atomically** (stale modules disappear).
  `verify` = `GET /api/user/code?branch=` diffed against `dist/`.
- **Refusals (exit 3):** official host or name unless `SCREEPS_ALLOW_OFFICIAL=1` **and** an
  interactive TTY y/N; `upload`/`activate`/`session` when `CI` or `GITHUB_ACTIONS` is set; upload to
  the active branch without `--allow-active`; a missing branch without `clone` (names ≤ 30 chars;
  ≤ 30 branches); a `dist/` that is missing, has subdirectories, stale modules or `$` names, or
  exceeds 5 MB; a config path inside a repo; **credentials over plain `http:`/`ws:` to a
  non-loopback host**. Loopback means 127.0.0.0/8, `::1` or `localhost`. This check runs before
  any network contact and has no override flag: a server on another LAN host needs an https
  (`secure: true`) SS3 entry.
- **Never follows redirects** (`redirect: "error"`), so credential headers can't be forwarded to
  another host.
- `code-get --out` sanitizes module names before using them as artifact filenames.
- `POST /api/user/console` and `POST /api/user/memory` are **queued and run next tick**, return no
  result, and are not used (denied) — console executes code in your sandbox; memory with no path
  replaces all Memory.
- `set-active-branch` causes a global reset. It takes `activeName ∈ {activeWorld, activeSim}` — observed in the bundled server source (backend 3.3.3 / driver 5.3.0, 2026-11-28); re-check on server upgrade; the wrapper uses `activeWorld`.

## 4. Two deploy modes (O4)
- **API upload — default when credentials exist.**
  `node scripts/screeps.mjs upload --branch <live> --allow-active` then `verify`. Atomic, removes
  stale modules, verifiable.
- **File-drop — no credentials needed.** `npm run deploy:local` = `npm run build && node
  scripts/sync-dist.mjs ../cells-dist`. `sync-dist` writes each file to a temp name and renames it
  into place, deletes depth-1 `*.js` not in `dist/`, refuses subdirectories, refuses in CI, and
  requires a destination that exists, is outside every git toplevel, and is a **sibling of the main
  checkout**. The Steam client then uploads. Whether it propagates *deletions* is recorded in
  Project specifics by `/setup` (P2); if not, follow with `verify` (and an API upload to clear
  stale modules) when credentials exist.
- `npm run build` **no longer deploys** (the old `outDir: ../cells-dist/` is retired: wrong target
  from worktrees, stale modules, half-built uploads into a watched folder).

## 5. `/deploy` (human-gated)
1. Refuse in a worktree (`git rev-parse --git-dir` ≠ `--git-common-dir`) or when `CI`/`GITHUB_ACTIONS`
   is set.
2. Clean build + `nice -n 10 npm run check` green.
3. Show the module list and the diff vs live (`verify --branch <live>` if credentials exist).
4. ⏸ Confirm.
5. Deploy via `--api` or `--file` as above (both prompt).

## 6. Official MMO — Claude never executes it
- Claude **prints**, for the human to type in their own terminal:
  `SCREEPS_ALLOW_OFFICIAL=1 node scripts/screeps.mjs upload --server <official-name> --branch <non-active>`.
  `SCREEPS_ALLOW_OFFICIAL` and `--server main|season|ptr` are denied to agents; the wrapper also
  requires a TTY y/N.
- Upload to a **non-active** branch; activating it is a separate manual step in the game UI.
- Use a **limited auth token** (Account settings → Auth tokens) scoped to `POST /api/user/code`
  plus branches/code `GET`; stored only in the SS3 file outside the repo. Password/Basic auth for
  tools is unsupported.
- Rate limits per token: global 120/min; `POST /api/user/code` 240/day; `set-active-branch`
  240/day; `GET /api/user/code` 60/h; memory `GET` 1440/day, `POST` 240/day; console `POST`
  360/h; room-terrain 360/h; memory-segment `GET` 360/h, `POST` 60/h; over-limit → 429 with
  `X-RateLimit-*`. Branches are account-wide; Memory is per shard; seasonal server under `/season`.
- Never from CI. The CI workflow has `contents: read` and no secrets.

## 7. Avoid
- `rollup-plugin-screeps` (1.0.1, 2020) and `grunt-screeps` — legacy.
- The `screeps-api` CLI (`call` reaches any endpoint, including respawn) — denied. The library
  (2.1.0, ESM) isn't needed; the wrapper uses `fetch`.
- `npx screeps …`, `screeps-launcher`, raw mutating `curl` — denied; use the wrapper.
- **Binary (`.wasm`) modules:** the upload wire format is unconfirmed (not in docs, backend, or
  screeps-api). Out of scope; if ever needed, verify the format at use-time in backend-local source
  first.

## Sibling skills
`steam-sync-layout` (branch folders and `../cells-dist`), `private-server-testing` (scratch-branch
sessions), `typescript-toolchain` (the clean build that produces `dist/`).
