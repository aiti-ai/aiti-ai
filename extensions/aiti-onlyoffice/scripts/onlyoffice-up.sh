#!/usr/bin/env bash
# aiti-onlyoffice · OnlyOffice DocumentServer one-click start (docs/aiti-editor-office-plan.md §2.4)
#
# Usage: scripts/onlyoffice-up.sh
#   - JWT credentials live in ~/.pi/web/data/aiti-onlyoffice/config/{jwt-secret,container.env}
#     (both 0600; the extension server generates jwt-secret on first use, this script mirrors it)
#   - The container reaches the host pi-web via host.docker.internal (--add-host); browsing 8802
#     should go through the nginx location /onlyoffice/ proxy (same origin, no CORS — set feature
#     onlyoffice.publicUrl to the proxy URL)
#   - Steady state ~2G RAM; data persists in the docker volume aiti-onlyoffice-data
set -euo pipefail

NAME=aiti-onlyoffice
PORT="${AITI_ONLYOFFICE_PORT:-8802}"
DATA_DIR="${HOME}/.pi/web/data/aiti-onlyoffice/config"
SECRET_FILE="${DATA_DIR}/jwt-secret"
ENV_FILE="${DATA_DIR}/container.env"

if [ ! -f "$SECRET_FILE" ]; then
  mkdir -p "$DATA_DIR"
  # Same format as index.ts loadSecret (32 bytes hex); chmod 600 aligns with it
  (umask 177 && head -c 32 /dev/urandom | xxd -p -c 64 > "$SECRET_FILE")
  echo "[onlyoffice-up] generated JWT secret → $SECRET_FILE"
fi
JWT_SECRET="$(tr -d '[:space:]' < "$SECRET_FILE")"

# JWT credentials go through --env-file (0600) instead of -e: the secret never appears in
# `docker inspect` argv/history or a shell history, and the extension's one-click launch path
# writes the very same file (one shape for both paths).
(umask 177 && printf 'JWT_ENABLED=true\nJWT_SECRET=%s\nJWT_HEADER=Authorization\n' "$JWT_SECRET" > "$ENV_FILE")
chmod 600 "$ENV_FILE" 2>/dev/null || true

if docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
  echo "[onlyoffice-up] container already running (127.0.0.1:$PORT)"
  exit 0
fi
docker rm -f "$NAME" >/dev/null 2>&1 || true

docker run -d --name "$NAME" \
  --restart unless-stopped \
  -p "127.0.0.1:${PORT}:80" \
  --env-file "$ENV_FILE" \
  -v aiti-onlyoffice-data:/var/www/onlyoffice/Data \
  -v aiti-onlyoffice-log:/var/log/onlyoffice \
  --add-host=host.docker.internal:host-gateway \
  onlyoffice/documentserver

echo "[onlyoffice-up] starting (first pull + init takes a few minutes)…"
echo "[onlyoffice-up] healthcheck: curl http://127.0.0.1:${PORT}/healthcheck → true means ready"
echo "[onlyoffice-up] then tick Extensions → aiti-onlyoffice → Features → Enable OnlyOffice and reload"
