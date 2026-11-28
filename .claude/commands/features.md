---
description: From a Markdown file listing several bot features, build each one in parallel in its own .worktrees/<slug> git worktree via the full /feature pipeline, then open a PR (or a stack of small PRs) per feature. Forwards every pipeline's gates and subagent questions to you, labeled by feature; serializes the private-server pass through the server lease.
argument-hint: <path/to/features.md>
---

Build **every feature listed in the Markdown file at `$ARGUMENTS`**, each isolated in its **own git worktree**, running the same pipeline `/feature` runs: design → plan → fact-check → parallel implement↔review loops → simplify → simulation test → review board (quality, security, CPU, game mechanics) → fix → conditional private-server pass. Run them **concurrently across features**, then open **one pull request, or one stack of small PRs when a big feature splits cleanly, per feature**.

The worktrees give true isolation: parallel features can't collide on files, `src/main.ts`, the Memory augmentation, `package.json`/`package-lock.json`, or `dist/`. That's stronger than in-tree `Owns` sets. Correctness still beats concurrency: create worktrees serially, and never mutate the base checkout mid-run. The sole exception is checking completed features off in the features file itself (step 4), a doc-only edit that touches nothing a worktree builds from. **Never `/deploy` from a worktree**; deploying stays mine, from the main checkout.

## 0. Preflight (once, before any worktree)
- If `$ARGUMENTS` is empty or not a readable `.md` file, ask me for the path. Read the file.
- **Setup must be merged into the base.** Pick the base (default: the current branch, `git rev-parse --abbrev-ref HEAD`; not detached HEAD) and confirm `.npmrc`, `biome.json` and `vitest.config.ts` exist **at that commit** (`git show <base>:biome.json`, and likewise for the others). If not, stop: run `/setup` and merge `studio/setup` first.
- **The Steam subfolder premise must be verified.** CLAUDE.md → *Project specifics* must record `Steam subfolder premise: verified …` (setup probe P2). Worktrees live at `.worktrees/<slug>`, inside the synced branch folder, and are only safe if the Steam client ignores subfolders. If it's unverified, stop and offer to run the P2 probe (`steam-sync-layout` skill).
- **A dirty main checkout is reported, not fatal.** Worktrees are created from the committed base, so uncommitted work there is neither included nor touched. Say so, and ⏸ let me confirm or pick another base. Stop and ask if there are multiple remotes.
- Append each of `.worktrees/`, `.claude/worktrees/`, `screeps-artifacts/`, `.vitest/` and `.claude/settings.local.json` to `"$(git rev-parse --git-common-dir)/info/exclude"` if missing. `git worktree add` checks out the committed tree, so an uncommitted `.gitignore` line would never reach a worktree.
- **Verify PR tooling at use-time; don't assume it's present:**
  - `gh --version` and `gh auth status` (GitHub CLI installed and authenticated?);
  - `git remote get-url origin`, and confirm it points at `github.com` (or the host `gh` is configured for).
  - If `gh` is missing or unauthenticated, or there's no GitHub remote, we still do all the work but **fall back** to pushing each branch and printing its compare URL. Tell me up front which path we're on.
- **Probe stack tooling once** (`stacked-prs` skill, section 5): `gh stack --help` (GitHub native stacks), `test -e "$(git rev-parse --git-path .graphite_repo_config)"` (Graphite), `git show-ref --verify --quiet refs/spice/data` (git-spice). Never install one. Tell me which stacking path is in use, and the **stacked-PR threshold** from Project specifics (default 400 changed lines; `never` turns stacking off).
- Read the **Server-test targets** and default N from Project specifics, so each feature's private-server step knows its target.
- (Optional) Claude Code also has a native worktree surface (`claude --worktree`, the `isolation: worktree` subagent field, `.worktreeinclude`). It auto-names branches and lands in `.claude/worktrees/`, so we hand-roll `git worktree` below for deterministic names. Re-check the docs at use-time if you want it.

## 1. Parse the features file
- **One feature per top-level item; auto-detect the file's structure.** If it's organized by **`##` headings**, each heading is a feature (heading text = *name*; the prose beneath it until the next `##` = *description*). If it's a **top-level list** (numbered, bulleted, or a `- [ ]` checklist), each top-level item is a feature (item text = *name*; indented lines beneath = *description*). A leading `#` title, an intro paragraph, and grouping headers are context, not features; `---`-separated blocks also work. **State how you parsed the file** at the ⏸ gate below.
- **Decide how you'll mark each item done**, from that same structure: a checklist item → `- [x]`; a numbered/bulleted item, a `##` heading or a `---` block title → append ` — ✅ DONE`. Items **already** marked done (`- [x]`, or a trailing `DONE`/`COMPLETE`/`✅`) are **skipped** unless I ask.
- For each feature, derive a **slug** (lowercase kebab-case, punctuation stripped, ≤ ~40 chars). Branch = `feature/<slug>`, worktree = `.worktrees/<slug>`. De-duplicate collisions (`-2`, `-3`).
- ⏸ **Present the parsed list** (name, one-line description, branch, worktree path, how it will be marked done, and which items are skipped) and wait for my approval.

## 2. Create one worktree per feature (serial)
Create the worktrees **one at a time** (git multi-worktree operations aren't guaranteed concurrency-safe), even though the pipelines afterward run in parallel:
- Check for collisions first (`git show-ref --verify --quiet refs/heads/<branch>`; the path exists?) and pick a suffixed name if needed. Then: `git worktree add -b feature/<slug> .worktrees/<slug> <base>`.
- In each worktree run **`npm ci`** before anything else, so its tools and its `npm run check` use that worktree's own `node_modules` (module resolution would otherwise walk up to the main checkout's, hiding dependency changes). Each worktree builds into its own `dist/`.
- Don't run repo-wide git operations (`git gc`, `git fetch --all`) from more than one worktree at once, and never `git clean -x`/`-X` (the guard blocks it; it would delete the worktrees).
- Show me the final (feature → branch → worktree path) mapping.

## 3. Run the full `/feature` pipeline in each worktree, in parallel
For each feature, run the **complete `/feature` pipeline scoped to its worktree**. Every subagent (`bot-designer`, `implementation-planner`, `fact-checker`, `implementer`(s), `code-refactorer` for the simplify pass, `simulation-tester`, `quality-reviewer`, `security-reviewer`, `cpu-performance-reviewer`, `game-mechanics-reviewer`, `bug-fixer`, and `private-server-tester` for the conditional step) works against **that worktree's absolute path**, and `nice -n 10 npm run check` must go green **there**. Inside each feature, honor the studio's own rules: parallel file-disjoint implementer batches, the implement↔review loop to **APPROVED**, the step 4b simplify pass, the feature-level review board, capped rounds. Launch the current phase for all unblocked features in the same turn so they progress concurrently.

**The private-server pass is serialized by the lease.** There's one shared server (and one colony), so `scripts/screeps.mjs session` takes an exclusive lease keyed on host, port and user, outside every worktree (`private-server-testing` skill). Each feature still gets its **own** ⏸ (target, isolation, tier cap, scratch branch, N, active branch to restore), its own fresh `SERVER-TEST: SAFE` certification, and its own `private-server-tester` run. Run them one after another. A lease timeout (exit 75) degrades that feature's pass with a **retryable** reason; it never stalls the others.

**Forward gates and questions to me, labeled by feature.** Every pipeline has ⏸ gates (design approval, final-plan approval, the private-server confirmation), and any subagent may hit a real question or blocker. **Collect these across all running features and surface them together**, each tagged with **feature name + worktree + phase + the exact question + the context I need** (the relevant spec/plan excerpt, the options, and the agent's recommendation). Never silently decide a genuine choice for me. Don't let one feature's pending gate stall the others; keep unblocked features moving and batch the questions. Route my answers back to the right feature's pipeline.

Give a **one-paragraph status per round** covering every feature: phase, current verdicts, round counts, the private-server queue, and what's blocked on me.

## 4. Open a PR, or a stack, per feature
When a feature is fully green in its worktree (`npm run check` passes, the simulation-tester's criteria pass, the review board APPROVED, and its private-server pass ran or recorded why not):
- **Decide: one PR or a stack.** First pin the start sha: record `git merge-base <base> HEAD` as a literal sha, and use it (never the live base ref) for the measurement and any rebuild reset. Measure the finished diff against that sha, excluding `package-lock.json`, `test/sim/package-lock.json`, `.github/workflows/actions.lock`, `**/__snapshots__/**` and `test/fixtures/**` (the exact command is in the `stacked-prs` skill, section 2). **Stack only if** the total is over the threshold **and** the feature's approved plan has ≥ 2 PR slices. Otherwise follow the single-PR steps below.
- **If stacking**, follow the `stacked-prs` skill, sections 3–4, in this worktree:
  - Commit slice by slice by path; lower slices get branches `feature/<slug>-pt<k>-<slice-slug>` and the top stays on `feature/<slug>`. `git status --porcelain` must be empty afterwards.
  - Gate every lower tip with the full `nice -n 10 npm run check`: `git switch --detach <tip>`, then `npm ci` if that tip is below the slice that changed the lockfile, then the gate, then `git switch feature/<slug>` and `npm ci` again. Switch back **even when the gate fails**. A failing tip folds into the slice above it: rebuild with `git reset --mixed <start-sha>` and delete only the `-pt<k>-` branches this run created. If everything collapses to one slice, open one PR.
  - Push **all** the stack's branches, then open the PRs **bottom-up** (PR 1 on the base branch, PR k on slice k−1's branch), titled `<feature> (k/n): <purpose>`. Each body opens with a **stack map** (all n slices by branch name, this one marked, "merge bottom-up") and states that lower tips carry gate evidence only; the simulation-tester, the review board and the private-server pass ran on the top tip.
  - The full **`## User Test Plan`** below goes on the **top** PR. Each lower PR's section is the explicit empty case: "Nothing required for this slice alone — `npm run check` green at its tip; the feature's hands-on checks are on `<feature> (n/n)`."
  - With native `gh stack` (or a detected Graphite/git-spice setup I accepted), submit the same slices with it instead, reading its `--help` at use-time.
  - **The studio never merges.** Merging bottom-up and any restack (a force-push to my branches, `stacked-prs` section 6) are mine; restack only on my request and after I confirm each push.
- **Single PR** (a stack applies the same body rules to each of its PRs):
  - Commit its work on its branch with a clear message.
  - **Push first**, since `gh pr create` won't push in this non-interactive context: `git push -u origin feature/<slug>` (from inside that worktree).
  - Open the PR and capture the URL: `PR_URL=$(gh pr create --base <base> --head feature/<slug> --title "<feature name>" --body-file <summary-file>)`. Write a real body (what was built, new npm dependencies and scripts, the Memory migration and CPU budget, tests, review rounds, the sim tier and private-server tier, and the closing **User Test Plan** below), not `--fill`. Report `PR_URL`.
  - **Every PR body ends with a section headed exactly `## User Test Plan`; never omitted.** It has the same derivation, five-part shape and rules as `/feature` step 9. Derive it from:
    - acceptance criteria the `simulation-tester` didn't mark passing, and its "Could not verify from here" list;
    - the private-server tier per target, subtracting only what each tier licensed (named by target and tier). Outcome criteria on a `shared-colony` target stay (terminal for that target); an unrun pass leaves its items with a retryable/terminal reason;
    - ⏸ gate decisions and reviewer judgment calls.

    Testable-but-untested is a coverage gap to flag as a follow-up, not to hand to me. Two batch-mode differences from `/feature`:
    - **Write it self-contained.** The worktree is **deleted at step 5 cleanup**, but the PR outlives it, so **Get it running** starts from a fresh checkout, with names read from CLAUDE.md → *Project specifics* at use-time (`<fill in: …>` for any placeholder):
      ```
      git fetch origin && git switch feature/<slug>
      npm ci
      nice -n 10 npm run check
      # then yourself: /server-test <target> (scratch branch)  or  /deploy (live branch)
      # watch the Steam client console for <N> ticks
      ```
      You may add one line noting the worktree at `.worktrees/<slug>` is already installed if it still exists; a shortcut, never the only route.
    - **Scope every item to this feature only.** Never mention a sibling feature, its branch or its worktree. Each PR is read on its own.
  - **No credentials, tokens, hosts, ports, usernames or real endpoints in the body**, and nothing from `screeps-artifacts/`. A PR body is public, and the `diff-leak-scan` hook scans the working tree, not the PR body. Name the server-test target only. If the repo has a PR template (`.github/pull_request_template.md` or `.github/PULL_REQUEST_TEMPLATE/`), fold the section into it.
- **Fallback** (no `gh`/remote): after `git push -u origin <branch>`, print the compare URL, `https://github.com/<owner>/<repo>/compare/<base>...<branch>?expand=1`. For a stack, push every slice branch and print **one compare URL per slice**, `compare/<parent-branch>...<slice-branch>?expand=1`, bottom-up (`?expand=1` is best-effort UX).
- **One PR or one stack per feature.** Never fold two features into one branch, PR or stack; stacks never cross features.
- **Then mark that feature done in the source file.** Once its PR is open (for a stack, once its top PR is open; in the fallback, once its branches are pushed and the compare URLs printed), edit `$ARGUMENTS` in place to mark **only that feature's item** using the convention chosen in step 1. **Re-read the file immediately before editing** so features finishing around the same time don't clobber each other's check-offs. If the file can't be written, report it and move on.

## 5. Summary & cleanup
- Report a table: feature → branch(es) → worktree → PR URL(s) (for a stack, every PR bottom-up as `k/n`; or compare URLs) → gate result → sim tier → private-server tier (or why not run) → review rounds → new npm deps/scripts → **User Test Plan (`N items` / `none needed`)** → outstanding Should-fix/Nit items → anything still waiting on me.
- **Then one consolidated cross-feature list of everything needing hands-on checking, grouped by feature**, so I can do a **single testing pass** (one Steam client session) instead of opening every PR. Lead with the live-server items (outcome criteria the shared-colony tier couldn't license, then long-horizon and visual checks), give each feature its own **Get it running** line, and name the features that need nothing explicitly. This digest doesn't replace the per-PR sections.
- The completed features are now **checked off in `$ARGUMENTS`**: an uncommitted change in the base checkout, separate from the feature branches; commit or revert it as you prefer.
- **Ask before removing worktrees.** On my OK: `git worktree remove .worktrees/<slug>` each (`-f` if dirty), then `git worktree prune`. Leave branches and PRs intact.

Stop and ask if a feature's preconditions fail, a pipeline loop won't converge, or a PR can't be created. Surface it; don't paper over it.

Run the heavy commands at low OS priority locally, e.g. `nice -n 10 npm run check`. Never in CI, never swallowing the exit code. See the `low-priority-execution` skill.
