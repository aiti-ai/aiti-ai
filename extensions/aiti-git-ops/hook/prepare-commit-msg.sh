#!/bin/sh
# <aiti-commit-workitem-hook v2> chained=@@CHAINED@@ order=@@ORDER@@  — managed by pi-web (aiti-git-ops); do not edit
# Placeholders: @@ORDER@@ (pre|post), @@CHAINED@@ (hook basename or empty),
# @@NODE_FALLBACK@@ (sh-friendly path); the store path lives in the runner's JS constant.
# Invariants (plan §5.2 rev 9): run_ours only returns; run_chained executes in
# both orders; unknown failures fail OPEN (exit 0); exit 1 = require-blocked.

[ -n "$1" ] || exit 0
hooks_dir=$(cd "$(dirname "$0")" && pwd) || exit 0
chained="$hooks_dir/@@CHAINED@@"

run_chained() {                      # not ours; failures pass through untouched
  if [ -z "@@CHAINED@@" ] || [ ! -f "$chained" ]; then return 0; fi
  if [ -x "$chained" ]; then
    "$chained" "$@"
  else
    sh "$chained" "$@"
  fi
}

run_ours() {                         # args: mode (v2|check) + hook argv; 0/other = pass; 1 = require-blocked
  mode="$1"; shift
  gitdir=$(git rev-parse --git-dir 2>/dev/null) || return 0
  common=$(git rev-parse --git-common-dir 2>/dev/null) || common="$gitdir"
  runner="$common/aiti/commit-msg.mjs"
  [ -f "$runner" ] || return 0
  if command -v node >/dev/null 2>&1; then node_bin=node; else node_bin="@@NODE_FALLBACK@@"; fi
  if ! command -v "$node_bin" >/dev/null 2>&1 && [ ! -x "$node_bin" ]; then return 0; fi
  # protocol: "v2 <msgfile> [source]" (enforce) | "check v2 <msgfile> [source]" (post-order re-check)
  if [ "$mode" = "check" ]; then
    "$node_bin" "$runner" check "v2" "$@"
  else
    "$node_bin" "$runner" "v2" "$@"
  fi
  if [ "$?" -eq 1 ]; then return 1; fi
  return 0
}

case "@@ORDER@@" in
  post)
    run_ours v2 "$@"; [ "$?" -eq 1 ] && exit 1
    run_chained "$@"; rc=$?; [ "$rc" -ne 0 ] && exit "$rc"
    run_ours check "$@"; [ "$?" -eq 1 ] && exit 1
    ;;
  *)
    run_chained "$@"; rc=$?; [ "$rc" -ne 0 ] && exit "$rc"
    run_ours v2 "$@"; [ "$?" -eq 1 ] && exit 1
    ;;
esac
exit 0
