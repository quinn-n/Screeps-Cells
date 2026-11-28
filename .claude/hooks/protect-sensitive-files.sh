#!/usr/bin/env bash
# PreToolUse hook (matcher: Write|Edit).
# Refuses writes that would leak credentials, hand-edit a lockfile, or put code into a
# folder the Steam client syncs to the game server:
#   - credential files: .env, .env.*, *.pem, *.key, *id_rsa*, */secrets/*,
#     .screeps.yaml/.yml/.json, screeps.json, .screepsrc, */.config/screeps/*
#   - package-lock.json (any depth) and .github/workflows/actions.lock
#   - any *.js directly in a git toplevel (the repo root, and every worktree root, is a
#     synced Screeps branch folder: a root *.js becomes a live module)
#   - any path under a Steam scripts dir (*/Screeps/scripts/*) that is outside both this
#     checkout and the main checkout, e.g. ../cells-dist (the live branch)
# Reads the hook payload (JSON) on stdin. Exit 2 + stderr blocks the call; exit 0 allows.
# Paths come from tool_input.file_path and cwd in the payload, never from
# $CLAUDE_PROJECT_DIR (which does not follow worktrees).
set -uo pipefail

input=$(cat 2>/dev/null) || input=""

# json_field <jq-path> <key>: read a string field with jq; fall back to the first
# "key": "value" occurrence when jq is missing or the payload doesn't parse.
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

block() {
  printf 'protect-sensitive-files: refusing to write %s\n  %s\n' "$file" "$1" >&2
  exit 2
}

# norm_path <abs-path>: lexical normalisation (drops ., //, resolves ..).
norm_path() {
  local IFS='/' seg out=""
  local -a parts=() stack=()
  read -r -a parts <<<"$1" || true
  for seg in ${parts[@]+"${parts[@]}"}; do
    case "$seg" in
      '' | .) ;;
      ..) if [ "${#stack[@]}" -gt 0 ]; then unset "stack[$((${#stack[@]} - 1))]"; fi ;;
      *) stack+=("$seg") ;;
    esac
  done
  for seg in ${stack[@]+"${stack[@]}"}; do out="$out/$seg"; done
  printf '%s' "${out:-/}"
}

# physical <abs-path>: resolve the longest existing prefix with pwd -P (symlinks), keep
# the not-yet-existing remainder as is. Comparable with git's toplevel output.
physical() {
  local d="$1" rest="" r
  while [ ! -d "$d" ]; do
    rest="/${d##*/}$rest"
    d=${d%/*}
    [ -n "$d" ] || d=/
  done
  r=$(cd "$d" 2>/dev/null && pwd -P) || r=$d
  printf '%s%s' "${r%/}" "$rest"
}

# inside <path> <dir>: true when path is dir or below it.
inside() {
  [ -n "$2" ] || return 1
  case "$1" in "$2" | "$2"/*) return 0 ;; esac
  return 1
}

git_top() { git -C "$1" rev-parse --show-toplevel 2>/dev/null; }

file=$(json_field '.tool_input.file_path' file_path)
[ -n "$file" ] || exit 0
cwd=$(json_field '.cwd' cwd)
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD

case "$file" in
  /*) ;;
  "~/"*) file="$HOME/${file#\~/}" ;;
  *) file="$cwd/$file" ;;
esac
file=$(norm_path "$file")
base=${file##*/}

# 1. Lockfiles: generated, never hand-edited.
case "$base" in
  package-lock.json)
    block "Don't hand-edit package-lock.json. Change dependencies with 'npm install -D <pkg>' / 'npm uninstall <pkg>'; repair a broken lock with 'npm install --package-lock-only'." ;;
esac
case "$file" in
  */.github/workflows/actions.lock)
    block "The workflow lockfile is generated. Regenerate it with the gh actions-lock extension (read its --help at use-time), never by hand." ;;
esac

# 2. Credential files. Screeps credentials live only at ~/.config/screeps/config.yaml or
#    $SCREEPS_CONFIG and are written by the human.
case "$base" in
  .env | .env.* | *.pem | *.key | *id_rsa* | .screeps.yaml | .screeps.yml | .screeps.json | screeps.json | .screepsrc)
    block "Credential/secret file. Edit it yourself outside Claude; Screeps credentials belong in ~/.config/screeps/config.yaml (or \$SCREEPS_CONFIG), never in the repo." ;;
esac
case "$file" in
  */secrets/* | */.config/screeps/*)
    block "Credential/secret location. Edit it yourself outside Claude." ;;
esac

# 3 and 4 need git to know where the checkout is.
command -v git >/dev/null 2>&1 || exit 0

pfile=$(physical "$file")
pdir=${pfile%/*}
[ -n "$pdir" ] || pdir=/

# 3. No *.js directly in a git toplevel: that folder is a synced Screeps branch.
case "$base" in
  *.js)
    probe=$pdir
    while [ ! -d "$probe" ]; do probe=${probe%/*}; [ -n "$probe" ] || probe=/; done
    ftop=$(git_top "$probe")
    if [ -n "$ftop" ]; then
      ftop=$(physical "$ftop")
      if [ "$pdir" = "$ftop" ]; then
        block "A *.js at a repo/worktree root is uploaded by the Steam client as a live module of that branch. Build output goes to dist/ (npm run build); tooling scripts are .mjs under scripts/."
      fi
    fi
    ;;
esac

# 4. Steam scripts folders outside this checkout (sibling branches such as ../cells-dist).
case "$pfile" in
  */[Ss]creeps/scripts/*)
    ctop=$(git_top "$cwd")
    [ -n "$ctop" ] && ctop=$(physical "$ctop")
    common=$(git -C "$cwd" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) ||
      common=$(git -C "$cwd" rev-parse --git-common-dir 2>/dev/null) || common=""
    main=""
    if [ -n "$common" ]; then
      case "$common" in /*) ;; *) common="$cwd/$common" ;; esac
      common=$(physical "$(norm_path "$common")")
      [ "${common##*/}" = ".git" ] && main=${common%/*}
    fi
    if ! inside "$pfile" "$ctop" && ! inside "$pfile" "$main"; then
      block "This is a Steam-synced Screeps branch folder outside this checkout (e.g. ../cells-dist, the live branch). Code reaches the server only via /deploy (npm run deploy:local or node scripts/screeps.mjs upload), run by the human."
    fi
    ;;
esac

exit 0
