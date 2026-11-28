#!/usr/bin/env bash
# SubagentStop and Stop hook.
# Scans the checkout the session is working in (git toplevel of the payload's cwd) for
# likely credentials before anything gets committed:
#   - lines added in `git diff HEAD` (staged + unstaged), and
#   - every line of untracked, non-ignored files (git ls-files --others --exclude-standard),
# accumulating findings across ALL files. Patterns: generic api_key/secret/password/token/
# bearer assignments (16+ chars), PEM private-key headers, YAML token:/password: values,
# X-Token / X-Server-Password header values, Steam Web API keys (32 hex), and any added or
# untracked Screeps credential file (.screeps.y*ml, .screeps.json, screeps.json, .screepsrc)
# or screeps-artifacts/ path.
# Findings print as file:line plus the kind; the matched value is never echoed. Exit 2 makes
# Claude look at them. On Stop, exits 0 when stop_hook_active is true (no re-block loop).
# A deliberate fake credential in a test fixture can carry the marker `diff-leak-scan: allow`
# on the same line; prefer building fakes at runtime (e.g. "x".repeat(36)) instead.
set -uo pipefail

input=$(cat 2>/dev/null) || input=""

if command -v jq >/dev/null 2>&1 && active=$(printf '%s' "$input" | jq -r '.stop_hook_active // false' 2>/dev/null); then
  :
else
  active=$(printf '%s' "$input" | grep -oE '"stop_hook_active"[[:space:]]*:[[:space:]]*true' | head -n 1)
fi
case "$active" in *true*) exit 0 ;; esac

command -v git >/dev/null 2>&1 || exit 0

cwd=""
if command -v jq >/dev/null 2>&1; then
  cwd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null) || cwd=""
fi
if [ -z "$cwd" ]; then
  cwd=$(printf '%s' "$input" | grep -oE '"cwd"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 | sed -E 's/^"cwd"[[:space:]]*:[[:space:]]*"(.*)"$/\1/')
fi
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD
top=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) || exit 0

if git -C "$top" rev-parse --verify -q HEAD >/dev/null 2>&1; then
  base=HEAD
else
  base=4b825dc642cb6eb9a060e54bf8d69288fbee4904 # the empty tree: no commits yet
fi

tmp=$(mktemp "${TMPDIR:-/tmp}/diff-leak-scan.XXXXXX") || exit 0
trap 'rm -f "$tmp" "$tmp.f"' EXIT
TAB=$(printf '\t')

# 1. Added lines from the diff, as "path<TAB>line<TAB>text".
git -C "$top" -c core.quotePath=false diff --no-color --no-ext-diff --unified=0 "$base" -- 2>/dev/null |
  awk -v T="$TAB" '
    /^\+\+\+ / { f = substr($0, 5); sub(/^b\//, "", f); next }
    /^@@ / { if (match($0, /\+[0-9]+/)) n = substr($0, RSTART + 1, RLENGTH - 1) + 0; next }
    /^\+/ { if (f != "/dev/null") print f T n T substr($0, 2); n++; next }
  ' >>"$tmp"

# 2. Every line of untracked, non-ignored text files (≤ 1 MiB, at most 2000 files).
count=0
while IFS= read -r -d '' f; do
  case "$f" in */node_modules/* | node_modules/*) continue ;; esac
  p="$top/$f"
  [ -f "$p" ] || continue
  count=$((count + 1))
  [ "$count" -le 2000 ] || break
  size=$(wc -c <"$p" 2>/dev/null | tr -d ' ') || continue
  [ "${size:-0}" -le 1048576 ] || continue
  grep -Iq . "$p" 2>/dev/null || continue # binary or empty
  awk -v T="$TAB" -v f="$f" '{ print f T NR T $0 }' "$p" >>"$tmp"
done < <(git -C "$top" ls-files --others --exclude-standard -z 2>/dev/null)

# Lines carrying the explicit allow marker are not findings.
grep -v 'diff-leak-scan: allow' "$tmp" >"$tmp.f" 2>/dev/null || :

findings=""
add() { # add <kind> <ERE applied to the text field> [grep flags]
  local kind=$1 re=$2 flags=${3:-}
  local hits
  hits=$(grep -E $flags -- "^[^$TAB]*$TAB[0-9]+$TAB.*($re)" "$tmp.f" 2>/dev/null | cut -f1,2 | tr "$TAB" ':') || hits=""
  [ -n "$hits" ] || return 0
  findings="$findings$(printf '%s\n' "$hits" | sed "s/\$/: $kind/")
"
}

add "secret-like assignment" '(api[_-]?key|secret|passw(or)?d|token|bearer)["'"'"' ]*[:=]["'"'"' ]*[A-Za-z0-9_-]{16,}' -i
add "bearer token" 'bearer[[:space:]]+[A-Za-z0-9._~+/-]{16,}' -i
add "private key block" '-----BEGIN [A-Z ]*PRIVATE KEY'
add "Screeps auth header value" 'X-(Token|Server-Password)["'"'"']?[[:space:]]*[:=,][[:space:]]*["'"'"']?[A-Za-z0-9_-]{16,}' -i
add "Steam Web API key" 'steam[_-]?key["'"'"' ]*[:=]["'"'"' ]*[A-Fa-f0-9]{32}' -i
# YAML credentials only in YAML files (TypeScript `token: string` is not a finding).
hits=$(grep -Ei -- "^[^$TAB]*\.ya?ml$TAB[0-9]+$TAB[[:space:]]*(token|password|steamKey)[[:space:]]*:[[:space:]]*[\"']?[A-Za-z0-9_./+=-]{6,}" "$tmp.f" 2>/dev/null | cut -f1,2 | tr "$TAB" ':') || hits=""
[ -n "$hits" ] && findings="$findings$(printf '%s\n' "$hits" | sed 's/$/: YAML credential value/')
"

# 3. Credential files and artifacts that would be committed.
paths=$( {
  git -C "$top" -c core.quotePath=false diff --name-only --diff-filter=d "$base" -- 2>/dev/null
  git -C "$top" -c core.quotePath=false ls-files --others --exclude-standard 2>/dev/null
} | sort -u)
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "${f##*/}" in
    .screeps.yaml | .screeps.yml | .screeps.json | screeps.json | .screepsrc)
      findings="$findings$f: Screeps credential file would be committed (keep it at ~/.config/screeps/config.yaml)
" ;;
  esac
  case "$f" in
    screeps-artifacts/* | */screeps-artifacts/*)
      findings="$findings$f: screeps-artifacts/ file would be committed (artifacts can hold Memory contents)
" ;;
  esac
done <<<"$paths"

[ -n "$findings" ] || exit 0

findings=$(printf '%s' "$findings" | sed '/^$/d' | sort -u)
total=$(printf '%s\n' "$findings" | wc -l | tr -d ' ')
{
  printf 'diff-leak-scan: %s possible secret(s) in %s (values redacted). Review before committing:\n' "$total" "$top"
  printf '%s\n' "$findings" | head -n 50 | sed 's/^/  /'
  [ "$total" -gt 50 ] && printf '  ... and %s more\n' "$((total - 50))"
  printf 'Remove real credentials (they belong in ~/.config/screeps/config.yaml or $SCREEPS_CONFIG, never the repo).\n'
  printf 'A deliberate fake in a test fixture: build it at runtime, or mark that line with "diff-leak-scan: allow".\n'
} >&2
exit 2
