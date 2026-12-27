#!/usr/bin/env bash
# build.sh — build the piweb-test image with versions pinned to the local aiti-ai checkout.
#
# Usage:
#   ./build.sh                       # tag aiti/piweb-test:latest (CN mirrors by default)
#   ./build.sh --tag piweb-test:dev
#   ./build.sh --official            # upstream apt/npm/pip/playwright sources
#   ./build.sh --apt-mirror mirrors.ustc.edu.cn --npm-registry https://registry.npmmirror.com
#   ./build.sh --aiti /path/to/aiti-ai
#   ./build.sh --no-cache
#
# Why a temp build context: the image bakes the cold-install e2e scripts from
# <AITI>/scripts as a fallback, and those live outside this directory.
# Playwright is pinned to whatever the checkout actually has installed, so the
# bundled browsers match a host-mounted node_modules/playwright revision.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
AITI="${AITI_SRC:-$(cd "$HERE/../.." && pwd)}"
TAG="aiti/piweb-test:latest"
NO_CACHE=""
MIRROR_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --aiti) AITI="$2"; shift 2 ;;
    --no-cache) NO_CACHE="--no-cache"; shift ;;
    --official)
      # Upstream sources (GitHub CI / non-CN network).
      MIRROR_ARGS=(
        --build-arg "APT_MIRROR="
        --build-arg "NPM_REGISTRY=https://registry.npmjs.org"
        --build-arg "PIP_INDEX_URL=https://pypi.org/simple"
        --build-arg "PLAYWRIGHT_DOWNLOAD_HOST="
      )
      shift
      ;;
    --apt-mirror) MIRROR_ARGS+=(--build-arg "APT_MIRROR=$2"); shift 2 ;;
    --npm-registry) MIRROR_ARGS+=(--build-arg "NPM_REGISTRY=$2"); shift 2 ;;
    --pip-index) MIRROR_ARGS+=(--build-arg "PIP_INDEX_URL=$2"); shift 2 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "[build] unknown arg: $1" >&2; exit 1 ;;
  esac
done

AITI="$(cd "$AITI" 2>/dev/null && pwd || true)"
if [[ -z "$AITI" || ! -f "$AITI/package.json" ]]; then
  echo "[build] aiti-ai checkout not found (set AITI_SRC or pass --aiti)" >&2
  exit 1
fi

read_version() { node -p "try{require('$1').version}catch(e){''}" 2>/dev/null || true; }

PLAYWRIGHT_VERSION="$(read_version "$AITI/node_modules/playwright/package.json")"
if [[ -z "$PLAYWRIGHT_VERSION" ]]; then
  # Fall back to the declared range minus its operator (^1.62.1 → 1.62.1).
  PLAYWRIGHT_VERSION="$(node -p "const p=require('$AITI/package.json');(p.devDependencies?.playwright||'').replace(/^[^0-9]*/,'')" 2>/dev/null || true)"
fi
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-1.63.0}"

PI_CLI_VERSION="$(read_version "$AITI/node_modules/@earendil-works/pi-coding-agent/package.json")"
PI_CLI_VERSION="${PI_CLI_VERSION:-1.8.0}"

echo "[build] aiti-ai:              $AITI"
echo "[build] playwright:           $PLAYWRIGHT_VERSION"
echo "[build] pi CLI (fallback):    $PI_CLI_VERSION"
echo "[build] mirrors:              ${MIRROR_ARGS[*]:-CN defaults (apt=tuna npm=npmmirror pip=tuna playwright=npmmirror)}"
echo "[build] tag:                  $TAG"

CTX="$(mktemp -d)"
trap 'rm -rf "$CTX"' EXIT

cp "$HERE/Dockerfile" "$HERE/entrypoint.sh" "$HERE/smoke.mjs" "$CTX/"
mkdir -p "$CTX/e2e"
cp "$HERE/e2e/README.md" "$CTX/e2e/" 2>/dev/null || true
for f in e2e-cold-ext-panels.mjs e2e-cold-pi-agent-start.mjs audit-isolated-dirs.mjs; do
  if [[ -f "$AITI/scripts/$f" ]]; then
    cp "$AITI/scripts/$f" "$CTX/e2e/$f"
  else
    echo "[build] WARN: $AITI/scripts/$f missing — the corresponding step will be skipped" >&2
  fi
done

docker build $NO_CACHE \
  "${MIRROR_ARGS[@]}" \
  --build-arg "PLAYWRIGHT_VERSION=$PLAYWRIGHT_VERSION" \
  --build-arg "PI_CLI_VERSION=$PI_CLI_VERSION" \
  -t "$TAG" \
  "$CTX"

echo
echo "[build] done: $TAG"
echo "  next: docker run --rm -p 30142:30142 --shm-size=1g \\"
echo "          -v $AITI:/aiti:ro -v <releases-dir>:/releases:ro \\"
echo "          $TAG smoke archive /releases/<aiti-web-*.tar.xz>"
