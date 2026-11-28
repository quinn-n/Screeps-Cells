#!/usr/bin/env bash
# PostToolUse hook (matcher: Write|Edit).
# After an edit to a .ts/.mts/.cts/.mjs/.json/.jsonc file, run the repo's own Biome on that
# one file: safe fixes and formatting are applied in place, and remaining diagnostics are fed
# back to Claude (exit 2 + stderr) so they're fixed before review.
#   - The checkout is the git toplevel of the edited file (a worktree has its own), never
#     $CLAUDE_PROJECT_DIR.
#   - Skips .claude/*, files that no longer exist (Biome exits 1 on a missing path), and
#     checkouts without node_modules/.bin/biome (a fresh worktree before `npm ci`) or without
#     a biome.json (/setup not merged yet).
#   - --skip=project leaves cross-file analysis (noImportCycles) to `npm run lint` in the gate.
#   - Runs Biome through low_prio so it doesn't lag the machine; full speed in CI.
# Does not read tool_response (its field names aren't confirmed): only tool_input.file_path
# and cwd.
set -uo pipefail

# Run a compute-heavy command at low OS priority locally; full speed in CI.
low_prio() {
  if [ -n "${CI:-}${GITHUB_ACTIONS:-}${GITLAB_CI:-}" ]; then "$@"; return; fi
  if [ "$(uname -s)" = "Darwin" ] && command -v taskpolicy >/dev/null 2>&1; then taskpolicy -b "$@"; return; fi
  if command -v nice >/dev/null 2>&1; then
    if command -v ionice >/dev/null 2>&1; then ionice -c3 nice -n 10 "$@"; else nice -n 10 "$@"; fi; return
  fi
  "$@"
}

input=$(cat 2>/dev/null) || input=""

json_field() {
  local v=""
  if command -v jq >/dev/null 2>&1; then
    if v=$(printf '%s' "$input" | jq -r "$1 // empty" 2>/dev/null); then
      printf '%s' "$v"
      return 0
    fi
  fi
  printf '%s' "$input" |
    grep -oE "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" |
    head -n 1 |
    sed -E 's/^"[^"]*"[[:space:]]*:[[:space:]]*"(.*)"$/\1/'
}

file=$(json_field '.tool_input.file_path' file_path)
[ -n "$file" ] || exit 0
cwd=$(json_field '.cwd' cwd)
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD
case "$file" in
  /*) ;;
  *) file="$cwd/$file" ;;
esac

case "$file" in
  *.ts | *.mts | *.cts | *.mjs | *.json | *.jsonc) ;;
  *) exit 0 ;;
esac
[ -f "$file" ] || exit 0
command -v git >/dev/null 2>&1 || exit 0

dir=$(cd "${file%/*}" 2>/dev/null && pwd -P) || exit 0
file="$dir/${file##*/}"
root=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || exit 0
root=$(cd "$root" 2>/dev/null && pwd -P) || exit 0
case "$file" in
  "$root"/*) rel=${file#"$root"/} ;;
  *) exit 0 ;;
esac
case "$rel" in
  .claude/*) exit 0 ;;
esac

biome="$root/node_modules/.bin/biome"
[ -x "$biome" ] || exit 0
[ -f "$root/biome.json" ] || [ -f "$root/biome.jsonc" ] || exit 0

before=$(cksum <"$file" 2>/dev/null) || before=""
out=$(cd "$root" && low_prio "$biome" check --write --no-errors-on-unmatched --files-ignore-unknown=true --skip=project -- "$rel" 2>&1)
status=$?
after=$(cksum <"$file" 2>/dev/null) || after=""

note=""
if [ -n "$before" ] && [ "$before" != "$after" ]; then
  note="biome-check: $rel was reformatted by Biome; re-read it before editing it again."
fi

if [ "$status" -ne 0 ]; then
  {
    printf 'biome-check: Biome reported problems in %s (exit %s). First 40 lines:\n' "$rel" "$status"
    printf '%s\n' "$out" | head -n 40
    [ -n "$note" ] && printf '%s\n' "$note"
    printf 'Fix them before continuing (npm run fmt applies safe fixes; npm run lint is the gate step).\n'
  } >&2
  exit 2
fi

# Formatting-only change: informational only. Stderr from a hook that exits 0 goes to the
# debug log, not to Claude, so nothing relies on this note being seen.
[ -n "$note" ] && printf '%s\n' "$note" >&2
exit 0
