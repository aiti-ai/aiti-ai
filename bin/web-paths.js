"use strict";

// The pi-web web root for CJS bin entrypoints (the TS resolver is lib/ext/data-dir.ts,
// which a bin script cannot import). Keep this the only copy under bin/: the launcher,
// bundled-extension reconcile and the extension CLI must agree on the same directory.
//
// Precedence mirrors the host reader:
//   explicit extensions root (PI_WEB_EXTENSIONS_ROOT)
//   → deployed extensions dir (PI_WEB_EXTENSIONS_DIR)
//   → home default with the dev split (PI_WEB_DEV_DIST / PI_WEB_DEV_DIR).

const os = require("os");
const path = require("path");

const N = (s) => (s || "").trim();

function webRoot(env = process.env, home = os.homedir()) {
  const customRoot = N(env.PI_WEB_EXTENSIONS_ROOT);
  if (customRoot) return path.dirname(path.resolve(customRoot));
  const deployed = N(env.PI_WEB_EXTENSIONS_DIR);
  if (deployed) return path.dirname(path.resolve(deployed));
  const devSuffix = N(env.PI_WEB_DEV_DIR);
  return env.PI_WEB_DEV_DIST === "1"
    ? path.join(home, ".pi", devSuffix ? `web-${devSuffix}` : "web-dev")
    : path.join(home, ".pi", "web");
}

module.exports = { webRoot };
