# syntax=docker/dockerfile:1
# Minimal image built straight from this checkout: upstream's self-built path, extended
# so the fork actually works — the bundled extensions load in place from
# <pkgDir>/extensions and the aiti-bridge runs next to pi-web. There is no npm-registry
# round-trip for @aiti-ai/* here: the extension sources and their built client bundles
# come from this tree (the official core/full images in docker/ install published
# packages instead — see docker/README.md).
FROM node:22-bookworm-slim AS build

# Optional npm registry for the extension reconcile below (CN/local builds point it at a
# mirror or the private staging source). Empty keeps npm's default (npmjs), so CI is unchanged.
ARG NPM_REGISTRY=

WORKDIR /app

COPY package.json package-lock.json ./
# No dependency runs install scripts. node-pty loads its prebuilt linux-x64 and linux-arm64
# binaries without them (the package itself has no install scripts).
RUN npm ci --ignore-scripts

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# A checkout that ran `npm run local` carries extensions/node_modules as a symlink into the
# developer's home (…/.pi/web/node_modules); it must not leak into the image, or the runtime
# resolves the extension deps against a path that does not exist. The reconcile step below
# recreates it against this image's HOME.
RUN rm -rf extensions/node_modules
# Extension client sources import @aiti-ai/ext-shared subpaths (file-name,
# file-type-icons, …), which resolve through a link to extensions/_shared (the
# in-place package source). The link is a local-development artifact (npm run setup),
# never an install script, so materialize it explicitly before the build.
RUN node scripts/link-shared-deps.mjs

# Bundled extensions are loaded in place from <pkgDir>/extensions, so two more steps are
# needed before the app build:
#   • build each extension's client bundle (vite/esbuild, dev dependencies),
#   • install the union of the extensions' runtime deps into the shared root
#     (~/.pi/web/node_modules, symlinked as extensions/node_modules) so jiti resolves
#     them and the first container start needs no network.
# `npm run local -- --build-only --no-install` builds the clients; the reconcile is then
# invoked directly because local.mjs always targets the dev web root, while the container
# runs the production one.
ENV HOME=/home/node
RUN rm -rf extensions/node_modules && node scripts/local.mjs --build-only --no-install
RUN if [ -n "$NPM_REGISTRY" ]; then export NPM_CONFIG_REGISTRY="$NPM_REGISTRY"; fi \
    && node bin/bundled-extensions-reconcile.js

RUN npm run build
# What the npm package holds, as `files` in package.json: no build cache, no dev dependencies.
# sharp/libvips is Next's optional image-optimizer dependency; next.config.ts sets
# images.unoptimized, so nothing ever loads it. Drop it (LGPL binaries, dead weight).
RUN rm -rf .next/cache && find .next -name '*.js.map' -delete && npm prune --omit=dev \
    && rm -rf node_modules/sharp node_modules/@img
# npm prune drops the ext-shared link (it is not a package.json dependency) — put it back.
RUN node scripts/link-shared-deps.mjs

# The bridge is a standalone package (no workspace hoisting): install its own deps.
RUN npm --prefix packages/aiti-bridge install --omit=dev --no-audit --no-fund

# Bake the first-party pi plugins into the image: declarations go into the baked
# settings.json and the packages install into the managed npm dir, so the first
# container start is a fingerprint no-op. The agent dir must match the runtime's
# PI_CODING_AGENT_DIR (the image's pi reads ~/.pi/agent).
RUN PI_CODING_AGENT_DIR=/home/node/.pi/agent node bin/pi-plugins-provision.js

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOME=/home/node \
    PORT=30141 \
    PI_WEB_HOSTNAME=0.0.0.0 \
    PI_WEB_NO_OPEN=1

# git is used by project tools; bash is needed by the agent's shell tool and terminal;
# openssh-client gives git its ssh transport plus ssh-keygen and ssh-keyscan.
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /home/node/.pi/agent /home/node/.pi/web/data /home/node/.agents/skills /home/node/pi-cwd \
    && chown -R node:node /home/node/.pi /home/node/.agents /home/node/pi-cwd

# pi-web's web terminal opens $SHELL
ENV SHELL=/bin/bash

WORKDIR /app
COPY --from=build --chown=node:node /app/bin ./bin
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/public ./public
# Bundled extension layer (in-place loading) + the bridge package.
COPY --from=build --chown=node:node /app/extensions ./extensions
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/next.config.ts /app/package.json ./
COPY --from=build --chown=node:node /app/pi-plugins.manifest.json ./pi-plugins.manifest.json
COPY --from=build --chown=node:node /home/node/.pi /home/node/.pi
COPY docker/start-min.sh /usr/local/bin/start-min.sh
RUN chmod +x /usr/local/bin/start-min.sh
USER node

EXPOSE 30141 8777
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}`).then(r => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["/usr/local/bin/start-min.sh"]