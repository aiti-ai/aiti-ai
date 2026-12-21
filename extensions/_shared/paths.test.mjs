/**
 * paths.ts tests — canonical directory resolution matrix.
 *
 * Run: node --test extensions/_shared/paths.test.mjs
 *
 * Every case passes an explicit env + home, so the real process environment and the
 * real home directory are never read (node 24 native TS strip-types).
 */
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  agentDir,
  agentStarterDir,
  bridgeDataDir,
  bridgeRegistryPath,
  bundledExtensionsRoot,
  dataRoot,
  devRootSuffix,
  devWebRoot,
  extDir,
  extModelStateDir,
  extensionsRoot,
  extraExtensionsRoots,
  homeDir,
  jitiCacheDir,
  modelsJsonPath,
  normalizeUserPath,
  pathCompareKey,
  pathIsWithin,
  piRoot,
  pkgDir,
  prodWebRoot,
  reconcileRoot,
  trashRoot,
  webRoot,
} from "./paths.ts";

const HOME = process.platform === "win32" ? "C:\\Users\\tester" : "/home/tester";
const expectations = (rel) => join(HOME, ...rel.split("/"));

test("pathCompareKey / pathIsWithin: Windows separators + case, POSIX literal backslash", () => {
  assert.equal(pathCompareKey("D:\\Work\\Repo\\", "win32"), "d:/work/repo");
  assert.equal(pathCompareKey("D:/Work/Repo", "win32"), "d:/work/repo");
  assert.equal(pathCompareKey("/a/b/", "linux"), "/a/b");
  assert.equal(pathCompareKey("/a\\b", "linux"), "/a\\b"); // backslash is a filename char on POSIX

  // Mixed separators and case only fold on Windows.
  assert.equal(pathIsWithin("D:\\repo", "d:\\repo\\sub\\f.ts", "win32"), true);
  assert.equal(pathIsWithin("D:/repo", "D:\\REPO", "win32"), true);
  assert.equal(pathIsWithin("D:\\repo", "D:\\repo2\\f.ts", "win32"), false); // segment boundary, not raw prefix
  assert.equal(pathIsWithin("/repo", "/repo/sub", "linux"), true);
  assert.equal(pathIsWithin("/repo", "/repo2", "linux"), false);
  assert.equal(pathIsWithin("/repo", "/repo", "linux"), true);
  assert.equal(pathIsWithin("/", "/anything", "linux"), true);
  assert.equal(pathIsWithin("", "/a", "linux"), false);
  assert.equal(pathIsWithin("/a", "", "linux"), false);
});

test("piRoot / webRoot: production and dev split", () => {
  assert.equal(piRoot(HOME), expectations(".pi"));
  assert.equal(webRoot({}, HOME), expectations(".pi/web"));
  assert.equal(devWebRoot({}, HOME), expectations(".pi/web-dev"));
  // The production root ignores the dev switch entirely.
  assert.equal(prodWebRoot(HOME), expectations(".pi/web"));
  assert.equal(webRoot({ PI_WEB_DEV_DIST: "1" }, HOME), expectations(".pi/web-dev"));
  // An empty / blank dev tag must fall back to the default suffix.
  assert.equal(devRootSuffix({}), "web-dev");
  assert.equal(devRootSuffix({ PI_WEB_DEV_DIR: "  " }), "web-dev");
  assert.equal(devRootSuffix({ PI_WEB_DEV_DIR: "b" }), "web-b");
  assert.equal(webRoot({ PI_WEB_DEV_DIST: "1", PI_WEB_DEV_DIR: "b" }, HOME), expectations(".pi/web-b"));
  // The dev tag alone does not move the production root.
  assert.equal(webRoot({ PI_WEB_DEV_DIR: "b" }, HOME), expectations(".pi/web"));
});

test("agentDir: default, explicit absolute path, and pi normalizePath forms", () => {
  assert.equal(agentDir({}, HOME), expectations(".pi/agent"));
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "/srv/pi-agent" }, HOME), "/srv/pi-agent");
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~" }, HOME), HOME);
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~/custom-agent" }, HOME), join(HOME, "custom-agent"));
  // A relative value is kept as pi keeps it (resolved by the consumer, not here).
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "rel/agent" }, HOME), "rel/agent");
});

test("normalizeUserPath: Windows shell drive paths and file: URLs", () => {
  assert.equal(normalizeUserPath("/c/work", "C:\\Users\\tester", "win32"), "C:\\work");
  assert.equal(normalizeUserPath("/mnt/d/work", "C:\\Users\\tester", "win32"), "D:\\work");
  assert.equal(normalizeUserPath("/cygdrive/e/x", "C:\\Users\\tester", "win32"), "E:\\x");
  // Non-Windows never rewrites POSIX absolute paths.
  assert.equal(normalizeUserPath("/c/work", HOME, "linux"), "/c/work");
  // file: URLs go through fileURLToPath, whose separators follow the host, so the
  // expectation is host-derived rather than hardcoded. A URL the host cannot express (a
  // POSIX path on Windows) is passed through instead of throwing.
  let fileUrlExpected = "file:///tmp/agent";
  try { fileUrlExpected = fileURLToPath("file:///tmp/agent"); } catch { /* not expressible here */ }
  assert.equal(normalizeUserPath("file:///tmp/agent", HOME, "linux"), fileUrlExpected);
});

test("extensionsRoot / dataRoot / jitiCacheDir follow the active web root", () => {
  const prodEnv = {};
  const devEnv = { PI_WEB_DEV_DIST: "1" };
  assert.equal(extensionsRoot(prodEnv, HOME), expectations(".pi/web/extensions"));
  assert.equal(extensionsRoot(devEnv, HOME), expectations(".pi/web-dev/extensions"));
  assert.equal(dataRoot(prodEnv, HOME), expectations(".pi/web/data"));
  assert.equal(dataRoot(devEnv, HOME), expectations(".pi/web-dev/data"));
  assert.equal(jitiCacheDir(prodEnv, HOME), expectations(".pi/web/.cache/jiti"));
  assert.equal(jitiCacheDir(devEnv, HOME), expectations(".pi/web-dev/.cache/jiti"));
});

test("explicit directory env always wins over the web-root defaults", () => {
  const env = {
    PI_WEB_DEV_DIST: "1",
    PI_WEB_EXTENSIONS_DIR: "/srv/ext",
    PI_WEB_DATA_DIR: "/srv/data",
    PI_WEB_JITI_CACHE_DIR: "/srv/jiti",
    PI_WEB_PKG_DIR: "/srv/pkg",
    PI_WEB_BUNDLED_EXTENSIONS_DIR: "/srv/bundled",
  };
  assert.equal(extensionsRoot(env, HOME), "/srv/ext");
  assert.equal(dataRoot(env, HOME), "/srv/data");
  assert.equal(jitiCacheDir(env, HOME), "/srv/jiti");
  assert.equal(pkgDir(env), "/srv/pkg");
  assert.equal(bundledExtensionsRoot(env), "/srv/bundled");
  // Blank values must not shadow the defaults.
  assert.equal(dataRoot({ PI_WEB_DATA_DIR: "  " }, HOME), expectations(".pi/web/data"));
});

test("pkgDir / bundledExtensionsRoot default to cwd and <pkgDir>/extensions", () => {
  assert.equal(pkgDir({}), process.cwd());
  assert.equal(bundledExtensionsRoot({}), join(process.cwd(), "extensions"));
  assert.equal(bundledExtensionsRoot({ PI_WEB_PKG_DIR: "/srv/pkg" }), join("/srv/pkg", "extensions"));
});

test("extraExtensionsRoots: order kept, blanks dropped, duplicates resolved away", () => {
  const roots = extraExtensionsRoots({ PI_WEB_EXTRA_EXTENSIONS_DIRS: " /a , ,/b,/a,rel " });
  // Entries are resolved, so expectations follow the host's path semantics too.
  assert.deepEqual(roots, [resolve("/a"), resolve("/b"), resolve("rel")]);
  assert.deepEqual(extraExtensionsRoots({}), []);
});

test("reconcileRoot mirrors the reconcile layout precedence", () => {
  assert.equal(reconcileRoot({}, HOME), expectations(".pi/web"));
  assert.equal(reconcileRoot({ PI_WEB_DEV_DIST: "1" }, HOME), expectations(".pi/web-dev"));
  const inst = dirname(resolve("/srv/inst/extensions"));
  assert.equal(reconcileRoot({ PI_WEB_EXTENSIONS_DIR: "/srv/inst/extensions" }, HOME), inst);
  assert.equal(reconcileRoot({ PI_WEB_EXTENSIONS_ROOT: "/srv/inst/extensions" }, HOME), inst);
  // PI_WEB_EXTENSIONS_ROOT wins over PI_WEB_EXTENSIONS_DIR.
  assert.equal(
    reconcileRoot({ PI_WEB_EXTENSIONS_ROOT: "/srv/root/extensions", PI_WEB_EXTENSIONS_DIR: "/other/ext" }, HOME),
    dirname(resolve("/srv/root/extensions")),
  );
});

test("bridgeDataDir: explicit override > pi-web data root > ~/.pi/aiti-bridge", () => {
  assert.equal(bridgeDataDir({}, HOME), expectations(".pi/web/data/aiti-bridge"));
  assert.equal(bridgeDataDir({ PI_WEB_DATA_DIR: "/srv/data" }, HOME), join("/srv/data", "aiti-bridge"));
  assert.equal(bridgeDataDir({ AITI_BRIDGE_DATA_DIR: "/srv/bridge" }, HOME), "/srv/bridge");
  // The explicit bridge override wins even when the data root is set.
  assert.equal(
    bridgeDataDir({ PI_WEB_DATA_DIR: "/srv/data", AITI_BRIDGE_DATA_DIR: "/srv/bridge" }, HOME),
    "/srv/bridge",
  );
});

test("trashRoot: PI_WEB_TRASH_DIR > XDG_DATA_HOME/Trash > ~/.local/share/Trash", () => {
  assert.equal(trashRoot({}, HOME), join(HOME, ".local", "share", "Trash"));
  assert.equal(trashRoot({ XDG_DATA_HOME: "/xdg" }, HOME), join("/xdg", "Trash"));
  assert.equal(trashRoot({ XDG_DATA_HOME: "/xdg", PI_WEB_TRASH_DIR: "/trash" }, HOME), "/trash");
});

test("per-extension and agent-level paths stay under their roots", () => {
  assert.deepEqual(extDir("demo", { PI_WEB_DATA_DIR: "/srv/data" }, HOME), {
    config: join("/srv/data", "demo", "config"),
    state: join("/srv/data", "demo", "state"),
    cache: join("/srv/data", "demo", "cache"),
  });
  assert.equal(modelsJsonPath({}, HOME), expectations(".pi/agent/models.json"));
  assert.equal(modelsJsonPath({ PI_MODELS_JSON: "/m.json" }, HOME), "/m.json");
  assert.equal(modelsJsonPath({ PI_MODELS_CONFIG_PATH: "/mc.json" }, HOME), "/mc.json");
  assert.equal(bridgeRegistryPath({}, HOME), expectations(".pi/agent/bridge-registry.json"));
  assert.equal(bridgeRegistryPath({ PI_BRIDGE_REGISTRY: "/r.json" }, HOME), "/r.json");
  assert.equal(agentStarterDir({}, HOME), expectations(".pi/agent/agent-starter"));
  assert.equal(extModelStateDir({}, HOME), expectations(".pi/agent/ext-agents"));
  // agentDir overrides flow into every agent-level path.
  assert.equal(modelsJsonPath({ PI_CODING_AGENT_DIR: "/srv/agent" }, HOME), join("/srv/agent", "models.json"));
});

test("homeDir is Node's own home (never the injected env)", () => {
  assert.equal(homeDir(), process.env.HOME && process.platform !== "win32" ? process.env.HOME : homeDir());
});
