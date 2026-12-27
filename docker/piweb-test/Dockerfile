# piweb-test — thin, reusable container base for pi-web cold-install / release-archive tests.
#
# Design: the image stays version-agnostic. The artifact under test (a release
# archive or an npm spec) is supplied at `docker run` time — mounted from the
# host or passed as a version — so switching releases never rebuilds the image.
#
# Ships:
#   node 24 + git/curl/tar/xz/unzip + python3/build-essential  → install & run pi-web
#   openssh-client (ssh/ssh-keygen)                             → reverse-tunnel tests (ssh -R)
#   playwright + chromium under $PLAYWRIGHT_BROWSERS_PATH       → extension panel e2e sweep
#   the pi CLI (fallback when the artifact does not carry it)   → agent-start probe
#   /opt/piweb-test/smoke.mjs                                   → archive|npm cold smoke
#
# Build args:
#   PLAYWRIGHT_VERSION  must match the playwright in the aiti-ai checkout whose
#                       e2e scripts are bundled (build.sh reads it automatically)
#   PI_CLI_VERSION      fallback pi CLI version (build.sh reads it automatically)
FROM node:24-bookworm-slim

# ── mirrors ───────────────────────────────────────────────────────────────────
# CN mirrors by default; `build.sh --official` flips every one of them back to
# the upstream sources. APT_MIRROR="" also works on its own (empty = keep
# debian.sources untouched).
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
# Playwright's browser CDN is NOT npm — this mirror carries the same cft/ paths
# (verified for chromium 1243). Empty = download from cdn.playwright.dev.
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright

ARG PLAYWRIGHT_VERSION=1.63.0
ARG PI_CLI_VERSION=1.8.0
ARG DEBIAN_FRONTEND=noninteractive

# Inherited by every npm run (image build and container runtime) — the sandbox
# HOME is fresh per run, so a ~/.npmrc alone would not survive. A --registry
# flag still wins: smoke.mjs sets the same variable explicitly.
ENV NPM_CONFIG_REGISTRY=${NPM_REGISTRY}

# ── ① system tools ────────────────────────────────────────────────────────────
# chromium's shared-library set is installed below by `playwright install --with-deps`;
# this layer carries what the smoke orchestration itself uses (net-tools/lsof are
# there for in-container debugging: sockets and open files).
# Debian 12 images use the deb822 format (/etc/apt/sources.list.d/debian.sources);
# both the archive and the security URI share the deb.debian.org host.
RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s|http://deb.debian.org|http://${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && printf '[global]\nindex-url = %s\n' "${PIP_INDEX_URL}" > /etc/pip.conf \
    && apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl wget git unzip zip tar xz-utils procps \
      build-essential python3 python3-venv python3-pip \
      gosu tini net-tools lsof openssh-client \
    && rm -rf /var/lib/apt/lists/*

# ── ② playwright + chromium ───────────────────────────────────────────────────
# Browsers live in a fixed path (not $HOME) so both the image's playwright and a
# host-mounted aiti-ai/node_modules/playwright resolve the same revision folder.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_PATH=/opt/piweb-test/node_modules

RUN mkdir -p /opt/piweb-test \
    && cd /opt/piweb-test \
    && npm init -y >/dev/null \
    && npm install --no-audit --no-fund playwright@"${PLAYWRIGHT_VERSION}" \
    && PLAYWRIGHT_DOWNLOAD_HOST="${PLAYWRIGHT_DOWNLOAD_HOST}" npx playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && npm cache clean --force

# ── ③ fallback pi CLI ─────────────────────────────────────────────────────────
# pi-web spawns the pi subprocess from its OWN node_modules/.bin (the smoke
# entrypoint puts that on PATH first). This global copy only covers artifacts
# that do not carry the CLI — the agent-start probe needs *some* pi on PATH.
RUN npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@"${PI_CLI_VERSION}" \
    && pi --version

# ── ④ test harness ────────────────────────────────────────────────────────────
COPY smoke.mjs entrypoint.sh /opt/piweb-test/
# e2e/ is filled by build.sh from the aiti-ai checkout (falls back to the bare
# README placeholder when someone runs a plain `docker build`); the smoke
# orchestrator prefers a live /aiti mount when its playwright matches this image.
COPY e2e /opt/piweb-test/e2e
# Test user gets passwordless sudo (matching the aiti/aiti images): the harness
# runs as `node`, while ad-hoc debugging inside a running container needs root
# (apt install, chown a bind mount, inspecting /root/.pi …). Root itself has no
# password — `docker exec -u 0` is the other supported way in.
RUN apt-get update && apt-get install -y --no-install-recommends sudo \
    && rm -rf /var/lib/apt/lists/* \
    && echo "node ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/node \
    && chmod 0440 /etc/sudoers.d/node \
    # Belt-and-braces for tooling that reads ~/.npmrc but ignores the env var
    # (the env var stays authoritative — it also survives a fresh sandbox HOME).
    && printf 'registry=%s\n' "${NPM_REGISTRY}" > /home/node/.npmrc \
    && chown node:node /home/node/.npmrc \
    && printf 'registry=%s\n' "${NPM_REGISTRY}" > /root/.npmrc \
    && chmod +x /opt/piweb-test/entrypoint.sh /opt/piweb-test/smoke.mjs \
    && mkdir -p /work \
    && chown node:node /work /opt/piweb-test

VOLUME ["/work"]
WORKDIR /work
ENV PORT=30142 \
    AITI_ROOT=/aiti \
    PI_WEB_NO_OPEN=1 \
    PI_WEB_SKIP_VERSION_CHECK=1

EXPOSE 30142
ENTRYPOINT ["/opt/piweb-test/entrypoint.sh"]
CMD ["shell"]
