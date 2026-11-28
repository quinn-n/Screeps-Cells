---
name: stacked-prs
description: How this studio splits a large bot feature into a stack of small PRs instead of one big one. Covers the slicing rules the implementation-planner follows for its PR slices section (path-disjoint, dependency-ordered, green alone, no half-changed Memory shape), the size threshold and exclusions, building the stack from the approved tree by path, gating every lower tip with nice -n 10 npm run check (with npm ci on tips below the lockfile slice), the bottom-up gh pr create chain and stack-map bodies, the User Test Plan on the top PR, the restack after a squash merge, and use-time detection of gh stack, Graphite and git-spice. Use when planning PR slices, opening PRs in /feature, /features or /setup, or restacking after a bottom PR merged.
---

# Stacked PRs

A big feature reviewed as one PR gets a worse review. Google's small-CL guide says "100 lines is
usually a reasonable size for a CL, and 1000 lines is usually too large". SmartBear reports that
reviews of 200–400 lines find most defects (SmartBear/Cisco 2006, vendor-reported). So a feature
over the threshold ships as a **stack**: an ordered chain of small PRs, each based on the one below
it, reviewable alone, and safe to merge in order.

Stacking happens **when possible, never by force**. A small feature, or one that won't split
cleanly, ships as one PR. Used by: `implementation-planner` (the slices), `/feature` (final-plan ⏸
and its optional PR step), `/features` (per-feature PRs), `/setup` (the optional setup PR).

## 1. The planner proposes slices
The plan ends with a `### PR slices` section. Each slice lists a number, a one-line purpose (e.g.
"Memory schema v2 + migration"), its tasks (T-ids), and the exact paths it changes. If the
feature shouldn't stack, the section is the single line `Single PR — <reason>` ("small", "one
tightly-coupled change", "no slice is safe alone"). The human approves the slicing at the
final-plan ⏸ gate, alongside the batches.

Slice rules:
- **Path-disjoint.** Each file's whole change lives in exactly one slice, because slices are
  committed by path. Two slices needing one file merge. A **rename or deletion** lists both old and
  new path in the same slice — and remember a module rename changes the require graph and the
  deploy (flat module names are keys).
- **Shared touch-points go in the highest slice that touches them:** `src/main.ts` (loop wiring)
  and the Memory augmentation `src/types.d.ts`; likewise `test/setup/*`, `biome.json`,
  `tsconfig*.json`, `vitest.config.ts`, `scripts/screeps.mjs` when a feature must change them.
- **Ordered by dependency.** Slice k depends only on slices below it. Typical order:
  1. types/Memory augmentation + migration + pure logic, with their unit tests;
  2. engine integration (prototype extension or wrappers), with tests;
  3. `main.ts` wiring + smoke cases (+ sim scenarios, + `test/server/*.json` assertions, if any);
  4. docs.
- **Green and safe alone.** Every slice tip passes `npm run check` and leaves the bot working on a
  server:
  - no import of a module that doesn't exist yet (typecheck and the smoke harness catch it);
  - no half-exposed surface: a lower slice may add logic **nobody calls yet**, but must not change
    the **Memory shape** that the top slice then changes again, change the `loop` export, or rename
    a `global.*` console helper. Memory is shared across branches — a half-migrated shape is a live
    hazard, not just a review smell.
  A slice that can't stand alone merges with its neighbour.
- **Dependencies travel together.** `package.json` and `package-lock.json` change in the **same**
  slice — the lowest that needs the dependency. Same for `test/sim/package.json` and its lockfile.
- **Review slices are not execution batches.** Batches group file-disjoint tasks for concurrency;
  slices group reviewable units for merging.

## 2. Decide at PR time
**Pin the start sha first.** Run `git merge-base <base-branch> HEAD` and record the printed sha as
a literal `<start-sha>` (shell variables don't persist between Bash calls). Use it — never the live
base ref — for measuring and rebuilding; if the base advances mid-run, a ref-based diff or reset
would silently count or revert the base's new commits.

Measure the finished diff, staging everything so new files count, then unstage:
```bash
git add -A
git diff --cached --numstat <start-sha> -- . \
  ':(exclude)package-lock.json' ':(exclude)test/sim/package-lock.json' \
  ':(exclude).github/workflows/actions.lock' ':(exclude)**/__snapshots__/**' \
  ':(exclude)test/fixtures/**'
git reset --quiet
```
`git reset` with no commit unstages and leaves the working tree untouched. Sum added + deleted.

**Stack only if** the total is over the **stacked-PR threshold** in Project specifics (default
400; `never` turns stacking off) **and** the approved plan has ≥ 2 slices. Otherwise open one PR.

## 3. Build the stack from the approved tree
The `simulation-tester` and the review board approved one finished tree; the stack is that tree cut
into commits — nothing is re-implemented. Work in the feature's worktree on `feature/<slug>`, with
the work uncommitted. (`git add`/`git commit`/`git switch` prompt unless the
`settings.local.json.example` entries were copied.)

1. **Commit slice by slice, by path.** For k = 1 … n:
   ```bash
   git add -A -- <slice k paths>
   git commit -m "<feature> (k/n): <purpose>"
   ```
   After each lower slice (k < n): `git branch feature/<slug>-pt<k>-<slice-slug>`. The top slice
   stays on `feature/<slug>`.
2. **Prove nothing was left behind.** `git status --porcelain` must print nothing (ignored paths —
   `dist/`, `.vitest/`, `screeps-artifacts/` — don't appear). Anything printed is a path missing
   from the slices: add it to the right slice and rebuild from step 5.
3. **Gate every lower tip** in the feature's worktree:
   ```bash
   git switch --detach feature/<slug>-pt<k>-<slice-slug>
   npm ci                      # only if this tip is BELOW the slice that changes package-lock.json
   nice -n 10 npm run check
   git switch feature/<slug>
   npm ci                      # again, if you ran it above — restore the top's node_modules
   ```
   npm does **not** re-sync `node_modules` to the checked-out lockfile by itself, so a tip below the
   lockfile slice would otherwise be gated against the top's dependencies. Run the final
   `git switch feature/<slug>` **whether or not the gate passed**. Use the full `npm run check`,
   never a subset: its typecheck and smoke steps catch a lower slice importing a module that only
   exists higher up. Never lower priority in CI (`low-priority-execution`). The top tip is the tree
   the pipeline already gated.
4. **A failing tip folds upward.** Merge that slice into the one above, then rebuild.
5. **Rebuild** with `git reset --mixed <start-sha>` (uncommits everything, keeps the working tree),
   then delete the lower branches with `git branch -D feature/<slug>-pt<k>-<slice-slug>`, naming
   each `-pt<k>-` branch **this run created**, one by one. Never delete any other branch.
   Creating slice branches (`git branch <name>`) and deleting them (`git branch -D`) prompt for
   permission; confirm them (or use `git switch -c`/`git checkout -b`, which also prompt). Redo
   step 1; if one slice remains, open one PR.
6. **Evidence is per tip.** Lower tips carry **gate evidence only**: `npm run check` (lint,
   typecheck, build, unit + smoke tests, cycle canary). The `simulation-tester`, the review board
   (`quality-reviewer`, `security-reviewer`, `cpu-performance-reviewer`,
   `game-mechanics-reviewer`) and any private-server pass ran on the **top** tip. Never claim more
   for a lower PR.

### `/setup`'s optional PR
`/setup` offers its commits C1…C8 as slices under these same rules. Expect folding: the gate's
scripts arrive in C2 and its harness and canary in C4, and `biome ci` enforces formatting, so any
tip before the C7 `npm run fmt` commit fails `lint`. C7 is **required, not droppable**. It may be
folded into an earlier commit, and it is reviewed as a pure-format diff. Earlier tips that can't
pass `npm run check` on their own fold upward. That's the rule working, not a failure; report the
resulting slice count honestly.

## 4. Open the stack
- **Push every branch first** (`gh pr create` won't push non-interactively; pushes prompt):
  ```bash
  git push -u origin feature/<slug>-pt1-<slice-slug> … feature/<slug>
  ```
- **Open the PRs bottom-up.** PR 1 targets the base branch (`<base-branch>` from Project specifics, `master` by default); PR k targets slice k−1's
  branch:
  ```bash
  gh pr create --base <parent-branch> --head <slice-branch> --title "<feature> (k/n): <purpose>" --body-file <file>
  ```
- **Each body opens with a stack map** listing all n slices by **branch name**, this one marked,
  plus "Merge bottom-up; review only this PR's diff." Then: what this slice does, any npm
  dependencies it adds, any Memory-shape change (with its migration), and its tip's gate result.
- **The `## User Test Plan` lives on the top PR** — the only tip where the whole feature runs. It's
  self-contained (its **Get it running** starts `git fetch origin && git switch feature/<slug>` →
  `npm ci` → …) and names the private-server tier that licensed each subtraction. Each lower PR
  ends with the explicit empty case: "Nothing required for this slice alone — `npm run check`
  green at its tip; the feature's hands-on checks are on `<feature> (n/n)`."
- **No credentials, tokens, server endpoints, user names, or `screeps-artifacts/` content in any
  body.**
- **Without `gh`,** print one compare URL per slice:
  ```text
  https://github.com/<owner>/<repo>/compare/<parent-branch>...<slice-branch>?expand=1
  ```
- **Stacks never cross features.** Each feature in a `/features` run gets its own stack.

## 5. Stack tooling: detect it, never install it
Probe at preflight and report at the ⏸ gate:
- **GitHub native stacks:** `gh stack --help` succeeds when the extension is installed. Public
  preview since 2026-07-30 (may change), needs `gh` ≥ 2.90; merges are stack-aware (the next PR
  retargets and rebases). If present, offer it as the recommended option; read `gh stack --help` at
  use-time and hardcode nothing beyond `init`, `add`, `push`, `submit`, `view`, `rebase`.
- **Graphite:** set up when `test -e "$(git rev-parse --git-path .graphite_repo_config)"`
  succeeds. If used, never run plain `git rebase` or `git branch -d` on its branches.
- **git-spice:** set up when `git show-ref --verify --quiet refs/spice/data` succeeds (a missing ref
  doesn't prove it's unused).
- **None found:** plain git + `gh` as above. Never install a stack tool.

## 6. Merging and restacking (yours, with help on request)
The studio **never merges**. Merge bottom-up. With native `gh stack`, its merge handles the rest.
With plain git, after the bottom PR merges:
- **Merge commit:** `gh pr edit <next-pr> --base <base-branch>`. Don't rely on GitHub's auto-retarget.
- **Squash or rebase merge:** note the old bottom tip's sha **before** merging, then:
  ```bash
  git fetch origin
  git rebase --onto origin/<base-branch> <old-bottom-tip-sha> <next-branch>
  git push --force-with-lease origin <next-branch>
  gh pr edit <next-pr> --base <base-branch>
  ```
  Repeat up the stack with each just-rebased branch's old tip. With git ≥ 2.38,
  `git rebase --update-refs` moves intermediate branches in one pass. **Restack from inside the
  feature's worktree, or after it's removed** — git won't rebase a branch checked out in another
  worktree, and `--update-refs` skips such branches. Run `npm ci` after a restack if the lockfile
  moved.

A restack force-pushes your branches and retargets your PRs; the studio does it only after you
confirm each push.
