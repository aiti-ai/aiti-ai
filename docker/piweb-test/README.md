# piweb-test — pi-web cold-install / release-archive test container

English | [中文](README.zh-CN.md)

A thin, version-agnostic container base for testing pi-web cold installs and release
archives. The image does **not** bake any pi-web version: the artifact under test (a
release archive or an npm package) is supplied at `docker run` time, mounted or named
on the command line. Switching releases never rebuilds the image, and the container
environment is isolated from the host (clean HOME, no host `node_modules`/PATH
pollution, parallel-friendly, host npm cache untouched).

---

## 1. Build

```bash
cd docker/piweb-test
./build.sh                       # -> aiti/piweb-test:latest
./build.sh --tag aiti/piweb-test:dev --no-cache
AITI_SRC=/path/to/aiti-ai ./build.sh
```

`build.sh` pins two versions from the aiti-ai checkout into the image:

| build arg | Source | Purpose |
|---|---|---|
| `PLAYWRIGHT_VERSION` | `<AITI>/node_modules/playwright` | Keeps the image's chromium revision aligned with the checkout's e2e scripts |
| `PI_CLI_VERSION` | `<AITI>/node_modules/@earendil-works/pi-coding-agent` | Fallback `pi` CLI (so the agent probe still runs when the artifact does not carry it) |

By default `AITI_SRC` points at the repository root two levels above this directory.
The image is about 1.9 GB and contains: Node 24 + git/curl/tar/xz/unzip +
python3/build-essential + net-tools (`netstat`) / lsof / openssh-client (`ssh`, so
container-to-host `-R` reverse tunnels work) + playwright/chromium
(`/opt/ms-playwright`) + the fallback pi CLI + `smoke.mjs` + copies of the repository's
cold-install e2e scripts (as a fallback when `/aiti` is not mounted).

### 1.1 Package mirrors

| Channel | Default | Override |
|---|---|---|
| apt | `mirrors.tuna.tsinghua.edu.cn` (deb822 `debian.sources`) | `--apt-mirror <host>` / `--official` |
| npm | `https://registry.npmmirror.com` (`NPM_CONFIG_REGISTRY`, global in container) | `--npm-registry <url>` / `--official` |
| pip | `https://pypi.tuna.tsinghua.edu.cn/simple` (`/etc/pip.conf`) | `--pip-index <url>` / `--official` |
| playwright browser CDN | `https://cdn.npmmirror.com/binaries/playwright` | `--official` |

```bash
./build.sh --official     # switch every channel to upstream sources
```

The image also writes `/home/node/.npmrc` and `/root/.npmrc` as a fallback for tools
that read `.npmrc` but ignore the environment variable; `NPM_CONFIG_REGISTRY` remains
authoritative and also survives the smoke sandbox HOME.

For a custom/private registry, the environment variable wins over a mounted `~/.npmrc`.
Pass the registry explicitly (or set `NPM_CONFIG_REGISTRY` in the container):

```bash
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  aiti/piweb-test:latest smoke npm <version> --registry https://registry.example.com
```

## 2. Usage

### 2.1 Archive cold-install smoke (release-archive verification)

```bash
docker run --rm --shm-size=1g \
  -v /path/to/aiti-ai:/aiti:ro \
  -v /path/to/releases:/releases:ro \
  aiti/piweb-test:latest smoke archive /releases/aiti-web-v<version>-universal.tar.xz
```

One command runs: extract → boot → first-boot reconcile → extension reload → full
extension panel sweep → real pi session probe → isolated-directory audit. Exit code 0
means every step passed.

Step 7 (`scripts/audit-isolated-dirs.mjs --app <artifact dir>`) starts a second
instance with a throwaway HOME and a throwaway `PI_*` root, then asserts that nothing
was written under that HOME — catching code paths that bypass the directory environment
variables. The script comes from the mounted checkout (the artifact does not ship
`scripts/`); when only the artifact is mounted the step is skipped with a notice rather
than failing the run.

### 2.2 npm cold-install smoke (next / staging / specific version / local tgz)

```bash
# npmjs dist-tag
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  aiti/piweb-test:latest smoke npm next

# custom/private registry: mount an npmrc, still pass the registry explicitly
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  -v ~/.npmrc:/home/node/.npmrc:ro \
  aiti/piweb-test:latest smoke npm <version> --registry https://registry.example.com

# local tgz (path is inside the container; mount it first)
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  -v /path/to/artifacts:/releases:ro \
  aiti/piweb-test:latest smoke npm /releases/aiti-ai-pi-web-<version>.tgz
```

### 2.3 Start a browsable instance

```bash
docker run -d --rm --name piweb-test --shm-size=1g \
  -p 30142:30142 \
  -v /path/to/releases:/releases:ro \
  aiti/piweb-test:latest start archive /releases/aiti-web-v<version>-universal.tar.xz

# http://127.0.0.1:30142 (no password; container listens on 0.0.0.0:30142)
docker logs -f piweb-test
docker stop piweb-test
```

If host port 30142 is already in use, map a different host port (`-p 31991:30142`); the
container-side port stays the same.

### 2.4 Run an arbitrary mounted script

```bash
docker run --rm --shm-size=1g \
  -v /path/to/scripts:/scripts:ro \
  -v /path/to/aiti-ai:/aiti:ro \
  aiti/piweb-test:latest run node /scripts/your-script.mjs --root /aiti
```

Commands passed to `run` execute as uid 1000 (`PUID`/`PGID` override); `/work` is
writable.

### 2.5 root / sudo

The `node` user has passwordless sudo (matching the aiti/aiti images). Three ways to get
root:

```bash
docker run --rm -it aiti/piweb-test:latest run sudo -i           # passwordless sudo (recommended for one-off debugging)
docker exec -u 0 -it <running-container> bash                    # root inside a running container
docker run --rm -it -e AITI_ROOT=1 aiti/piweb-test:latest shell  # container runs as root (HOME=/root)
```

Note: `-u 0` alone does **not** give a root session — the entrypoint drops back to
PUID/PGID by default so files written into bind mounts keep the host owner. Use
`-e AITI_ROOT=1` for a root container. Root has no password; `su` is not used.

## 3. Mounts

| Container path | Purpose | Required |
|---|---|---|
| `/aiti` | aiti-ai checkout: e2e scripts (`scripts/e2e-cold-*.mjs`, `scripts/audit-isolated-dirs.mjs`). Read-only is fine | Optional; falls back to copies baked into the image |
| `/releases` | Release archive directory (tar.xz/zip/tgz) | Required for archive mode |
| `/work` | Scratch space: one `run-<id>/` per run (extracted artifact + HOME + server.log), removed after the run unless `--keep` | Recommended as a host volume when using `--keep` to debug |
| `/home/node/.npmrc` | Custom/private registry auth (read-only mount); smoke mirrors it into the sandbox HOME and removes it during cleanup | Only for private-registry tests |

`smoke` options: `--port N` (default 30142), `--lenient` (panel sweep only fails on
render crashes), `--keep` (keep `/work/run-<id>` with logs), `--reconcile-timeout 480`,
`--registry URL`.

## 4. Design notes / pitfalls

- **No baked version**: this differs from source-built release images such as
  `aiti/aiti:core|full`; this image only provides an environment that can install, run
  and scan a pi-web artifact.
- **Playwright version alignment**: the panel e2e browser revision is determined by the
  playwright package. When the mounted `/aiti/node_modules/playwright` differs from the
  image version, smoke falls back to the image's baked-in e2e copies (it uses mounted
  scripts only when versions match). Re-run `./build.sh` after upgrading playwright in
  the checkout.
- **Chromium needs `--shm-size=1g`**: with the default 64 MB `/dev/shm`, Chromium may
  crash intermittently.
- **The agent probe deliberately leaves `PI_CODING_AGENT_DIR` unset** so it covers the
  default `~/.pi/agent` fallback path.
- **Baked-in e2e copies are build-time snapshots**: mount `/aiti` to test the latest
  scripts; mounted copies are used only when the playwright versions match.
- **PUID/PGID**: defaults to 1000:1000. For another host uid/gid pass
  `-e PUID=$(id -u) -e PGID=$(id -g)` or bind-mounted writes may fail with permission
  errors.
- **`/work` is ephemeral unless mounted**: mount a host directory for large extractions
  (`-v <host-dir>:/work`).
- **Test container only**: the image has no persistent pi-web service; `start` defaults
  to port 30142. Do not use it as a deployment image.
- **systemd variant**: `Dockerfile.systemd` builds `aiti/piweb-test:systemd` on top of
  this image for service-mode upgrade tests (requires a cgroup v2 host; see the file
  header for the `docker run` flags).

### 4.1 Built-in ENV that changes tested behavior

`docker inspect aiti/piweb-test:latest` shows several intentional variables; know they
exist before writing assertions:

| ENV | Effect | To test real behavior |
|---|---|---|
| `PI_WEB_SKIP_VERSION_CHECK=1` | `/api/app-update` returns `latestVersion = currentVersion` and `updateAvailable: false` without querying the registry; the UI always reports "up to date" from this path | `-e PI_WEB_SKIP_VERSION_CHECK=0` |
| `NPM_CONFIG_REGISTRY=https://registry.npmmirror.com` | Container npm defaults to npmmirror; extension dependency reconcile uses it too | `-e NPM_CONFIG_REGISTRY=...` or `-e AITI_NPM_MIRROR=...` (higher precedence) |
| `NODE_PATH=/opt/piweb-test/node_modules` | Fallback resolution for the baked-in pi CLI and other image dependencies | `-e NODE_PATH=` for clean resolution |
| `AITI_ROOT=/aiti` | Points at the mounted aiti-ai checkout | Keep default when nothing is mounted |
| `PORT=30142` | Default port for smoke/start | `-e PORT=...` |

**Lesson:** in an upgrade-check investigation, the code, manifest and registry
precedence were all correct; the actual cause was the image's
`PI_WEB_SKIP_VERSION_CHECK=1`. Any "already up to date" conclusion from a cold-install
run using this image is invalid until version checking is enabled.

### 4.2 Known limitation: bundled extension entry may not appear in container UI tests

With packaged installs (extension `source: bundled`), a bundled extension's client
entry can occasionally fail to render its toolbar entry even though its client module
registers. Copying the same extension into the user extensions directory
(`$HOME/.pi/web/extensions/<id>/`) makes the entry appear; comparing manifest entries,
graph entries, client bundles, dist artifacts and `clientImmediately` /
`prefetchOnIdle` declarations has not isolated the cause yet.

Workaround for UI tests:

```bash
docker exec <container> sh -c '
  PKG=/work/app/node_modules/@aiti-ai/pi-web  # adjust to the installed package directory
  mkdir -p $HOME/.pi/web/extensions
  cp -a $PKG/extensions/<extension-id> $HOME/.pi/web/extensions/
  chown -R node:node $HOME/.pi/web/extensions/<extension-id>'
# restart pi-web; the entry appears
```

Root cause is still under investigation — do not treat this as fixed.
