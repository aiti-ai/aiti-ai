#!/usr/bin/env bash
# piweb-test entrypoint — sub-command dispatcher.
#
#   <image> smoke <archive|npm> <spec> [opts]   cold smoke: extract/install → boot → e2e sweep
#   <image> start <archive|npm> <spec> [opts]   boot only, stay in the foreground
#   <image> run   <cmd...>                      exec an arbitrary command as the test user
#   <image> shell                               interactive shell (default)
#
# The test user matches PUID/PGID (default 1000:1000) so files written into a
# bind-mounted host directory keep the host owner.
set -euo pipefail

BASE=/opt/piweb-test
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
APP_USER="${AITI_TEST_USER:-node}"
APP_HOME=/home/node

# RUN_CMD is a prefix array, not a shell function: `exec` can only take a
# command, and PID 1 must be the real process for signal forwarding.
#   default           → drop to PUID:PGID (files in bind mounts keep host ownership)
#   AITI_ROOT=1       → stay root (HOME=/root); ephemeral debugging only
if [ "${AITI_ROOT:-0}" = "1" ] || [ "${PUID:-1000}" = "0" ]; then
  export HOME=/root
  mkdir -p /work /root
  RUN_CMD=(env HOME=/root)
elif [ "$(id -u)" = "0" ]; then
  cur_uid="$(id -u "$APP_USER" 2>/dev/null || true)"
  cur_gid="$(id -g "$APP_USER" 2>/dev/null || true)"
  if [ -z "$cur_uid" ]; then
    groupadd -o -g "$PGID" "$APP_USER" 2>/dev/null || true
    useradd -m -o -u "$PUID" -g "$PGID" -s /bin/bash -d "$APP_HOME" "$APP_USER"
  else
    if [ "$cur_gid" != "$PGID" ]; then groupmod -o -g "$PGID" "$APP_USER" 2>/dev/null || true; fi
    if [ "$cur_uid" != "$PUID" ]; then usermod -o -u "$PUID" -g "$PGID" -d "$APP_HOME" "$APP_USER" 2>/dev/null || true; fi
  fi
  mkdir -p /work "$APP_HOME"
  # Only the writable root is touched: bind-mounted host directories are left
  # alone (chown -R would silently rewrite host ownership).
  chown "$PUID:$PGID" /work 2>/dev/null || true
  chown -R "$PUID:$PGID" "$APP_HOME" 2>/dev/null || true
  export HOME="$APP_HOME"
  RUN_CMD=(gosu "$PUID:$PGID" env HOME="$APP_HOME")
else
  RUN_CMD=()
fi

cmd="${1:-shell}"
if [ "$#" -gt 0 ]; then shift; fi

case "$cmd" in
  smoke)
    exec "${RUN_CMD[@]}" node "$BASE/smoke.mjs" "$@"
    ;;
  start)
    exec "${RUN_CMD[@]}" node "$BASE/smoke.mjs" --serve "$@"
    ;;
  run)
    exec "${RUN_CMD[@]}" "$@"
    ;;
  root)
    exec env HOME=/root bash "$@"
    ;;
  shell|bash)
    exec "${RUN_CMD[@]}" bash
    ;;
  help|-h|--help)
    cat <<'EOF'
piweb-test — pi-web cold-install / release-archive test container

  smoke archive <file.tar.xz|file.tar.gz|file.zip> [--port N] [--lenient] [--keep]
  smoke npm     <version|dist-tag|spec.tgz>        [--port N] [--registry URL] [--lenient] [--keep]
  start archive <file> [--port N]
  start npm     <version|dist-tag|spec.tgz>        [--port N] [--registry URL]
  run <cmd...>            exec a command as the test user (e.g. run node /scripts/foo.mjs)
  shell                   interactive bash as the test user
  root                    interactive bash as root (same as docker exec -u 0 … bash)

Privileges:
  the test user (node, PUID/PGID) has passwordless sudo: `run sudo -i` gives root.
  for a root *container* pass -e AITI_ROOT=1 (HOME=/root, ephemeral).
  -u 0 alone is NOT enough — a root entrypoint drops back to PUID/PGID by design.

Mounts used by the harness:
  /aiti      aiti-ai checkout (e2e scripts; optional — the image bundles a copy)
  /releases  release archives (read-only is fine)
  /work      scratch space + boot HOME sandbox (persist with -v to reuse extractions)
  ~/.npmrc   mount at /home/node/.npmrc for a custom/private registry

Common extras: --shm-size=1g (chromium), -p 30142:30142 (browse the instance).
EOF
    ;;
  *)
    echo "[piweb-test] unknown command: $cmd (try: help)" >&2
    exit 2
    ;;
esac
