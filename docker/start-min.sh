#!/usr/bin/env bash
# Minimal container entrypoint: pi-web + the aiti-bridge, no GUI / ASR / tunnel phases
# (those live in the docker/ official images). The bridge is what the AI window, MCP
# registration and the page-injection layer talk to; without it most bundled extensions
# degrade to their page-only parts.
set -e

PIDS=()
AITI_BRIDGE_DATA_DIR="${AITI_BRIDGE_DATA_DIR:-/home/node/.pi/web/data/aiti-bridge}" \
  node /app/packages/aiti-bridge/bin/aiti-bridge.mjs --host 0.0.0.0 --port "${AITI_BRIDGE_PORT:-8777}" &
PIDS+=("$!")

node /app/bin/pi-web.js &
PIDS+=("$!")

trap 'kill "${PIDS[@]}" 2>/dev/null || true; wait' TERM INT

wait -n
kill "${PIDS[@]}" 2>/dev/null || true
wait