---
description: Human-gated deploy of the clean dist/ build to the live private-server branch, via API upload or file-drop into ../cells-dist. For the official MMO it only prints the command for you to run yourself.
argument-hint: "[--api|--file] [--official]"
disable-model-invocation: true
---

Deploy the bot: **$ARGUMENTS**. Follow the `deployment` skill (credentials, wrapper subcommands, refusals) and `steam-sync-layout` (which folders are live). This is the only path by which code reaches the live branch, and it is never part of a pipeline.

1. **Refuse when this isn't the main checkout or CI.**
   - Compare `git rev-parse --path-format=absolute --git-dir` with `git rev-parse --path-format=absolute --git-common-dir`. If they differ, this is a worktree: refuse and tell me to deploy from the main checkout after merging.
   - Refuse if `CI` or `GITHUB_ACTIONS` is set.
   - Refuse if `scripts/screeps.mjs` or `scripts/sync-dist.mjs` doesn't exist (setup not merged).
2. **Clean build + gate.** `nice -n 10 npm run check` must be green. Its `build` step cleans and rebuilds `dist/`, so no stale module can ship.
3. **Show what would ship.**
   - List `dist/` (module names, count, total size vs the 5 MB limit). It must be flat, contain no `$`-prefixed names, and hold only `.js` modules.
   - Read the live branch name, the local SS3 server name and the deploy mode (O4) from CLAUDE.md → *Project specifics*; emit `<fill in: …>` and stop if any is still a placeholder.
   - If credentials exist (the probe says so: `node scripts/screeps.mjs probe --server <local SS3 name>`), show the diff vs live: `node scripts/screeps.mjs verify --server <local SS3 name> --branch <live branch>` (modules added, removed and changed).
4. ⏸ **Confirm with me**: the mode, the target branch (it's the **live** branch, so the server will global-reset onto this code), the module diff, and whether the live branch is currently active.
5. **Deploy** (each command is an ask prompt as well):
   - **`--api`** (the O4 default when credentials exist): `node scripts/screeps.mjs upload --server <local SS3 name> --branch <live branch> --allow-active`, then `node scripts/screeps.mjs verify --server <local SS3 name> --branch <live branch>`. The upload always passes an explicit `branch` and replaces the module set atomically, so stale modules disappear.
   - **`--file`** (no credentials needed; the Steam client must be running): `npm run deploy:local`, which builds and runs `node scripts/sync-dist.mjs ../cells-dist`. Then `verify` if credentials exist. If Project specifics record that deletions don't propagate, say that removed modules may linger on the server until an `--api` upload.
   - **`--official`: never executed by Claude.** Print in your reply (not through a Bash `echo`; the guard hook blocks that string in any command), for me to type in my own terminal:
     ```
     SCREEPS_ALLOW_OFFICIAL=1 node scripts/screeps.mjs upload --server <official SS3 name> --branch <non-active branch>
     ```
     Then add: the wrapper asks y/N on a TTY; upload to a **non-active** branch, and activating it is a separate manual step in the game UI; use a **limited** auth token (code POST plus branches/code GET) kept in `~/.config/screeps/config.yaml`; mind the per-token limit of 240 code uploads a day; never from CI.
6. **Report**: the mode, the modules shipped, the `verify` result (or that it couldn't run, and why), and what to watch: the Steam client console for the first ticks after the global reset. Wrapper exit `3` means a safety refusal: report it verbatim and never work around it.

Stop and ask on any blocker. Never deploy from a worktree, from CI, to a Steam folder other than the declared live one, or to the official server.

The gate runs at low OS priority locally (`nice -n 10 npm run check`); the upload and sync are not wrapped. See the `low-priority-execution` skill.
