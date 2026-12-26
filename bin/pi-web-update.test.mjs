import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MANUAL_COMMAND,
  acquirePrefetchLock,
  buildCommand,
  buildEnvironment,
  cleanPrefetch,
  commitArchive,
  commitGit,
  commitNpm,
  createOutput,
  describeCommitBlocker,
  fetchLatestArchiveRelease,
  npmInstallArgs,
  bunGlobalPaths,
  bunInstallArgs,
  defaultBuildCommand,
  defaultInstallCommand,
  getGlobalBunRoot,
  getInstallKind,
  manualCommand,
  registryFromConfigFiles,
  resolveNpmTarget,
  resolvePackageManager,
  isParsableAppVersion,
  npmChildEnv,
  npmInstallRoot,
  npmPrefetchArgs,
  planGitUpdate,
  prefetchArchive,
  prefetchHandlerOptions,
  prefetchGit,
  prefetchNpm,
  prefetchPaths,
  parseBuildEnv,
  distDirOf,
  DEFAULT_DIST_DIR,
  DEFAULT_INSTALL_CMD,
  runNpmInstall,
  createBackupBranch,
  normalizeUpdateMode,
  resolveCommandPath,
  toSpawnInvocation,
  relinkExternalShims,
  smokeBoot,
  readPackageVersion,
  readReleaseVersion,
  releaseSources,
  resolveChannelTag,
  resolveUpdateMode,
  rollbackArchive,
  rollbackGit,
  rollbackNpm,
  runUpdate,
  runningForInstall,
} from "./pi-web-update.js";

// Scrubbed envs (service/scheduler-started servers) lack APPDATA; npm's stock
// builtin config is `prefix=${APPDATA}\npm`, so every npm child must go out with
// a derived per-user APPDATA or global installs land in a nonexistent tree.
test("npmChildEnv derives APPDATA/LOCALAPPDATA when the env lacks them (Windows stock prefix expansion)", () => {
  const home = os.homedir();
  const derived = npmChildEnv({ PATH: "/x" }, () => home);
  assert.equal(derived.PATH, "/x");
  assert.equal(derived.APPDATA, path.join(home, "AppData", "Roaming"));
  assert.equal(derived.LOCALAPPDATA, path.join(home, "AppData", "Local"));
});

test("npmChildEnv never overwrites APPDATA/LOCALAPPDATA already present", () => {
  const env = npmChildEnv({ APPDATA: "\\custom\\roaming", LOCALAPPDATA: "\\custom\\local" }, () => os.homedir());
  assert.equal(env.APPDATA, "\\custom\\roaming");
  assert.equal(env.LOCALAPPDATA, "\\custom\\local");
});

test("npmChildEnv prefers USERPROFILE over the process homedir", () => {
  const derived = npmChildEnv({ USERPROFILE: "\\users\\someone" }, () => "\\home-should-not-win");
  assert.equal(derived.APPDATA, path.join("\\users\\someone", "AppData", "Roaming"));
});

test("npmInstallArgs passes the package spec without lifecycle-script flags", () => {
  const args = npmInstallArgs("@aiti-ai/pi-web@0.18.0-aiti.1");
  assert.deepEqual(args, ["install", "-g", "@aiti-ai/pi-web@0.18.0-aiti.1"]);
  assert.ok(!args.some((arg) => arg.startsWith("--allow-scripts")));
  assert.ok(!MANUAL_COMMAND.includes("--allow-scripts"));
});

// ---- staged release channels (aiti.pw/releases.json) ----

const RELEASES_JSON = {
  schemaVersion: 2,
  channels: {
    stable: { tag: "v0.18.0-aiti.3", version: "0.18.0-aiti.3" },
    next: { tag: "v0.19.0-aiti.2", version: "0.19.0-aiti.2" },
  },
  releases: [],
};

const ghRelease = (tag) => ({ tag_name: tag, assets: [{ name: `aiti-web-${tag}-universal.tar.xz`, browser_download_url: "https://example/x" }] });

function fakeFetch(routes) {
  const calls = [];
  return {
    calls,
    fetchJson: async (url) => {
      calls.push(url);
      const hit = routes.find(([prefix]) => url.startsWith(prefix));
      if (!hit) throw new Error(`HTTP 404 for ${url}`);
      const [, respond] = hit;
      return typeof respond === "function" ? respond(url) : respond;
    },
  };
}

test("resolveChannelTag: stable by default, next via AITI_CHANNEL, null when aiti.pw is unreachable", async () => {
  const dep = fakeFetch([["https://aiti.pw/releases.json", RELEASES_JSON]]);
  const stable = await resolveChannelTag({ fetchJson: dep.fetchJson, env: {} });
  assert.deepEqual(stable, { tag: "v0.18.0-aiti.3", channel: "stable" });

  const next = await resolveChannelTag({ fetchJson: dep.fetchJson, env: { AITI_CHANNEL: "next" } });
  assert.deepEqual(next, { tag: "v0.19.0-aiti.2", channel: "next" });

  const down = await resolveChannelTag({
    fetchJson: async () => {
      throw new Error("site down");
    },
    env: {},
  });
  assert.equal(down, null);
});

test("fetchLatestArchiveRelease: stable channel pins the registry query to the resolved tag", async () => {
  const dep = fakeFetch([
    ["https://aiti.pw/releases.json", RELEASES_JSON],
    ["https://api.github.com/repos/aiti-ai/aiti-ai/releases/tags/v0.18.0-aiti.3", ghRelease("v0.18.0-aiti.3")],
  ]);
  const r = await fetchLatestArchiveRelease({ fetchJson: dep.fetchJson, env: {} });
  assert.equal(r.tag, "v0.18.0-aiti.3");
  assert.ok(dep.calls.some((u) => u.includes("/releases/tags/v0.18.0-aiti.3")), "must query releases/tags/<tag>");
  assert.ok(!dep.calls.some((u) => u.includes("/releases/latest")), "must not fall back to latest");
});

test("fetchLatestArchiveRelease: aiti.pw unreachable falls back to the registries' latest", async () => {
  const dep = fakeFetch([
    ["https://api.github.com/repos/aiti-ai/aiti-ai/releases/latest", ghRelease("v0.18.0-aiti.3")],
  ]);
  const r = await fetchLatestArchiveRelease({ fetchJson: dep.fetchJson, env: {} });
  assert.equal(r.tag, "v0.18.0-aiti.3");
  assert.ok(dep.calls.some((u) => u.includes("/releases/latest")));
});

test("fetchLatestArchiveRelease: AITI_MIRROR=gitee keeps working with the channel tag", async () => {
  const dep = fakeFetch([
    ["https://aiti.pw/releases.json", RELEASES_JSON],
    ["https://gitee.com/api/v5/repos/aiti-ai/aiti-ai/releases/tags/v0.18.0-aiti.3", ghRelease("v0.18.0-aiti.3")],
  ]);
  const r = await fetchLatestArchiveRelease({ fetchJson: dep.fetchJson, env: { AITI_MIRROR: "gitee" } });
  assert.equal(r.tag, "v0.18.0-aiti.3");
  assert.ok(r.source.startsWith("Gitee"));
});

test("releaseSources: tag argument switches latest to tags/<tag> on both registries", () => {
  const [gh, ge] = releaseSources({}, "v1.2.3");
  assert.ok(gh.url.endsWith("/releases/tags/v1.2.3"));
  assert.ok(ge.url.endsWith("/releases/tags/v1.2.3"));
  const [ghLatest] = releaseSources({});
  assert.ok(ghLatest.url.endsWith("/releases/latest"));
});

// ---- two-phase update (prefetch -> commit inside the stop window) ----------

function memoryStream() {
  const chunks = [];
  return { chunks, write: (chunk) => chunks.push(String(chunk)), text: () => chunks.join("") };
}

function quietOutput(overrides = {}) {
  return { json: false, log() {}, warn() {}, error() {}, emit() {}, ...overrides };
}

// A minimal archive install: RELEASE.txt, a BUILD_ID and a bin that prints its
// own version (the self-check spawns it).
function makeInstall(root, version, name = `aiti-web-v${version}`) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".next"), { recursive: true });
  fs.writeFileSync(path.join(dir, "RELEASE.txt"), `version=${version}\nbuiltAt=2026-01-01T00:00:00Z\n`);
  fs.writeFileSync(path.join(dir, ".next", "BUILD_ID"), `build-${version}\n`);
  fs.writeFileSync(path.join(dir, "bin", "pi-web.js"), `console.log(${JSON.stringify(version)});\n`);
  return dir;
}

function fakeRelease(tag, size = 1024 * 1024) {
  return {
    source: "GitHub (test)",
    tag,
    assets: [
      { name: `aiti-web-${tag}-universal.tar.xz`, browser_download_url: "https://example/archive", size },
      { name: "checksums.txt", browser_download_url: "https://example/checksums.txt" },
    ],
  };
}

// Extraction is stubbed: the real tar layout is covered by the packaging tests.
function fakeExtract(version) {
  return (_archivePath, destDir) => {
    const app = path.join(destDir, "aiti-web");
    fs.mkdirSync(path.join(app, "bin"), { recursive: true });
    fs.mkdirSync(path.join(app, ".next"), { recursive: true });
    fs.writeFileSync(path.join(app, "RELEASE.txt"), `version=${version}\n`);
    fs.writeFileSync(path.join(app, ".next", "BUILD_ID"), `build-${version}\n`);
    fs.writeFileSync(path.join(app, "bin", "pi-web.js"), `console.log(${JSON.stringify(version)});\n`);
  };
}

function fakeFetchBuffer(checksum = "deadbeef") {
  return async (url) => Buffer.from(url.endsWith("checksums.txt")
    ? `${checksum}  aiti-web-v0.2.0-universal.tar.xz\n`
    : "archive-bytes");
}

function prefetchDeps(patched = {}) {
  return {
    fetchLatestRelease: async () => fakeRelease("v0.2.0"),
    fetchBuffer: fakeFetchBuffer(),
    checksum: () => "deadbeef",
    extract: fakeExtract("0.2.0"),
    out: quietOutput(),
    ...patched,
  };
}

test("prefetchPaths keeps the stage next to the install (same filesystem as the swap target)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-paths-"));
  try {
    const install = makeInstall(root, "0.1.0");
    const paths = prefetchPaths(install);
    assert.equal(paths.installRoot, root);
    assert.equal(paths.stageRoot, path.join(root, ".pi-web-stage"));
    assert.equal(paths.prefetchLockPath, path.join(root, ".pi-web-prefetch.lock"));
    assert.ok(paths.statePath.startsWith(paths.stageRoot));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prefetchArchive stages the release next to the install and reuses it on the second run", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-prefetch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = makeInstall(root, "0.1.0");

  const first = await prefetchArchive({ pkgDir: install, currentVersion: "0.1.0", ...prefetchDeps() });
  assert.equal(first.ok, true);
  assert.equal(first.version, "0.2.0");
  assert.equal(first.reused, false);
  assert.equal(first.checksumVerified, true);
  assert.equal(first.stagedAppDir, path.join(root, ".pi-web-stage", "0.2.0", "aiti-web"));
  assert.equal(readReleaseVersion(first.stagedAppDir), "0.2.0");

  const state = JSON.parse(fs.readFileSync(path.join(root, ".pi-web-stage", "state.json"), "utf8"));
  assert.equal(state.status, "done");
  assert.equal(state.channel, "archive");
  assert.equal(state.fromVersion, "0.1.0");
  assert.equal(state.installDir, install);
  assert.equal(state.stagedAppDir, first.stagedAppDir);
  assert.equal(state.checksumVerified, true);
  // The download work dir must not survive the prefetch.
  assert.equal(fs.readdirSync(path.join(root, ".pi-web-stage")).some((entry) => entry.startsWith(".download-")), false);

  const second = await prefetchArchive({ pkgDir: install, currentVersion: "0.1.0", ...prefetchDeps() });
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(second.durationMs, 0);
});

test("prefetchArchive refuses a target that is not newer and writes no state", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-prefetch-same-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = makeInstall(root, "0.2.0");
  const result = await prefetchArchive({ pkgDir: install, currentVersion: "0.2.0", ...prefetchDeps() });
  assert.equal(result.ok, true);
  assert.equal(result.upToDate, true);
  assert.equal(fs.existsSync(path.join(root, ".pi-web-stage")), false);
});

test("prefetchArchive rejects a checksum mismatch and leaves no reusable stage", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-prefetch-bad-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = makeInstall(root, "0.1.0");
  const result = await prefetchArchive({
    pkgDir: install,
    currentVersion: "0.1.0",
    ...prefetchDeps({ checksum: () => "cafebabe" }),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /sha256 mismatch/);
  assert.equal(fs.existsSync(path.join(root, ".pi-web-stage", "0.2.0")), false);
});

test("commitArchive renames the staged tree in place and keeps the previous install for rollback", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-commit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = makeInstall(root, "0.1.0");
  await prefetchArchive({ pkgDir: install, currentVersion: "0.1.0", ...prefetchDeps() });

  const repoints = [];
  const repoint = (dir, options) => repoints.push({ dir, oldEntry: options.oldEntry });
  const committed = await commitArchive({ pkgDir: install, currentVersion: "0.1.0", repoint, out: quietOutput() });
  assert.equal(committed.ok, true, committed.message);
  assert.equal(committed.method, "rename");
  assert.equal(committed.fromVersion, "0.1.0");
  assert.equal(committed.toVersion, "0.2.0");
  assert.equal(committed.durationMs >= 0, true);
  assert.equal(readReleaseVersion(path.join(root, "aiti-web-v0.2.0")), "0.2.0");
  assert.equal(readReleaseVersion(install), "0.1.0", "the old install must survive as rollback capital");
  assert.deepEqual(repoints, [{ dir: path.join(root, "aiti-web-v0.2.0"), oldEntry: path.join(install, "bin", "pi-web.js") }]);

  const record = JSON.parse(fs.readFileSync(path.join(root, ".pi-web-stage", "rollback.json"), "utf8"));
  assert.equal(record.fromVersion, "0.1.0");
  assert.equal(record.toVersion, "0.2.0");
  assert.equal(record.fromDir, install);
  assert.equal(record.toDir, path.join(root, "aiti-web-v0.2.0"));

  const rolled = rollbackArchive({ pkgDir: path.join(root, "aiti-web-v0.2.0"), repoint, out: quietOutput() });
  assert.equal(rolled.ok, true, rolled.message);
  assert.equal(rolled.toVersion, "0.1.0");
  assert.deepEqual(repoints[1], {
    dir: install,
    oldEntry: path.join(root, "aiti-web-v0.2.0", "bin", "pi-web.js"),
  });
});

test("commitArchive refuses a prefetch staged from another version", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-commit-stale-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = makeInstall(root, "0.1.0");
  await prefetchArchive({ pkgDir: install, currentVersion: "0.1.0", ...prefetchDeps() });

  const committed = await commitArchive({ pkgDir: install, currentVersion: "0.1.1", repoint: () => {}, out: quietOutput() });
  assert.equal(committed.ok, false);
  assert.match(committed.message, /staged from 0\.1\.0/);
  assert.equal(readReleaseVersion(install), "0.1.0");
});

test("describeCommitBlocker rejects missing, foreign and unfinished prefetches", () => {
  assert.match(describeCommitBlocker(null, {}), /no prefetched update/);
  assert.match(describeCommitBlocker({ channel: "archive", status: "running", stagedAppDir: "/x" }, {}), /not ready/);
  assert.match(
    describeCommitBlocker({ channel: "archive", status: "done", stagedAppDir: "/x", installDir: "/a" }, { installDir: "/b" }),
    /staged for \/a/,
  );
  assert.equal(describeCommitBlocker({ channel: "archive", status: "done", stagedAppDir: "/x" }, {}), null);
});

test("cleanPrefetch keeps the newest previous installs and drops staged leftovers", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-clean-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldest = makeInstall(root, "0.1.0");
  const previous = makeInstall(root, "0.1.1");
  const current = makeInstall(root, "0.2.0");
  fs.mkdirSync(path.join(root, ".pi-web-stage", "0.3.0", "aiti-web"), { recursive: true });

  const result = cleanPrefetch({ pkgDir: current, keep: 1, out: quietOutput() });
  assert.deepEqual(result.keptInstalls, [previous]);
  assert.equal(fs.existsSync(previous), true);
  assert.equal(fs.existsSync(current), true);
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.existsSync(path.join(root, ".pi-web-stage", "0.3.0")), false);
});

test("acquirePrefetchLock serializes prefetches without taking the update lock", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-locks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = makeInstall(root, "0.1.0");

  const first = acquirePrefetchLock(install, { pid: 111 });
  assert.equal(first.ok, true);
  assert.equal(first.lockPath, path.join(root, ".pi-web-prefetch.lock"));
  assert.equal(fs.existsSync(path.join(root, ".pi-web-update.lock")), false);

  const second = acquirePrefetchLock(install, { pid: 222, isAlive: () => true });
  assert.equal(second.ok, false);
  assert.equal(second.holder.pid, 111);

  first.release();
  const third = acquirePrefetchLock(install, { pid: 333 });
  assert.equal(third.ok, true);
  third.release();
});

test("resolveUpdateMode rejects conflicting flags and defaults to install", () => {
  assert.equal(resolveUpdateMode({}), "install");
  assert.equal(resolveUpdateMode({ check: true }), "check");
  assert.equal(resolveUpdateMode({ download: true }), "download");
  assert.equal(resolveUpdateMode({ prefetchStatus: true }), "status");
  assert.equal(resolveUpdateMode({ clean: true }), "clean");
  assert.throws(() => resolveUpdateMode({ download: true, commit: true }), /Use only one/);
  assert.throws(() => resolveUpdateMode({ check: true, download: true }), /cannot be combined/);
});

test("createOutput keeps stdout parseable with --json", () => {
  const stdout = memoryStream();
  const stderr = memoryStream();
  const out = createOutput({ json: true, stdout, stderr });
  out.log("progress");
  out.warn("careful");
  out.emit({ ok: true });
  assert.equal(stdout.text(), "{\"ok\":true}\n");
  assert.match(stderr.text(), /progress\ncareful\n/);

  const plainOut = memoryStream();
  const plainErr = memoryStream();
  const plain = createOutput({ json: false, stdout: plainOut, stderr: plainErr });
  plain.log("hello");
  plain.emit({ ok: true });
  assert.equal(plainOut.text(), "hello\n");
  assert.equal(plainErr.text(), "");
});

test("runUpdate --download --json prefetches through the prefetch lock", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-mode-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = makeInstall(root, "0.1.0");
  const stdout = memoryStream();
  const stderr = memoryStream();
  const out = createOutput({ json: true, stdout, stderr });
  const locks = [];

  const code = await runUpdate({
    ...prefetchDeps(),
    pkgDir: install,
    currentVersion: "0.1.0",
    download: true,
    json: true,
    out,
    acquirePrefetchLock: (pkgDir) => {
      const lock = acquirePrefetchLock(pkgDir, { pid: 4242 });
      locks.push(lock);
      return lock;
    },
  });

  assert.equal(code, 0);
  const lines = stdout.text().trim().split("\n");
  assert.equal(lines.length, 1, `stdout must carry exactly one JSON line, got: ${stdout.text()}`);
  const payload = JSON.parse(lines[0]);
  assert.equal(payload.ok, true);
  assert.equal(payload.phase, "download");
  assert.equal(payload.version, "0.2.0");
  assert.equal(payload.reused, false);
  assert.equal(locks.length, 1);
  assert.equal(fs.existsSync(path.join(root, ".pi-web-prefetch.lock")), false, "the lock must be released");
  assert.match(stderr.text(), /Downloading aiti-web-v0\.2\.0-universal\.tar\.xz/);
});

test("runUpdate --download on an npx install explains the supported path", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-mode-npx-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgDir = path.join(root, "_npx", "abc123", "node_modules", "@aiti-ai", "pi-web");
  fs.mkdirSync(pkgDir, { recursive: true });
  const errors = [];
  const code = await runUpdate({
    pkgDir,
    currentVersion: "0.1.0",
    download: true,
    out: { json: false, log() {}, warn() {}, emit() {}, error: (message) => errors.push(message) },
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /npx cache/);
});

// ---- npm channel ---------------------------------------------------------

function makeNpmInstall(root, version) {
  const pkgDir = path.join(root, "node_modules", "@aiti-ai", "pi-web");
  fs.mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, ".next"), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@aiti-ai/pi-web", version }));
  fs.writeFileSync(path.join(pkgDir, ".next", "BUILD_ID"), `build-${version}\n`);
  fs.writeFileSync(path.join(pkgDir, "bin", "pi-web.js"), `console.log(${JSON.stringify(version)});\n`);
  return pkgDir;
}

// Fake npm: `npm view` reports the target, the staging install writes the nested
// tree the real command would produce.
function fakeNpm({ latest = "0.2.0", stageVersion = latest } = {}) {
  const calls = [];
  return {
    calls,
    spawnSync: (command, args) => {
      calls.push([command, ...args]);
      if (args.includes("view")) return { status: 0, stdout: `${latest}\n`, stderr: "" };
      if (args.includes("config")) return { status: 0, stdout: "https://registry.test/\n", stderr: "" };
      // prefetchNpm probes the staged tree with `node <staged>/bin/pi-web.js --version`
      if (args.some((arg) => String(arg).endsWith("pi-web.js"))) return { status: 0, stdout: `${stageVersion}\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    runStreaming: async (command, args, { cwd } = {}) => {
      calls.push([command, ...args]);
      const prefix = args[args.indexOf("--prefix") + 1];
      if (args.includes("--omit=dev")) {
        // dependency hoist pass: materializes the default-hoisted resolution
        // surface at the package root (bare imports from .next resolve there)
        fs.mkdirSync(path.join(prefix, "node_modules", "jiti"), { recursive: true });
        fs.writeFileSync(path.join(prefix, "node_modules", "jiti", "package.json"), JSON.stringify({ version: "2.7.0" }));
        return { code: 0, tail: "added 1 package" };
      }
      const staged = path.join(prefix, "node_modules", "@aiti-ai", "pi-web");
      fs.mkdirSync(path.join(staged, ".next"), { recursive: true });
      fs.mkdirSync(path.join(staged, "bin"), { recursive: true });
      fs.writeFileSync(path.join(staged, "package.json"), JSON.stringify({ version: stageVersion }));
      fs.writeFileSync(path.join(staged, ".next", "BUILD_ID"), "x");
      fs.writeFileSync(path.join(staged, "bin", "pi-web.js"), `console.log(${JSON.stringify(stageVersion)});\n`);
      void cwd;
      return { code: 0, tail: "added 1 package" };
    },
  };
}

test("npmPrefetchArgs keeps the nested layout, the shared cache and the registry", () => {
  const args = npmPrefetchArgs({ spec: "@aiti-ai/pi-web@0.2.0", stagePrefix: "/s", cacheDir: "/c", registry: "https://r/" });
  assert.deepEqual(args.slice(0, 2), ["install", "--prefix"]);
  assert.equal(args[args.indexOf("--install-strategy=nested")], "--install-strategy=nested");
  assert.equal(args[args.indexOf("--cache") + 1], "/c");
  assert.equal(args[args.indexOf("--registry") + 1], "https://r/");
  assert.ok(!args.some((arg) => arg.startsWith("--allow-scripts")));
  assert.equal(args.at(-1), "@aiti-ai/pi-web@0.2.0");
  // Expect the path resolved with the SAME platform semantics npmInstallRoot uses
  // (path.resolve + path.sep): POSIX keeps the literal form, win32 drives it off cwd.
  assert.equal(npmInstallRoot("/prefix/lib/node_modules/@aiti-ai/pi-web"), path.resolve("/prefix/lib"));
  assert.equal(npmInstallRoot("/proj/node_modules/@aiti-ai/pi-web"), path.resolve("/proj"));
});

test("prefetchNpm stages a self-contained nested tree next to the install and reuses it", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-npm-prefetch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgDir = makeNpmInstall(root, "0.1.0");
  const npm = fakeNpm();

  const first = await prefetchNpm({ pkgDir, currentVersion: "0.1.0", spawnSync: npm.spawnSync, runStreaming: npm.runStreaming, out: quietOutput() });
  assert.equal(first.ok, true, first.message);
  assert.equal(first.version, "0.2.0");
  assert.equal(first.installRoot, root);
  assert.equal(first.stagedAppDir, path.join(root, ".pi-web-stage", "npm-0.2.0", "node_modules", "@aiti-ai", "pi-web"));
  assert.equal(readPackageVersion(first.stagedAppDir), "0.2.0");
  // hoist pass: transitive deps (jiti etc.) must surface at the package root —
  // bare imports in the prebuilt .next tree resolve there, and the nested
  // install buries them under their parents
  assert.equal(fs.existsSync(path.join(first.stagedAppDir, "node_modules", "jiti", "package.json")), true, "hoisted resolution surface must exist in the staged tree");
  const state = JSON.parse(fs.readFileSync(path.join(root, ".pi-web-stage", "state.json"), "utf8"));
  assert.equal(state.channel, "npm");
  assert.equal(state.registry, "https://registry.test/");
  assert.equal(state.installStrategy, "nested");

  const second = await prefetchNpm({ pkgDir, currentVersion: "0.1.0", spawnSync: npm.spawnSync, runStreaming: npm.runStreaming, out: quietOutput() });
  assert.equal(second.reused, true);
  assert.equal(second.durationMs, 0);
});

test("commitNpm swaps the staged tree in and rollbackNpm restores the previous one", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-npm-commit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgDir = makeNpmInstall(root, "0.1.0");
  const npm = fakeNpm();
  await prefetchNpm({ pkgDir, currentVersion: "0.1.0", spawnSync: npm.spawnSync, runStreaming: npm.runStreaming, out: quietOutput() });

  const committed = await commitNpm({ pkgDir, currentVersion: "0.1.0", spawnSync: () => ({ status: 0, stdout: "", stderr: "" }), out: quietOutput() });
  assert.equal(committed.ok, true, committed.message);
  assert.equal(committed.method, "rename");
  assert.equal(readPackageVersion(pkgDir), "0.2.0");
  assert.equal(readPackageVersion(committed.backupPath), "0.1.0", "the previous package must survive as rollback capital");

  const rolled = rollbackNpm({ pkgDir, out: quietOutput() });
  assert.equal(rolled.ok, true, rolled.message);
  assert.equal(readPackageVersion(pkgDir), "0.1.0");
});

test("commitNpm refuses a prefetch staged from another version", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-npm-stale-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgDir = makeNpmInstall(root, "0.1.0");
  const npm = fakeNpm();
  await prefetchNpm({ pkgDir, currentVersion: "0.1.0", spawnSync: npm.spawnSync, runStreaming: npm.runStreaming, out: quietOutput() });
  const committed = await commitNpm({ pkgDir, currentVersion: "0.1.1", out: quietOutput() });
  assert.equal(committed.ok, false);
  assert.match(committed.message, /staged from 0\.1\.0/);
  assert.equal(readPackageVersion(pkgDir), "0.1.0");
});

// ---- bun as the owning package manager ------------------------------------

const bunExe = process.platform === "win32" ? "bun.exe" : "bun";

function makeBunHost(root) {
  const bunRoot = path.join(root, ".bun");
  const binDir = path.join(bunRoot, "bin");
  const globalNodeModules = path.join(bunRoot, "install", "global", "node_modules");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(globalNodeModules, { recursive: true });
  fs.writeFileSync(path.join(binDir, bunExe), "");
  return { bunRoot, binDir, globalNodeModules, bun: path.join(binDir, bunExe), env: { PATH: "", HOME: root, BUN_INSTALL: bunRoot } };
}

test("bun globals: BUN_INSTALL relocates the global root and getInstallKind recognises it", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-bun-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = makeBunHost(root);
  const paths = bunGlobalPaths(host.env, () => root);
  assert.equal(paths.nodeModules, host.globalNodeModules);
  assert.equal(paths.binDir, host.binDir);
  assert.equal(getGlobalBunRoot({ env: host.env, homedirFn: () => root }), host.globalNodeModules);

  const pkgDir = path.join(host.globalNodeModules, "@aiti-ai", "pi-web");
  fs.mkdirSync(pkgDir, { recursive: true });
  assert.equal(getInstallKind({ pkgDir, npmRoot: "/usr/lib/node_modules", bunRoot: host.globalNodeModules }), "bun-global");
  assert.equal(getInstallKind({ pkgDir, npmRoot: host.globalNodeModules }), "global", "an npm root still wins for npm installs");
  assert.equal(getInstallKind({ pkgDir, npmRoot: null, bunRoot: null }), "other");
  assert.equal(getInstallKind({ pkgDir: path.join(root, "_npx", "abc", "node_modules", "@aiti-ai", "pi-web"), npmRoot: null, bunRoot: null }), "npx");
  assert.equal(getInstallKind({ pkgDir: path.join(root, "bunx-pi-web", "node_modules", "@aiti-ai", "pi-web"), npmRoot: null, bunRoot: null }), "npx");
});

test("bun install args: --trust before the spec, registry only when given", () => {
  assert.deepEqual(bunInstallArgs("@aiti-ai/pi-web@0.2.0"), ["install", "-g", "--trust", "@aiti-ai/pi-web@0.2.0"]);
  assert.deepEqual(
    bunInstallArgs("@aiti-ai/pi-web@0.2.0", { registry: "https://r/" }),
    ["install", "-g", "--registry", "https://r/", "--trust", "@aiti-ai/pi-web@0.2.0"],
  );
  assert.match(manualCommand("bun"), /^bun install -g/);
  assert.match(manualCommand("npm"), /^npm install -g/);
});

test("resolvePackageManager: a bun global install is owned by bun, a project install by npm", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-bun-manager-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = makeBunHost(root);
  const bunPkg = path.join(host.globalNodeModules, "@aiti-ai", "pi-web");
  fs.mkdirSync(bunPkg, { recursive: true });
  assert.equal(resolvePackageManager({ pkgDir: bunPkg, env: host.env, platform: process.platform }), "bun");

  const projectPkg = path.join(root, "project", "node_modules", "@aiti-ai", "pi-web");
  fs.mkdirSync(projectPkg, { recursive: true });
  assert.equal(resolvePackageManager({ pkgDir: projectPkg, env: host.env, platform: process.platform }), "npm");
});

test("git channel defaults fall back to bun when npm is unavailable", () => {
  assert.equal(defaultInstallCommand({ hasNpm: true, hasBun: true }), DEFAULT_INSTALL_CMD);
  assert.equal(defaultBuildCommand({ hasNpm: true, hasBun: true }), "npm run build");
  assert.equal(defaultInstallCommand({ hasNpm: false, hasBun: true }), "bun install");
  assert.equal(defaultBuildCommand({ hasNpm: false, hasBun: true }), "bun run build");
  assert.equal(defaultInstallCommand({ hasNpm: false, hasBun: false }), DEFAULT_INSTALL_CMD, "no toolchain keeps the npm default and its error");
});

test("registryFromConfigFiles: .npmrc first (project, then home), then bunfig.toml", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-registry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const cwd = path.join(root, "proj");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const env = { HOME: home, USERPROFILE: home };
  const read = () => registryFromConfigFiles({ env, cwd, homedirFn: () => home });
  assert.equal(read(), null);
  fs.writeFileSync(path.join(home, ".bunfig.toml"), "[install]\nregistry = \"https://bun.test/\"\n");
  assert.equal(read(), "https://bun.test/");
  fs.writeFileSync(path.join(home, ".npmrc"), "registry=https://npm.test/\n");
  assert.equal(read(), "https://npm.test/", ".npmrc wins over bunfig");
  fs.writeFileSync(path.join(cwd, ".npmrc"), "registry=https://project.test/\n");
  assert.equal(read(), "https://project.test/", "the project .npmrc wins over the home one");
});

test("resolveNpmTarget falls back to the registry JSON when npm view fails (bun-only host)", async () => {
  const seen = [];
  const version = await resolveNpmTarget({
    registry: "https://registry.test/",
    spawnSync: () => ({ status: 1, stdout: "", stderr: "npm: command not found" }),
    fetchImpl: async (url) => {
      seen.push(url);
      return { ok: true, json: async () => ({ version: "0.3.0-aiti.1" }) };
    },
  });
  assert.equal(version, "0.3.0-aiti.1");
  assert.deepEqual(seen, ["https://registry.test/@aiti-ai%2Fpi-web/latest"]);
});

test("prefetchNpm on a bun host stages through bun, then hoists at the package root", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-bun-prefetch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = makeBunHost(root);
  const pkgDir = makeNpmInstall(root, "0.1.0");
  const stagePrefix = path.join(root, ".pi-web-stage", "bun-0.2.0");
  const stagedAppDir = path.join(stagePrefix, "node_modules", "@aiti-ai", "pi-web");
  const calls = [];
  const runStreaming = async (command, args, options = {}) => {
    calls.push({ command, args, env: options.env });
    if (args[0] === "install" && args.includes("--cwd")) {
      const cwd = args[args.indexOf("--cwd") + 1];
      if (path.resolve(cwd) === path.resolve(stagePrefix)) {
        fs.mkdirSync(path.join(stagedAppDir, ".next"), { recursive: true });
        fs.mkdirSync(path.join(stagedAppDir, "bin"), { recursive: true });
        fs.writeFileSync(path.join(stagedAppDir, "package.json"), JSON.stringify({ version: "0.2.0" }));
        fs.writeFileSync(path.join(stagedAppDir, ".next", "BUILD_ID"), "x");
        fs.writeFileSync(path.join(stagedAppDir, "bin", "pi-web.js"), "console.log('0.2.0');\n");
      } else {
        fs.mkdirSync(path.join(cwd, "node_modules", "jiti"), { recursive: true });
      }
    }
    return { code: 0, tail: "" };
  };
  const result = await prefetchNpm({
    pkgDir,
    currentVersion: "0.1.0",
    to: "0.2.0",
    registry: "https://registry.test/",
    manager: "bun",
    env: host.env,
    runStreaming,
    spawnSync: (command, args) => (args.some((arg) => String(arg).endsWith("pi-web.js"))
      ? { status: 0, stdout: "0.2.0\n" }
      : { status: 0, stdout: "" }),
    out: quietOutput(),
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.installManager, "bun");
  assert.equal(result.installStrategy, "hoisted");
  assert.equal(calls[0].command, host.bun);
  assert.deepEqual(calls[0].args, ["install", "--cwd", stagePrefix, "--registry", "https://registry.test/"]);
  assert.equal(calls[0].env.BUN_INSTALL_CACHE_DIR, path.join(root, ".pi-web-stage", "npm-cache"));
  assert.deepEqual(calls[1].args, ["install", "--cwd", stagedAppDir, "--production", "--registry", "https://registry.test/"]);
  assert.equal(fs.existsSync(path.join(stagedAppDir, "node_modules", "jiti")), true, "the hoist pass must run at the package root");
  const state = JSON.parse(fs.readFileSync(path.join(root, ".pi-web-stage", "state.json"), "utf8"));
  assert.equal(state.installManager, "bun");
});

test("runNpmInstall on a bun global install runs bun install -g --trust", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-bun-install-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = makeBunHost(root);
  const calls = [];
  const code = await runNpmInstall("0.2.0", {
    manager: "bun",
    env: host.env,
    platform: process.platform,
    spawnChild: (command, args) => {
      calls.push([command, ...args]);
      return {
        stdout: null,
        stderr: null,
        on(event, handler) {
          if (event === "close") setImmediate(() => handler(0));
          return this;
        },
      };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [[host.bun, "install", "-g", "--trust", "@aiti-ai/pi-web@0.2.0"]]);
});

test("runUpdate updates a bun global install through bun", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-bun-update-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = makeBunHost(root);
  const pkgDir = path.join(host.globalNodeModules, "@aiti-ai", "pi-web");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@aiti-ai/pi-web", version: "0.1.0" }));
  const seen = [];
  const code = await runUpdate({
    pkgDir,
    currentVersion: "0.1.0",
    fetchLatest: async () => "0.2.0",
    runningForInstall: async () => [],
    getNpmRoot: () => null,
    getBunRoot: () => host.globalNodeModules,
    install: async (version, options) => {
      seen.push([version, options]);
      fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@aiti-ai/pi-web", version }));
      return 0;
    },
    findHolders: () => [],
    platform: "linux",
    cwd: root,
    log: () => {},
    error: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(seen, [["0.2.0", { manager: "bun" }]]);
});

// ---- git checkout channel -----------------------------------------------

// Fake git decision: `refs.head`/`refs.target` drive the plan, `files` is what
// the target commit changes, `untracked` are local untracked paths.
function fakeGitResult({ head = "aaaa111", target = "bbbb222", ahead = 0, behind = 1, dirty = "", untracked = [], changed = ["app/page.tsx"], version = "0.2.0" } = {}) {
  return (args) => {
    const joined = args.join(" ");
    if (joined.startsWith("fetch")) return { code: 0, stdout: "", stderr: "" };
    if (joined.startsWith("status")) return { code: 0, stdout: dirty, stderr: "" };
    if (joined.startsWith("rev-list")) return { code: 0, stdout: `${ahead}\t${behind}\n`, stderr: "" };
    if (joined.startsWith("rev-parse HEAD")) return { code: 0, stdout: head, stderr: "" };
    if (args[0] === "rev-parse") return { code: 0, stdout: target, stderr: "" };
    if (joined.startsWith("show")) return { code: 0, stdout: JSON.stringify({ version }), stderr: "" };
    if (joined.startsWith("diff")) return { code: 0, stdout: changed.join("\n"), stderr: "" };
    if (joined.startsWith("ls-files")) return { code: 0, stdout: untracked.join("\n"), stderr: "" };
    if (joined.startsWith("merge")) return { code: 0, stdout: "Fast-forward", stderr: "" };
    if (joined.startsWith("reset")) return { code: 0, stdout: "HEAD is now", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

// spawnSync-shaped adapter for commitGit/rollbackGit, which call runGitSync.
function gitSpawn(options) {
  const decide = fakeGitResult(options);
  return (_command, args) => {
    const result = decide(args);
    return { status: result.code, stdout: result.stdout, stderr: result.stderr };
  };
}

// planGitUpdate takes an argv-only git injection point.
function gitArgs(options) {
  const decide = fakeGitResult(options);
  return (args) => decide(args);
}

function gitRepoFixture(version = "0.1.0") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-git-"));
  const repo = path.join(root, "aiti-ai");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "bin"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".next"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "@aiti-ai/pi-web", version }));
  fs.writeFileSync(path.join(repo, ".next", "BUILD_ID"), "current");
  fs.writeFileSync(path.join(repo, "bin", "pi-web.js"), `console.log(${JSON.stringify(version)});\n`);
  fs.mkdirSync(path.join(repo, "node_modules", "a"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "a", "index.js"), "// current\n");
  return { root, repo };
}

// A staged build the commit step can swap in.
function makeStagedBuild(repo, version = "0.2.0", commit = "bbbb222") {
  const staged = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), `git-${commit.slice(0, 12)}`, "src");
  fs.mkdirSync(path.join(staged, "node_modules", "a"), { recursive: true });
  fs.mkdirSync(path.join(staged, ".next"), { recursive: true });
  fs.writeFileSync(path.join(staged, "node_modules", "a", "index.js"), "// new\n");
  fs.writeFileSync(path.join(staged, ".next", "BUILD_ID"), `build-${version}\n`);
  fs.writeFileSync(path.join(staged, "package.json"), JSON.stringify({ version }));
  return staged;
}

test("planGitUpdate: clean+behind is upgradable; dirty, ahead, collisions and up-to-date are not", () => {
  const { repo } = gitRepoFixture();
  const run = (options) => planGitUpdate({ repo, fetch: false, git: gitArgs(options) });
  const ok = run({});
  assert.equal(ok.ok, true);
  assert.equal(ok.behind, 1);
  assert.equal(ok.toCommit, "bbbb222");
  assert.equal(ok.toVersion, "0.2.0");

  assert.match(run({ dirty: " M app/page.tsx\n" }).message, /uncommitted changes/);
  assert.match(run({ ahead: 2, behind: 0 }).message, /2 commit\(s\) not on/);
  assert.equal(run({ behind: 0 }).upToDate, true);
  assert.match(run({ changed: ["a.ts"], untracked: ["a.ts"] }).message, /untracked file\(s\)/);
});

test("commitGit fast-forwards then swaps node_modules and .next; rollbackGit restores both", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staged = makeStagedBuild(repo);
  const statePath = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1,
    channel: "git",
    status: "done",
    version: "0.2.0",
    fromVersion: "0.1.0",
    installDir: repo,
    ref: "origin/main",
    fromCommit: "aaaa111",
    toCommit: "bbbb222",
    stagedSrc: staged,
    buildCmd: "npm run build",
  }));
  const calls = [];
  const spawn = (command, args) => {
    calls.push(args.join(" "));
    return gitSpawn({ behind: 0, head: "aaaa111" })(command, args);
  };
  const committed = await commitGit({ pkgDir: repo, currentVersion: "0.1.0", spawnSync: spawn, out: quietOutput() });
  assert.equal(committed.ok, true, committed.message);
  assert.ok(calls.some((call) => call === "merge --ff-only bbbb222"), `merge must be issued: ${calls.join(" | ")}`);
  assert.equal(fs.readFileSync(path.join(repo, ".next", "BUILD_ID"), "utf8").trim(), "build-0.2.0");
  assert.equal(fs.readFileSync(path.join(repo, "node_modules", "a", "index.js"), "utf8").trim(), "// new");
  assert.equal(fs.existsSync(committed.backupPath), true);

  const rolled = rollbackGit({ pkgDir: repo, spawnSync: gitSpawn({ behind: 0, head: "bbbb222" }), out: quietOutput() });
  assert.equal(rolled.ok, true, rolled.message);
  assert.equal(fs.readFileSync(path.join(repo, ".next", "BUILD_ID"), "utf8").trim(), "current");
  assert.equal(fs.readFileSync(path.join(repo, "node_modules", "a", "index.js"), "utf8").trim(), "// current");
});

test("runningForInstall only blocks processes that point into this install", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-guard-"));
  try {
    const install = path.join(root, "node_modules", "@aiti-ai", "pi-web");
    fs.mkdirSync(install, { recursive: true });
    const records = [{ pid: 111, port: 20341 }, { pid: 222, port: 20399 }, { pid: 333, port: 1 }];
    const readFile = (file) => {
      if (file.includes("111")) return ["node", "/other/install/bin/pi-web.js", "--port", "20341", ""].join("\0");
      if (file.includes("222")) return `node\0${install}/bin/pi-web.js\0`;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    const readlink = (file) => {
      if (file.includes("111")) return "/other/install";
      if (file.includes("222")) return root;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    // 111: another install on this host; 222: ours; 333: alive but unreadable (blocked on the safe side).
    // The platform is pinned explicitly so the /proc-inspection semantics and the
    // win32 command-line semantics are both exercised on every host.
    const isAlive = (pid) => pid !== 444;
    const kept = await runningForInstall(async () => [...records, { pid: 444, port: 20398 }], install, { platform: "linux", isAlive, readFile, readlink });
    assert.deepEqual(kept.map((record) => record.pid), [222, 333], "a dead process (444) holds nothing; 333 is alive but uninspectable");
    // win32: the command line is read through CIM; a record whose process cannot be
    // inspected (333) still blocks - the update guard stays safe when in doubt.
    const spawnSync = (command, args) => {
      const pid = Number(String(args.join(" ")).match(/ProcessId=(\d+)/)?.[1]);
      if (pid === 111) return { stdout: "node C:\\other\\install\\bin\\pi-web.js --port 20341" };
      if (pid === 222) return { stdout: `node ${install}\\bin\\pi-web.js` };
      return { stdout: "" };
    };
    const winKept = await runningForInstall(async () => records, install, { platform: "win32", isAlive, readFile, readlink, spawnSync });
    assert.deepEqual(winKept.map((record) => record.pid), [222, 333]);
    // A record that names its install is scoped without asking the OS.
    const named = [
      { pid: 445, port: 20397, installDir: install },
      { pid: 446, port: 20396, installDir: path.join(root, "other-install") },
    ];
    const namedKept = await runningForInstall(async () => named, install, {
      platform: "win32",
      isAlive: () => { throw new Error("installDir must be decided by path alone"); },
      spawnSync: () => { throw new Error("installDir must be decided by path alone"); },
    });
    assert.deepEqual(namedKept.map((record) => record.pid), [445]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prefetchHandlerOptions maps the CLI --build flag onto buildCmd", () => {
  assert.equal(prefetchHandlerOptions({ build: "node custom-build.mjs" }).buildCmd, "node custom-build.mjs");
  assert.equal(prefetchHandlerOptions({ buildCmd: "npm run build:custom", build: "cli" }).buildCmd, "npm run build:custom");
  assert.equal(prefetchHandlerOptions({}).buildCmd, undefined);
});

test("buildEnvironment keeps the toolchain and drops dev-server env", () => {
  const env = buildEnvironment({
    env: {
      PATH: "/usr/bin",
      HOME: "/home/x",
      PI_WEB_DEV_DIST: "1",
      PI_WEB_DIST_DIR: ".next-dev",
      PI_WEB_BASE_PATH: "/dev",
      TURBOPACK: "1",
      NODE_ENV: "development",
    },
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/home/x");
  assert.equal(env.PI_WEB_DEV_DIST, undefined);
  assert.equal(env.PI_WEB_DIST_DIR, undefined);
  assert.equal(env.PI_WEB_BASE_PATH, undefined);
  assert.equal(env.TURBOPACK, undefined);
  assert.equal(env.NODE_OPTIONS, "--max-old-space-size=8192");
  assert.deepEqual(buildCommand(undefined), { command: "npm", args: ["run", "build"], spec: "npm run build" });
  assert.deepEqual(buildCommand("node node_modules/next/dist/bin/next build --turbopack").args, ["node_modules/next/dist/bin/next", "build", "--turbopack"]);
});

test("isParsableAppVersion: local build tags outside the release scheme are detected", () => {
  // The release scheme is X.Y.Z or X.Y.Z-aiti.N. A locally built tag (e.g. a
  // drill build) does not parse, and every newer-release comparison against it
  // answers "no" — the prefetch used to report "up to date" and trap the host.
  assert.equal(isParsableAppVersion("0.20.0-aiti.1"), true);
  assert.equal(isParsableAppVersion("0.19.9"), true);
  assert.equal(isParsableAppVersion("0.19.9-uptest.1"), false);
  assert.equal(isParsableAppVersion("0.19.9-beta"), false);
  assert.equal(isParsableAppVersion("garbage"), false);
});

test("prefetchNpm refuses to claim 'up to date' for an unparsable local version", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-unparsable-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgDir = makeNpmInstall(root, "0.19.9-uptest.1");
  const lines = [];
  const out = createOutput({ log: (s) => lines.push(String(s)), json: false });
  const result = await prefetchNpm({
    pkgDir, currentVersion: "0.19.9-uptest.1", to: "0.20.0-aiti.1", registry: "https://r/",
    out, spawnSync: () => ({ status: 0, stdout: "0.20.0-aiti.1\n", stderr: "" }),
    resolveNpmTarget: async () => "0.20.0-aiti.1",
  });
  assert.equal(result.ok, false, "must not report success for an uncomparable version");
  assert.equal(result.code, "version-unparsable");
  assert.match(result.message, /0\.19\.9-uptest\.1/);
  assert.ok(!lines.join("\n").includes("up to date"), "must not claim up to date");
});

// ---- git channel build spec: --install-cmd / --dist-dir / --build-env --------

test("parseBuildEnv：只收构建型前缀，格式错误/注入型变量拒收", () => {
  assert.deepEqual(parseBuildEnv(undefined), {});
  assert.deepEqual(parseBuildEnv(""), {});
  assert.deepEqual(
    parseBuildEnv("PI_WEB_BASE_PATH=/win, PI_WEB_BUILD_BASEPATH=1,NODE_ENV=production"),
    { PI_WEB_BASE_PATH: "/win", PI_WEB_BUILD_BASEPATH: "1", NODE_ENV: "production" },
  );
  assert.deepEqual(parseBuildEnv("NEXT_TELEMETRY_DISABLED=1,TURBOPACK=1,BUN_INSTALL_CACHE_DIR=/tmp/c"), {
    NEXT_TELEMETRY_DISABLED: "1", TURBOPACK: "1", BUN_INSTALL_CACHE_DIR: "/tmp/c",
  });
  assert.throws(() => parseBuildEnv("PATH=/evil"), /not allowed/);
  assert.throws(() => parseBuildEnv("LD_PRELOAD=/evil.so"), /not allowed/);
  assert.throws(() => parseBuildEnv("NOEQUALS"), /not KEY=VALUE/);
  assert.throws(() => parseBuildEnv("1BAD=1"), /not a valid environment name/);
  assert.throws(() => parseBuildEnv("PI_WEB_A=a\nb"), /newline/);
});

test("distDirOf：默认 .next，绝对路径/穿越路径回退", () => {
  assert.equal(DEFAULT_DIST_DIR, ".next");
  assert.equal(distDirOf({}), ".next");
  assert.equal(distDirOf({ distDir: ".next-prod" }), ".next-prod");
  assert.equal(distDirOf({ distDir: "build/out" }), "build/out");
  assert.equal(distDirOf({ distDir: "/abs/path" }), ".next");
  assert.equal(distDirOf({ distDir: "../escape" }), ".next");
});

test("prefetchGit：--install-cmd/--build/--dist-dir/--build-env 进入暂存构建并落盘", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spawn = (command, args) => {
    if (String(args[0] ?? "").endsWith("pi-web.js")) return { status: 0, stdout: "0.2.0\n", stderr: "" };
    return gitSpawn({ head: "aaaa111" })(command, args);
  };
  const runs = [];
  const result = await prefetchGit({
    pkgDir: repo,
    currentVersion: "0.1.0",
    ref: "origin/main",
    installCmd: `${process.execPath} install --frozen-lockfile`,
    buildCmd: `${process.execPath} run build:turbopack`,
    distDir: ".next-prod",
    buildEnv: "PI_WEB_BASE_PATH=/win,PI_WEB_BUILD_BASEPATH=1",
    spawnSync: spawn,
    extract: async (_repo, _commit, destDir) => {
      fs.mkdirSync(path.join(destDir, "node_modules", "a"), { recursive: true });
      fs.writeFileSync(path.join(destDir, "node_modules", "a", "index.js"), "// new\n");
      fs.mkdirSync(path.join(destDir, ".next-prod"), { recursive: true });
      fs.writeFileSync(path.join(destDir, ".next-prod", "BUILD_ID"), "build-0.2.0\n");
      fs.writeFileSync(path.join(destDir, "package.json"), JSON.stringify({ version: "0.2.0" }));
      fs.mkdirSync(path.join(destDir, "bin"), { recursive: true });
      fs.writeFileSync(path.join(destDir, "bin", "pi-web.js"), "// staged\n");
      return { ok: true };
    },
    runStreaming: async (command, args, options) => {
      runs.push({ command, args, env: options.env });
      return { code: 0, tail: "" };
    },
    smokeFn: async ({ env }) => { runs.push({ smoke: true, env }); return { ok: true, port: 4567 }; },
    out: quietOutput(),
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.distDir, ".next-prod");
  assert.equal(result.installCmd, `${process.execPath} install --frozen-lockfile`);

  const install = runs.find((r) => r.command === process.execPath && r.args?.[0] === "install");
  assert.ok(install, `the explicit install command must run: ${JSON.stringify(runs.map((r) => r.command))}`);
  assert.deepEqual(install.args, ["install", "--frozen-lockfile"]);
  assert.equal(install.env.PI_WEB_BASE_PATH, "/win", "build env reaches the install");
  const build = runs.find((r) => r.command === process.execPath && r.args?.[0] === "run");
  assert.deepEqual(build.args, ["run", "build:turbopack"]);
  assert.equal(build.env.PI_WEB_BUILD_BASEPATH, "1", "build env reaches the build");
  const smoke = runs.find((r) => r.smoke);
  assert.equal(smoke.env.PI_WEB_BASE_PATH, "/win", "the smoke boot sees the same basePath");

  const statePath = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(state.distDir, ".next-prod");
  assert.equal(state.installCmd, `${process.execPath} install --frozen-lockfile`);
  assert.equal(state.buildCmd, `${process.execPath} run build:turbopack`);
  assert.equal(state.buildEnvExtra.PI_WEB_BASE_PATH, "/win");
});

test("prefetchGit：dist 目录不匹配时不再误报通过（.next-prod 主机）", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spawn = (command, args) => {
    if (String(args[0] ?? "").endsWith("pi-web.js")) return { status: 0, stdout: "0.2.0\n", stderr: "" };
    return gitSpawn({ head: "aaaa111" })(command, args);
  };
  const result = await prefetchGit({
    pkgDir: repo,
    currentVersion: "0.1.0",
    installCmd: "true",
    buildCmd: "true",
    distDir: ".next-prod",
    spawnSync: spawn,
    extract: async (_repo, _commit, destDir) => {
      fs.mkdirSync(path.join(destDir, "node_modules"), { recursive: true });
      fs.mkdirSync(path.join(destDir, ".next"), { recursive: true });
      fs.writeFileSync(path.join(destDir, ".next", "BUILD_ID"), "wrong-dir\n");
      fs.writeFileSync(path.join(destDir, "package.json"), JSON.stringify({ version: "0.2.0" }));
      return { ok: true };
    },
    runStreaming: async () => ({ code: 0, tail: "" }),
    smokeFn: async () => ({ ok: true, port: 4567 }),
    out: quietOutput(),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /no \.next-prod\/BUILD_ID/);
});

test("commitGit/rollbackGit：按 state.distDir 换树（.next-prod 不被漏掉）", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, ".next-prod"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".next-prod", "BUILD_ID"), "current-prod\n");
  const staged = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "git-bbbb222", "src");
  fs.mkdirSync(path.join(staged, "node_modules", "a"), { recursive: true });
  fs.mkdirSync(path.join(staged, ".next-prod"), { recursive: true });
  fs.writeFileSync(path.join(staged, ".next-prod", "BUILD_ID"), "build-0.2.0\n");
  fs.writeFileSync(path.join(staged, "package.json"), JSON.stringify({ version: "0.2.0" }));
  const statePath = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1,
    channel: "git",
    status: "done",
    version: "0.2.0",
    fromVersion: "0.1.0",
    installDir: repo,
    ref: "v0.2.0",
    fromCommit: "aaaa111",
    toCommit: "bbbb222",
    stagedSrc: staged,
    buildCmd: "bun run build",
    distDir: ".next-prod",
  }));
  const spawn = (command, args) => gitSpawn({ behind: 0, head: "aaaa111" })(command, args);
  const committed = await commitGit({ pkgDir: repo, currentVersion: "0.1.0", spawnSync: spawn, out: quietOutput() });
  assert.equal(committed.ok, true, committed.message);
  assert.equal(fs.readFileSync(path.join(repo, ".next-prod", "BUILD_ID"), "utf8").trim(), "build-0.2.0");
  assert.equal(fs.readFileSync(path.join(repo, ".next", "BUILD_ID"), "utf8").trim(), "current", "the untouched .next is left alone");

  const rolled = rollbackGit({ pkgDir: repo, spawnSync: gitSpawn({ behind: 0, head: "bbbb222" }), out: quietOutput() });
  assert.equal(rolled.ok, true, rolled.message);
  assert.equal(fs.readFileSync(path.join(repo, ".next-prod", "BUILD_ID"), "utf8").trim(), "current-prod");
});

// ---- M2: the pre-update backup branch + pin commits on a detached HEAD ----

function gitRecorder(options) {
  const decide = fakeGitResult(options);
  const calls = [];
  const spawn = (_command, args) => {
    calls.push(args.join(" "));
    const result = decide(args);
    return { status: result.code, stdout: result.stdout, stderr: result.stderr };
  };
  return { spawn, calls };
}

test("createBackupBranch：在动 HEAD 之前把旧提交留成分支；重名自动加后缀", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // A free ref name (for-each-ref prints nothing) is created directly.
  const first = gitRecorder({});
  const created = createBackupBranch({ repo, commit: "aaaa111", version: "0.1.0", spawnSync: first.spawn });
  assert.equal(created.ok, true, created.message);
  assert.match(created.name, /^update-backup\/.+Z-0\.1\.0$/);
  assert.ok(first.calls.some((call) => call.startsWith(`branch ${created.name} aaaa111`)), first.calls.join(" | "));

  // A taken name falls through to the numeric suffixes.
  const taken = [];
  const second = (command, args) => {
    taken.push(args.join(" "));
    if (args[0] === "for-each-ref") return { status: 0, stdout: args[2] === `refs/heads/${created.name}` ? `refs/heads/${created.name}\n` : "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const next = createBackupBranch({ repo, commit: "aaaa111", version: "0.1.0", spawnSync: second });
  assert.equal(next.ok, true, next.message);
  assert.equal(next.name, `${created.name}-2`);
  assert.ok(taken.some((call) => call.startsWith(`branch ${created.name}-2 aaaa111`)));

  // Refuse when there is no concrete commit to point at (never guess HEAD).
  const bogus = createBackupBranch({ repo, commit: "HEAD", version: "0.1.0", spawnSync: first.spawn });
  assert.equal(bogus.ok, false);
  assert.match(bogus.message, /unknown commit/);
});

test("commitGit：游离 HEAD 自动走 pin（checkout --detach），并留下 update-backup 分支", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staged = makeStagedBuild(repo);
  const statePath = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1, channel: "git", status: "done", version: "0.2.0", fromVersion: "0.1.0",
    installDir: repo, ref: "v0.2.0", fromCommit: "aaaa111", toCommit: "bbbb222", stagedSrc: staged,
    buildCmd: "npm run build",
  }));
  const { spawn, calls } = gitRecorder({ behind: 0, head: "aaaa111" });
  // fakeGit: rev-parse --abbrev-ref HEAD → "HEAD" means detached
  const detachedSpawn = (command, args) => {
    if (args.join(" ") === "rev-parse --abbrev-ref HEAD") { calls.push("rev-parse --abbrev-ref HEAD"); return { status: 0, stdout: "HEAD", stderr: "" }; }
    return spawn(command, args);
  };
  const committed = await commitGit({ pkgDir: repo, currentVersion: "0.1.0", spawnSync: detachedSpawn, out: quietOutput() });
  assert.equal(committed.ok, true, committed.message);
  assert.equal(committed.method, "checkout-detach+swap");
  assert.match(committed.backupBranch, /^update-backup\//);
  assert.ok(calls.some((call) => call === `branch ${committed.backupBranch} aaaa111`), "the old commit is parked before HEAD moves");
  assert.ok(calls.some((call) => call === "checkout --detach bbbb222"), `pin mode must detach: ${calls.join(" | ")}`);
  assert.equal(calls.some((call) => call.startsWith("merge --ff-only")), false, "pin mode must not merge");

  const rolled = rollbackGit({ pkgDir: repo, spawnSync: gitSpawn({ behind: 0, head: "bbbb222" }), out: quietOutput() });
  assert.equal(rolled.ok, true, rolled.message);
  assert.equal(rolled.backupBranch, committed.backupBranch, "the rollback keeps pointing at the parked branch");
});

test("commitGit：分支上的 ff 也会留留存分支（所有 git 场景都留）", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staged = makeStagedBuild(repo);
  const statePath = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1, channel: "git", status: "done", version: "0.2.0", fromVersion: "0.1.0",
    installDir: repo, ref: "origin/main", fromCommit: "aaaa111", toCommit: "bbbb222", stagedSrc: staged,
    buildCmd: "npm run build",
  }));
  const { spawn, calls } = gitRecorder({ behind: 0, head: "aaaa111" });
  const branchSpawn = (command, args) => {
    if (args.join(" ") === "rev-parse --abbrev-ref HEAD") { calls.push("rev-parse --abbrev-ref HEAD"); return { status: 0, stdout: "main", stderr: "" }; }
    return spawn(command, args);
  };
  const committed = await commitGit({ pkgDir: repo, currentVersion: "0.1.0", spawnSync: branchSpawn, out: quietOutput() });
  assert.equal(committed.ok, true, committed.message);
  assert.equal(committed.method, "ff-merge+swap");
  assert.match(committed.backupBranch, /^update-backup\//);
  assert.ok(calls.some((call) => call === `branch ${committed.backupBranch} aaaa111`));
  assert.ok(calls.some((call) => call === "merge --ff-only bbbb222"));
});

test("commitGit：建不出留存分支就拒绝移动 HEAD（安全优先）", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staged = makeStagedBuild(repo);
  const statePath = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1, channel: "git", status: "done", version: "0.2.0", fromVersion: "0.1.0",
    installDir: repo, fromCommit: "aaaa111", toCommit: "bbbb222", stagedSrc: staged, buildCmd: "npm run build",
  }));
  const spawn = (command, args) => {
    const joined = args.join(" ");
    if (joined.startsWith("branch ")) return { status: 128, stdout: "", stderr: "fatal: cannot lock ref" };
    if (joined === "rev-parse --abbrev-ref HEAD") return { status: 0, stdout: "main", stderr: "" };
    return gitSpawn({ behind: 0, head: "aaaa111" })(command, args);
  };
  const committed = await commitGit({ pkgDir: repo, currentVersion: "0.1.0", spawnSync: spawn, out: quietOutput() });
  assert.equal(committed.ok, false);
  assert.equal(committed.code, "backup");
  assert.match(committed.message, /without a backup branch/);
  assert.equal(fs.readFileSync(path.join(repo, ".next", "BUILD_ID"), "utf8").trim(), "current", "nothing swapped");
});

test("normalizeUpdateMode：只接受 auto/ff/pin", () => {
  assert.equal(normalizeUpdateMode(undefined), "auto");
  assert.equal(normalizeUpdateMode("FF"), "ff");
  assert.equal(normalizeUpdateMode(" pin "), "pin");
  assert.throws(() => normalizeUpdateMode("ffo"), /must be one of/);
});

test("runCommand('update') forwards every parsed flag (the git build spec must not be dropped)", async () => {
  const { buildUpdateRunOptions } = await import("./pi-web-commands.js");
  const { parseCommandLine } = await import("./pi-web-options.js");
  const parsed = parseCommandLine([
    "update", "--download",
    "--install-cmd", "bun install",
    "--build", "next build --turbopack",
    "--dist-dir", ".next-prod",
    "--build-env", "PI_WEB_BASE_PATH=/win",
    "--mode", "pin",
    "--ref", "origin/main",
  ]);
  const forwarded = buildUpdateRunOptions(parsed, { pkgDir: "/repo", log() {}, error() {} });
  assert.equal(forwarded.installCmd, "bun install");
  assert.equal(forwarded.build, "next build --turbopack");
  assert.equal(forwarded.distDir, ".next-prod");
  assert.equal(forwarded.buildEnv, "PI_WEB_BASE_PATH=/win");
  assert.equal(forwarded.mode, "pin");
  assert.equal(forwarded.ref, "origin/main");
});

test("resolveCommandPath：显式命令走 PATH + 用户工具链目录（服务进程 PATH 很窄）", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "usr-bin");
  const bunDir = path.join(root, ".bun", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(bunDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "pnpm"), "");
  fs.writeFileSync(path.join(bunDir, "bun"), "");

  // PATH-only tool resolves; the user toolchain dir is not on PATH but still found
  assert.equal(resolveCommandPath("pnpm", { env: { PATH: binDir }, platform: "linux" }), path.join(binDir, "pnpm"));
  assert.equal(resolveCommandPath("bun", { env: { PATH: binDir, HOME: root }, platform: "linux" }), path.join(bunDir, "bun"));
  // absolute / relative commands are left to the caller
  assert.equal(resolveCommandPath("/opt/tool/bin/x", { env: {} }), "/opt/tool/bin/x");
  assert.equal(resolveCommandPath("C:\\tools\\x.exe", { env: {}, platform: "win32" }), "C:\\tools\\x.exe");
  assert.equal(resolveCommandPath("nope-not-here", { env: { PATH: binDir }, platform: "linux" }), null);
  // Windows: PATHEXT-style order within a directory: a real .exe first, then
  // the .cmd/.bat shims npm and friends put on PATH (spawned via cmd.exe).
  fs.writeFileSync(path.join(binDir, "bun.cmd"), "");
  assert.equal(resolveCommandPath("bun", { env: { PATH: binDir }, platform: "win32" }), path.join(binDir, "bun.cmd"));
  fs.writeFileSync(path.join(binDir, "bun.exe"), "");
  assert.equal(resolveCommandPath("bun", { env: { PATH: binDir }, platform: "win32" }), path.join(binDir, "bun.exe"));
});

test("toSpawnInvocation: a Windows .cmd/.bat shim is wrapped in cmd.exe, everything else is untouched", () => {
  const plain = toSpawnInvocation("node", ["--version"]);
  assert.equal(plain.command, "node");
  assert.deepEqual(plain.args, ["--version"]);
  assert.deepEqual(plain.options, {});

  const shim = "C:\\Users\\me\\AppData\\Roaming\\npm\\bun.cmd";
  const wrapped = toSpawnInvocation(shim, ["install", "-g", "--trust", "@aiti-ai/pi-web@1.2.3"], { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } });
  assert.equal(wrapped.command, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(wrapped.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(wrapped.args[3], `""${shim}" install -g --trust @aiti-ai/pi-web@1.2.3"`);
  assert.deepEqual(wrapped.options, { windowsVerbatimArguments: true });

  // POSIX never wraps, even for a file that happens to end in .cmd.
  const posix = toSpawnInvocation("/tmp/bun.cmd", ["install"], { platform: "linux" });
  assert.equal(posix.command, "/tmp/bun.cmd");
  assert.deepEqual(posix.options, {});
});

test("prefetchGit：--install-cmd 找不到时给出可执行的报错（不静默回退 npm）", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spawn = (command, args) => {
    if (String(args[0] ?? "").endsWith("pi-web.js")) return { status: 0, stdout: "0.2.0\n", stderr: "" };
    return gitSpawn({ head: "aaaa111" })(command, args);
  };
  const result = await prefetchGit({
    pkgDir: repo, currentVersion: "0.1.0",
    installCmd: "definitely-not-a-real-bundler install",
    buildCmd: "true",
    spawnSync: spawn,
    extract: async () => ({ ok: true }),
    runStreaming: async () => ({ code: 0, tail: "" }),
    smokeFn: async () => ({ ok: true, port: 1 }),
    out: quietOutput(),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /not found .*absolute path/);
});

test("smokeBoot：构建期环境（DIST_DIR/basePath）必须进暂存启动，否则 dist 目录机启动即失败", async () => {
  const { smokeBoot } = await import("./pi-web-update.js");
  let spawnedEnv = null;
  let killed = false;
  const fakeChild = {
    stdout: { setEncoding() {}, on() {} },
    stderr: { setEncoding() {}, on() {} },
    kill() { killed = true; },
    exitCode: 0,
  };
  const result = await smokeBoot({
    appDir: "/tmp/staged",
    env: { PATH: process.env.PATH, PI_WEB_DIST_DIR: "should-not-leak" },
    extraEnv: { PI_WEB_DIST_DIR: ".next-prod", PI_WEB_BASE_PATH: "/win" },
    spawn: (_cmd, _args, options) => { spawnedEnv = options.env; return fakeChild; },
    fetchImpl: async () => ({ status: 200 }),
    timeoutMs: 500,
    out: quietOutput(),
  });
  assert.equal(result.ok, true);
  assert.equal(spawnedEnv.PI_WEB_DIST_DIR, ".next-prod", "the build dist dir must reach the staged boot");
  assert.equal(spawnedEnv.PI_WEB_BASE_PATH, "/win", "the basePath must reach the staged boot");
  assert.equal(killed, true, "the probe process is always reaped");
});

test("commitGit：换树后把 turbopack 的外部包 shim 重指到安装目录（否则 500）", async (t) => {
  const { root, repo } = gitRepoFixture("0.1.0");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staged = makeStagedBuild(repo);
  // The build leaves <distDir>/node_modules/<pkg>-<hash> -> <staged>/node_modules/<pkg>
  const pkgDir = path.join(staged, "node_modules", "undici");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), "{}");
  const shimDir = path.join(staged, ".next", "node_modules");
  fs.mkdirSync(shimDir, { recursive: true });
  // scoped packages keep their shim one level deeper
  const scopedPkg = path.join(staged, "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(scopedPkg, { recursive: true });
  fs.writeFileSync(path.join(scopedPkg, "package.json"), "{}");
  const scopedShimDir = path.join(shimDir, "@earendil-works");
  fs.mkdirSync(scopedShimDir, { recursive: true });
  const shimName = "undici-43b6dae3674542ed";
  try {
    fs.symlinkSync(pkgDir, path.join(shimDir, shimName), "dir");
    fs.symlinkSync(scopedPkg, path.join(scopedShimDir, "pi-coding-agent-4cdde81112ef3dc5"), "dir");
  } catch {
    t.skip("symlinks unavailable on this host");
    return;
  }
  const statePath = path.join(path.dirname(repo), ".pi-web-stage", path.basename(repo), "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1, channel: "git", status: "done", version: "0.2.0", fromVersion: "0.1.0",
    installDir: repo, fromCommit: "aaaa111", toCommit: "bbbb222", stagedSrc: staged, buildCmd: "npm run build",
  }));
  const { spawn } = gitRecorder({ behind: 0, head: "aaaa111" });
  const committed = await commitGit({ pkgDir: repo, currentVersion: "0.1.0", spawnSync: spawn, out: quietOutput() });
  assert.equal(committed.ok, true, committed.message);
  assert.equal(committed.relinkedExternals, 2, "top-level and scoped shims are both retargeted");
  const movedShim = path.join(repo, ".next", "node_modules", shimName);
  assert.equal(fs.existsSync(path.join(movedShim, "package.json")), true, "the shim must resolve inside the install");
  const target = fs.readlinkSync(movedShim);
  assert.equal(path.resolve(target).startsWith(path.resolve(repo)), true, `shim retargeted to the install: ${target}`);
  const scopedShim = path.join(repo, ".next", "node_modules", "@earendil-works", "pi-coding-agent-4cdde81112ef3dc5");
  assert.equal(fs.existsSync(path.join(scopedShim, "package.json")), true, "the scoped shim must resolve inside the install");
});
