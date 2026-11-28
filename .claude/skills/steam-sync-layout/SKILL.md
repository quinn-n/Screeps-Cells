---
name: steam-sync-layout
description: Why this repo's filesystem is special — the repo root is itself a Steam-client-synced Screeps code branch (Screeps-Cells), depth-1 folders of the server scripts dir are branches, sync is two-way, and .js files become modules — plus the rules that follow (no *.js at a repo or worktree root, no credentials in the repo, ../cells-dist is the live deploy target, where worktrees go, npm ci per worktree, never git clean -x/-X), the /setup probe that verifies the subfolder-ignore premise and deletion propagation, and the info/exclude recipe. Use before creating files at a repo or worktree root, creating or removing a worktree, writing anything near the Steam scripts dir, or touching deploy paths.
---

# Steam sync layout

## The layout
The Steam client syncs a per-server **scripts dir** — on Flatpak Steam it lives under
`~/.var/app/com.valvesoftware.Steam/.config/Screeps/scripts/<server-dir>/` (e.g.
`127_0_0_1___21025/`; the exact path is in CLAUDE.md Project specifics):
```text
<scripts dir>/
├── default/          ← branch "default"   (main.js, empty)
├── cells-dist/       ← branch "cells-dist" — the LIVE deploy target (../cells-dist from the repo)
└── Screeps-Cells/    ← branch "Screeps-Cells" — AND this git repo's root
    ├── main.js       (empty; untracked — .gitignore has *.js)
    ├── src/ test/ scripts/ dist/ node_modules/ .worktrees/ .claude/ …
```
- **Each depth-1 folder is a branch.** All branches sync, not just the active one.
- **Sync is two-way:** local edits upload while the client runs; server/API changes download; if
  the client was closed, it prompts on conflict.
- `.js` files become **text modules**, `.wasm` binary modules.
- The server fills a missing `main` with `''`, and the client writes it back — which is why an
  empty `Screeps-Cells/main.js` exists.
- **Subfolders are reportedly ignored** (community wiki, undated). This is the safety premise for
  `src/`, `dist/`, `node_modules/`, `.git/`, `.worktrees/` and `.claude/` living inside a branch
  folder — and it is **unverified until `/setup` probe P2** records it in Project specifics.

## Rules
1. **Never create `*.js` directly at a repo or worktree root.** It would become a module in the
   `Screeps-Cells` branch. Tooling is `.mjs` under `scripts/`, tests and configs are `.ts`/`.json`.
   The `protect-sensitive-files` hook blocks any `*.js` directly in a git toplevel. The studio
   ships no `.js` file anywhere.
2. **Never put credentials in the repo** — they could be uploaded as well as committed. SS3 config
   lives at `$SCREEPS_CONFIG` or `~/.config/screeps/config.yaml` (see `deployment`).
3. **`../cells-dist` is the live branch.** Only `/deploy` (human) writes it, via the wrapper or
   `npm run deploy:local`. No build emits into it, no agent copies into it (`cp|mv|rsync|ln` into
   it or the scripts dir are blocked by the guard hook), and nothing writes a sibling branch folder.
4. **Worktrees:** `.worktrees/<slug>` once P2 is verified (Claude Code's own `.claude/worktrees/` is
   inside the branch folder too and is excluded the same way). Until then, the setup worktree goes
   to `${XDG_DATA_HOME:-$HOME/.local/share}/screeps-bot-studio/worktrees/<repo>-setup`, which is
   guaranteed outside Steam sync, and `/features` refuses to run.
5. **Each worktree:** `npm ci` first (otherwise resolution walks up into the main checkout's
   `node_modules`), builds only its own `dist/`, **never deploys** (`/deploy` refuses when
   `git rev-parse --git-dir` ≠ `--git-common-dir`).
6. **Never `git clean -x` / `-X`** in the main checkout — it deletes ignored nested worktrees,
   `node_modules`, and the ignored `main.js` the client expects. Denied in settings and blocked by
   the guard hook.
7. **Stale modules:** `tsc` never deletes from `outDir`, so `build` cleans `dist/` first; the API
   upload is replace-all; `sync-dist` deletes depth-1 `*.js` not in `dist/`.

## Excludes that must reach every worktree
`git worktree add` checks out the last **committed** tree, so an uncommitted `.gitignore` entry
doesn't protect a new worktree. Put the ephemeral paths in the shared `info/exclude` (idempotent):
```sh
EXCL="$(git rev-parse --git-common-dir)/info/exclude"
for p in .worktrees/ .claude/worktrees/ screeps-artifacts/ .vitest/ .claude/settings.local.json; do
  grep -qxF "$p" "$EXCL" 2>/dev/null || printf '%s\n' "$p" >> "$EXCL"
done
```
`/setup`, `/features` preflight and the README install step all run this.

## Probe P2 — the subfolder premise and deletion propagation (`/setup`)
Runs after setup commit C5 (so the wrapper exists in the setup worktree), with the Steam client
running and credentials configured. Read-only on the server side.
1. **Subfolder premise.** In the **main checkout**, create
   `.worktrees/probe/zz_probe.js` containing `module.exports = {};` (inert if it ever uploaded).
   Wait for the client to sync — there's no documented interval, so give it a generous margin and
   confirm the client is running and connected. Then, from the setup worktree:
   ```sh
   node scripts/screeps.mjs code-get --branch Screeps-Cells
   ```
   Parse the module list: **`zz_probe` must be absent**. Present ⇒ the premise is false — stop;
   worktrees and `dist/` must not live inside the branch folder, and the human decides the fix.
   Remove `.worktrees/probe/` afterwards (prompted).
2. **Deletion propagation (needs a human ⏸; skipped if `Screeps-Cells` is the active branch,
   because a module change there resets the live code).** The *human* creates a root
   `zz_probe_root.js` (`module.exports = {};`) — agents can't, the hook blocks root `*.js` — waits
   for sync, confirms via `code-get` that `zz_probe_root` appeared, deletes the file, waits, and
   runs `code-get` again. Gone ⇒ deletions propagate; still there ⇒ they don't (and the stray
   module must be removed by an API upload or in the client).
3. Record both results in Project specifics: `Steam subfolder premise: verified <date, method>`
   (or `refuted`), `deletion propagation: <observed>`.
Repeat P2 after a Steam client update if anything about sync looks different.

## Sibling skills
`deployment` (how code legitimately reaches `cells-dist`), `typescript-toolchain` (tool scoping
inside `.worktrees/`), `private-server-testing` (scratch branches are server-side, never folders
you write).
