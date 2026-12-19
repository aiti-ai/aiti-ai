import assert from "node:assert/strict";
import test from "node:test";
import { delimiter } from "node:path";
import { SCRUBBED_VARS, serverEnvironment } from "../src/server-env.mjs";

test("the dev shape of the launching shell never reaches the server; the resolved toolchain leads PATH", () => {
  const env = serverEnvironment(
    {
      PATH: ["/usr/bin", "/bin"].join(delimiter),
      HOME: "/home/u",
      NODE_ENV: "development",
      PI_WEB_BASE_PATH: "/dev",
      PI_WEB_BUILD_BASEPATH: "1",
      PI_WEB_DEV_DIST: "1",
      PI_WEB_DIST_DIR: ".next-dev",
      TURBOPACK: "1",
      PORT: "3000",
      PI_WEB_HOSTNAME: "0.0.0.0",
      PI_WEB_DATA_DIR: "/keep",
    },
    { runtime: { kind: "bun" }, nodeBin: "/usr/local/bin/node", pathDirs: ["/home/u/.bun/bin", "/home/u/.local/bin"] },
  );
  for (const name of SCRUBBED_VARS) assert.equal(env[name], undefined, name);
  assert.equal(env.PATH, ["/home/u/.bun/bin", "/home/u/.local/bin", "/usr/bin", "/bin"].join(delimiter));
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.PI_WEB_NO_OPEN, "1");
  assert.equal(env.PI_WEB_NODE_BIN, "/usr/local/bin/node", "bun runs need a real Node for npm/npx lookups");
  assert.equal(env.PI_WEB_RUNTIME, "bun", "the launcher's runtime decision is handed to pi-web instead of being re-made there");
  assert.equal(env.HOME, "/home/u");
  assert.equal(env.PI_WEB_DATA_DIR, "/keep", "unrelated settings are passed through");
  assert.equal(SCRUBBED_VARS.length, 7);
});

test("node runs set no PI_WEB_NODE_BIN, and an existing one is kept", () => {
  const node = serverEnvironment({ PATH: "/usr/bin" }, { runtime: { kind: "node" }, nodeBin: "/usr/bin/node", pathDirs: [] });
  assert.equal(node.PI_WEB_NODE_BIN, undefined);
  assert.equal(node.PI_WEB_RUNTIME, "node", "an explicit Node choice survives, so pi-web does not move itself to bun");
  const kept = serverEnvironment({ PATH: "/usr/bin", PI_WEB_NODE_BIN: "/opt/node" }, { runtime: { kind: "bun" }, nodeBin: "/usr/bin/node" });
  assert.equal(kept.PI_WEB_NODE_BIN, "/opt/node");
});

test("PATH entries are de-duplicated in order and a Windows-style `Path` key is kept as is", () => {
  // The separator is the host's; the case-insensitive key handling is what matters here.
  const env = serverEnvironment({ Path: ["/usr/bin", "/bin"].join(delimiter) }, { pathDirs: ["/home/u/.bun/bin", "/usr/bin"] });
  assert.equal(env.Path, ["/home/u/.bun/bin", "/usr/bin", "/bin"].join(delimiter));
  assert.equal(env.PATH, undefined);
});

test("the desktop identity rides along for the update center", () => {
  const env = serverEnvironment({ PATH: "/usr/bin" }, {
    runtime: { kind: "bun" }, nodeBin: null, pathDirs: [],
    desktop: { version: "0.1.0", shellVersion: "0.3.1", installMode: "deb", channel: "stable", minPiWeb: ">=0.22.0", launcherPath: "/usr/lib/pi-web-desktop/bin/pi-web-desktop.mjs", stateDir: "/home/u/.local/state/pi-web-desktop" },
  });
  assert.equal(env.PI_WEB_DESKTOP_VERSION, "0.1.0");
  assert.equal(env.PI_WEB_DESKTOP_SHELL, "0.3.1");
  assert.equal(env.PI_WEB_DESKTOP_INSTALL, "deb");
  assert.equal(env.PI_WEB_DESKTOP_MIN_PIWEB, ">=0.22.0");
  assert.equal(env.PI_WEB_DESKTOP_LAUNCHER, "/usr/lib/pi-web-desktop/bin/pi-web-desktop.mjs");
  assert.equal(env.PI_WEB_DESKTOP_STATE_DIR, "/home/u/.local/state/pi-web-desktop");
  const bare = serverEnvironment({ PATH: "/usr/bin" }, { desktop: { version: "0.1.0", shellVersion: null, installMode: "repo", channel: "stable", minPiWeb: null } });
  assert.equal(bare.PI_WEB_DESKTOP_SHELL, undefined);
  assert.equal(bare.PI_WEB_DESKTOP_MIN_PIWEB, undefined);
  const plain = serverEnvironment({ PATH: "/usr/bin" }, {});
  assert.equal(plain.PI_WEB_DESKTOP_VERSION, undefined, "no identity when the desktop did not start it");
});
