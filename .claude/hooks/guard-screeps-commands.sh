#!/usr/bin/env bash
# PreToolUse hook (matcher: Bash).
# Permission deny rules match literal command text only, so they miss `sh -c '...'`,
# absolute paths, variables and scripts; they are not a security boundary. This guard
# pairs every deny rule in settings.json and regex-matches the WHOLE command string
# (flag-position independent, nested `sh -c`/`bash -c` strings included). It blocks:
#   - the server CLI port (21026, plus any CLI port recorded in CLAUDE.md) and CLI tooling
#     (npx screeps, screeps-launcher, docker/podman + screeps, `screeps ... cli`, screeps-api)
#   - server CLI verbs (resetAllData, setTickDuration, createAuthToken, ...)
#   - destructive HTTP endpoints (respawn, console, memory-segment, place-spawn, ...)
#   - raw mutating curl/wget (POST/PUT/DELETE/PATCH or any data/form/upload flag)
#   - the official-server path (SCREEPS_ALLOW_OFFICIAL, screeps.mjs --server main|season|ptr|official)
#   - `git clean` with -x/-X (it would delete nested .worktrees/), npm publish
#   - tsc --outDir outside the repo; cp/mv/rsync/ln/rm/tee/redirects into cells-dist or a
#     Steam scripts folder outside this checkout
#   - host installs (npm -g, apt/apt-get/brew/dnf/yum/pacman/zypper, pip install, curl | sh)
#   - reading the Screeps credential files
#   - inline interpreters (node -e/-p, python -c, perl -e, ruby -e, deno eval) aimed at
#     cells-dist, the server API/CLI ports, the credential dir, or a --server target
#   - nc/ncat/netcat/socat/telnet with a computed port ($(...) / $((...)))
# This is a BEST-EFFORT guard, not a security boundary: a determined obfuscation (encoding,
# a script file) can get past any regex. The backstops are the permission prompts for every
# command settings.json doesn't allow, and scripts/screeps.mjs's own refusals (endpoint
# allow-list, official-server TTY check, CI check, active-branch check).
# The wrapper's mutating subcommands (upload/activate/session/clone), deploy:local and
# sync-dist are NOT blocked here: settings.json puts them behind an ask prompt.
# Exit 2 + stderr blocks the call; exit 0 allows.
set -uo pipefail

input=$(cat 2>/dev/null) || input=""

json_field() {
  local v=""
  if command -v jq >/dev/null 2>&1; then
    if v=$(printf '%s' "$input" | jq -r "$1 // empty" 2>/dev/null); then
      printf '%s' "$v"
      return 0
    fi
  fi
  return 1
}

# The command string. jq first; otherwise the first JSON-escaped "command" value, unescaped;
# if even that fails, scan the raw payload (stricter, never looser).
if ! cmd=$(json_field '.tool_input.command'); then
  cmd=$(printf '%s' "$input" |
    grep -oE '"command"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"' |
    head -n 1 |
    sed -E 's/^"command"[[:space:]]*:[[:space:]]*"//; s/"$//; s/\\"/"/g; s/\\\\/\\/g')
  [ -n "$cmd" ] || cmd=$input
fi
[ -n "$cmd" ] || exit 0
cwd=$(json_field '.cwd') || cwd=$(printf '%s' "$input" | grep -oE '"cwd"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 | sed -E 's/^"cwd"[[:space:]]*:[[:space:]]*"(.*)"$/\1/')
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD

block() {
  printf 'guard-screeps-commands: blocked: %s\n  %s\n' "$1" "$2" >&2
  exit 2
}

has() { printf '%s' "$cmd" | grep -Eq -- "$1"; }
hasi() { printf '%s' "$cmd" | grep -Eiq -- "$1"; }

WRAP="use node scripts/screeps.mjs (allow-listed endpoints, credentials from ~/.config/screeps/config.yaml, never printed)."

# --- Server CLI port and tooling ---------------------------------------------------
ports="21026"
if command -v git >/dev/null 2>&1; then
  top=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) || top=""
  common=$(git -C "$cwd" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || common=""
  for md in "${top:+$top/CLAUDE.md}" "${common:+${common%/.git}/CLAUDE.md}"; do
    [ -n "$md" ] && [ -f "$md" ] || continue
    # Project specifics record the CLI port(s) on a line naming "CLI port". Take every number
    # after that phrase (up to the next ';' or '|'), separated by spaces and/or commas. Drop
    # host:port pairs and dates first, then keep whole 4-5 digit numbers in 1024-65535 except
    # the game port 21025.
    extra=$(grep -i 'CLI port' "$md" 2>/dev/null |
      sed -E 's/.*[Cc][Ll][Ii] [Pp][Oo][Rr][Tt]//; s/[;|].*//; s/[0-9.]+:[0-9]+//g; s/[0-9]{4}-[0-9]{2}(-[0-9]{2})?//g' |
      grep -oE '[0-9]+' | grep -xE '[0-9]{4,5}' | awk '$1 >= 1024 && $1 <= 65535' | grep -vx '21025' | sort -u || true)
    [ -n "$extra" ] && ports="$ports $extra"
  done
fi
for p in $ports; do
  if has "(^|[^0-9])$p([^0-9]|$)"; then
    block "the Screeps server CLI port ($p)" "The server CLI has no authentication and evaluates arbitrary JS with full admin access. Never touch it; anything that needs it (createAuthToken, setPassword, tick rate) is a human step."
  fi
done
if hasi '(npx|npm[[:space:]]+(exec|x))[[:space:]]+([^;&|]*[[:space:]])?screeps(@[^[:space:]]*)?([[:space:];&|"'"'"')]|$)'; then
  block "npx screeps" "The studio never installs, initialises or starts a Screeps server. A disposable server is yours to run; the studio only probes it via node scripts/screeps.mjs probe."
fi
if hasi 'screeps-launcher'; then
  block "screeps-launcher" "The studio never installs, starts or resets a server; run disposable servers yourself and declare them as a Server-test target in CLAUDE.md."
fi
if hasi '(docker|podman)[^;&|]*screeps'; then
  block "docker/podman + screeps" "The studio never starts, execs into or resets a server container. Probe it with node scripts/screeps.mjs probe --server <target>."
fi
if hasi 'screeps[^;&|]*[[:space:]]cli([[:space:]"'"'"';&|)]|$)'; then
  block "a Screeps server CLI session" "The server CLI is off-limits to agents."
fi
if hasi 'screeps-api'; then
  block "screeps-api" "Its CLI 'call' reaches any endpoint, including respawn. Instead, $WRAP"
fi

# --- Server CLI verbs ---------------------------------------------------------------
if has '(resetAllData|pauseSimulation|resumeSimulation|runCronjob|sendServerMessage|setTickDuration|setTickRate|removeRoom|removeUser|respawnUser|banUser|removeBots|importMap|setCPULimit|setPassword|createAuthToken)'; then
  block "a server CLI/admin verb" "These are destructive server-admin operations (or credential minting). They are human-only, in the server's own console."
fi

# --- Destructive endpoints ------------------------------------------------------------
if has '/api/user/(respawn|delete-branch|console|memory-segment|auth-token|password|email)|/api/game/(place-spawn|add-|create-|remove-)|set-active-branch'; then
  block "a destructive or code-executing Screeps endpoint" "Respawn, branch deletion, console execution, Memory-segment writes, world edits and account endpoints are never called by the studio. Branch switching happens only inside node scripts/screeps.mjs (activate/session/restore)."
fi

# --- Raw mutating HTTP ----------------------------------------------------------------
if has '(^|[^[:alnum:]_.-])(curl|wget)([[:space:]]|$)'; then
  if hasi '(-X|--request|--method)[[:space:]=]*["'"'"']?(POST|PUT|DELETE|PATCH)' ||
    has '(^|[[:space:]])--(data|json|form|upload-file|post-data|post-file|body-data|body-file)' ||
    has '(^|[[:space:]])-[A-Za-z]*[dFT]([[:space:]=@"'"'"']|$)'; then
    block "a raw mutating curl/wget request" "No raw POST/PUT/DELETE or data upload from the studio. For a Screeps server, $WRAP For GitHub, use gh."
  fi
fi

# --- Official server path ---------------------------------------------------------------
if has 'SCREEPS_ALLOW_OFFICIAL'; then
  block "SCREEPS_ALLOW_OFFICIAL" "Official-server uploads are human-only: /deploy --official prints the command for you to type in your own terminal (the wrapper then asks y/N on a TTY)."
fi
if hasi 'screeps\.mjs[^;&|]*--server[[:space:]=]+["'"'"']?(main|season|ptr|official|mmo)([^[:alnum:]_-]|$)'; then
  block "screeps.mjs against an official server" "The official MMO/season/PTR is human-only. Use a private-server target from CLAUDE.md Project specifics."
fi

# --- git / npm hazards ------------------------------------------------------------------
if printf '%s\n' "$cmd" | tr ';&|' '\n\n\n' |
  awk '/(^|[^[:alnum:]_-])git([[:space:]]|$)/ && /[[:space:]]clean([[:space:]]|$)/ && /[[:space:]]-[A-Za-z]*[xX]/ { f = 1 } END { exit !f }'; then
  block "git clean with -x/-X" "It deletes ignored files, including every nested worktree under .worktrees/ and screeps-artifacts/. Use 'git clean -n' to preview, then remove specific paths."
fi
if hasi '(^|[^[:alnum:]_-])npm[[:space:]]+([^;&|]*[[:space:]])?publish([[:space:]]|$)'; then
  block "npm publish" "This repo is a bot, not a package; nothing is published."
fi

# --- Build output and deploy targets ------------------------------------------------------
if has '--outDir[[:space:]=]+["'"'"']?(/|\.\./|~|\$)'; then
  block "tsc --outDir outside the repo" "Build output stays inside the checkout (dist/, or .vitest/... for the smoke build). Live deploys go through /deploy only."
fi
# "cells-dist" is both the live folder (../cells-dist) and the live branch name
# (--branch cells-dist), so only the path form counts. A redirect counts as a write unless
# it's a descriptor duplication such as 2>&1.
verbs=0
has '(^|[^[:alnum:]_.-])(cp|mv|rsync|ln|rm|tee|install|dd|unlink|truncate)([[:space:]]|$)' && verbs=1
writes=$verbs
has '>[>|]?[[:space:]]*[^&[:space:]]' && writes=1
if { [ "$verbs" = 1 ] && has '/cells-dist([/[:space:]"'"'"']|$)'; } ||
  has '>[>|]?[[:space:]]*["'"'"']?[^[:space:]&]*cells-dist'; then
  block "a write into cells-dist (the live branch folder)" "Only the human-run /deploy (npm run deploy:local or node scripts/screeps.mjs upload) changes the live branch."
fi
if [ "$writes" = 1 ] && command -v git >/dev/null 2>&1; then
  # Any path argument that lands in a Steam scripts folder outside this checkout.
  ctop=${top:-}
  main=""
  [ -n "${common:-}" ] && [ "${common##*/}" = ".git" ] && main=${common%/*}
  for tok in $(printf '%s' "$cmd" | tr "\"'=<>()" '       '); do
    case "$tok" in
      /* | ./* | ../* | "~/"*) ;;
      *) continue ;;
    esac
    case "$tok" in "~/"*) tok="$HOME/${tok#\~/}" ;; /*) ;; *) tok="$cwd/$tok" ;; esac
    case "$tok" in
      */[Ss]creeps/scripts/*)
        # Lexical check against both checkouts; .. segments are collapsed first.
        norm=$(printf '%s' "$tok" | awk -F/ '{ n = 0; for (i = 1; i <= NF; i++) { if ($i == "" || $i == ".") continue; if ($i == "..") { if (n > 0) n--; continue } s[++n] = $i } o = ""; for (i = 1; i <= n; i++) o = o "/" s[i]; print (o == "" ? "/" : o) }')
        case "$norm" in
          "$ctop" | "$ctop"/*) continue ;;
        esac
        if [ -n "$main" ]; then
          case "$norm" in "$main" | "$main"/*) continue ;; esac
        fi
        block "a write into a Steam scripts folder outside this checkout ($norm)" "Every folder there is a live Screeps branch. Only /deploy changes the live branch."
        ;;
    esac
  done
fi

# --- Host tooling -------------------------------------------------------------------------
if printf '%s\n' "$cmd" | tr ';&|' '\n\n\n' |
  awk '/(^|[^[:alnum:]_-])npm([[:space:]]|$)/ && /(^|[[:space:]])(-g|--global|--location[= ]?global)([[:space:]]|$)/ && !/npm[[:space:]]+(ls|list|root|prefix|view)([[:space:]]|$)/ { f = 1 } END { exit !f }'; then
  block "a global npm install" "The studio never installs host tooling. Use the repo's devDependencies via npm run <script> or ./node_modules/.bin/<tool>."
fi
if printf '%s\n' "$cmd" | tr ';&|' '\n\n\n' |
  grep -Eq '(^[[:space:]]*|sudo[[:space:]]+|["'"'"'(`][[:space:]]*)(apt|apt-get|brew|dnf|yum|pacman|zypper)([[:space:]]|$)'; then
  block "a system package manager" "The studio never installs host tooling (e.g. build tools for the headless sim). Install it yourself, then re-run the probe."
fi
if hasi '(^|[^[:alnum:]_-])(pip3?|pipx)[[:space:]]+install|python3?[[:space:]]+-m[[:space:]]+pip[[:space:]]+install'; then
  block "pip install" "The studio never installs host tooling."
fi
if has '\|[[:space:]]*(sudo[[:space:]]+)?(ba|z|da|k)?sh([[:space:]]|$)'; then
  block "piping into a shell" "Downloaded scripts are never executed. Install tooling yourself after reviewing it."
fi

# --- Inline interpreters and computed ports ----------------------------------------------------
# `node -e "fetch('http://127.0.0.1:21025/api/...',{method:'POST'})"` slips past the curl rule.
# Only inline code that touches a Screeps surface is blocked; `node --no-node-snapshot -e
# "require('isolated-vm')"` and friends stay allowed.
if hasi '(^|[^[:alnum:]_-])(node|nodejs|bun)[[:space:]]+([^;&|]*[[:space:]])?(-e|--eval|-p|--print)([[:space:]=]|$)|(^|[^[:alnum:]_-])python3?[[:space:]]+([^;&|]*[[:space:]])?-c([[:space:]]|$)|(^|[^[:alnum:]_-])(perl|ruby)[[:space:]]+([^;&|]*[[:space:]])?-[A-Za-z]*e([[:space:]]|$)|(^|[^[:alnum:]_-])deno[[:space:]]+eval([[:space:]]|$)'; then
  if has 'cells-dist' || has '\.config/screeps' ||
    { has '(^|[^0-9])2102[56]([^0-9]|$)' && hasi '/api/|socket|net\.|connect\(|fetch|http\.request|WebSocket'; } ||
    { hasi 'screeps' && has '--server'; }; then
    block "inline interpreter code aimed at a Screeps surface" "Server calls, deploy targets and credentials go only through node scripts/screeps.mjs (and /deploy); inline -e/-c code bypasses its allow-list and refusals."
  fi
fi
if has '(^|[^[:alnum:]_-])(nc|ncat|netcat|socat|telnet)([[:space:]]|$)' && has '\$\('; then
  block "a raw socket tool with a computed port" "A computed port can't be checked against the server CLI port. Raw sockets to a Screeps server are never needed; use node scripts/screeps.mjs."
fi

# --- Credential files -----------------------------------------------------------------------
if has '\.config/screeps([/[:space:]"'"'"']|$)|\.screeps\.ya?ml|\.screeps\.json|\.screepsrc|com\.valvesoftware\.Steam/\.config/Screeps/Default'; then
  if has '(^|[^[:alnum:]_-])(cat|less|more|head|tail|grep|egrep|fgrep|rg|ag|sed|awk|bat|strings|xxd|od|hexdump|base64|cp|mv|scp|rsync|tar|zip|jq|yq|python3?|node|perl|ruby|source|vi|vim|nano|code|open|xdg-open)([[:space:]]|$)|(^|[[:space:]])\.[[:space:]]'; then
    block "reading a Screeps credential file" "Credentials are read only by node scripts/screeps.mjs, which never prints them. Set SCREEPS_CONFIG in your own shell if you keep the file elsewhere."
  fi
fi

exit 0
