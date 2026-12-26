#!/usr/bin/env node
/** Keep-alive isolated instance for screenshots (commit-rule feature demo). */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Canonical pi home resolver: never spell out homedir() + ".pi" here (env overrides
// such as PI_WEB_EXTENSIONS_DIR / PI_WEB_DEV_DIST must keep working).
import { webRoot } from "../lib/ext/data-dir.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.ISO_PORT || 31234);
const root = process.env.DEMO_ROOT || mkdtempSync(join(tmpdir(), "cw-demo-"));
const TEST_HOME = join(root, "home");
const dirs = {
  agent: join(root, "agent"), data: join(root, "data"), extensions: join(root, "extensions"),
  bundled: join(root, "bundled-extensions"), jiti: join(root, "jiti"), trash: join(root, "trash"), bridge: join(root, "bridge"),
};
for (const d of [TEST_HOME, ...Object.values(dirs)]) mkdirSync(d, { recursive: true });
const EXTS = ["aiti-codehub", "aiti-git-ops", "aiti-folder", "aiti-git-trace", "session-manager", "aiti-event-bus", "aiti-float", "aiti-extman"];
const WEB_ROOT = webRoot();
// Runtime deps the feature extensions need (mirror from the main checkout, ext-shared → worktree source)
const RUNTIME_NM = process.env.PI_WEB_RUNTIME_DIR ?? join(WEB_ROOT, "node_modules");
/** trash's full dependency closure from the runtime root (the only npm-resolved
 *  tree the server side of aiti-folder needs; everything else is inlined). */
const TRASH_CLOSURE = (() => {
  const seen = new Set();
  const walk = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    try {
      const deps = JSON.parse(readFileSync(join(RUNTIME_NM, name, "package.json"), "utf8")).dependencies || {};
      for (const d of Object.keys(deps)) walk(d);
    } catch { /* not in the runtime root */ }
  };
  walk("trash");
  return [...seen];
})();
const DEP_MIRRORS = { "aiti-folder": TRASH_CLOSURE, "session-manager": ["yauzl", "esbuild"] };
// aiti-float's client bundle lives only in the deployed runtime root (built by its
// own build flow); without it the [data-ext-float] panels are never taken over.
const AITI_FLOAT_DIST = join(WEB_ROOT, "extensions", "aiti-float", "dist");
for (const ext of EXTS) {
  const src = join(REPO, "extensions", ext);
  const dest = join(dirs.extensions, ext);
  cpSync(src, dest, { recursive: true, filter: (s) => !s.split(/[\\/]/).includes("node_modules") });
  mkdirSync(join(dest, "node_modules", "@aiti-ai"), { recursive: true });
  cpSync(join(REPO, "extensions", "_shared"), join(dest, "node_modules", "@aiti-ai", "ext-shared"), { recursive: true, filter: (s) => !s.split(/[\\/]/).includes("node_modules") && !s.endsWith(".test.mjs") });
}
cpSync(join(REPO, "extensions", "_shared"), join(dirs.extensions, "_shared"), { recursive: true, filter: (s) => !s.split(/[\\/]/).includes("node_modules") && !s.endsWith(".test.mjs") });
if (existsSync(AITI_FLOAT_DIST)) {
  cpSync(AITI_FLOAT_DIST, join(dirs.extensions, "aiti-float", "dist"), { recursive: true });
}
for (const [ext, deps] of Object.entries(DEP_MIRRORS)) {
  const destNm = join(dirs.extensions, ext, "node_modules");
  mkdirSync(join(destNm, "@aiti-ai"), { recursive: true });
  const srcNm = join(REPO, "extensions", ext, "node_modules");
  for (const dep of deps) {
    const from = existsSync(join(RUNTIME_NM, dep)) ? join(RUNTIME_NM, dep) : join(srcNm, dep);
    if (existsSync(from)) cpSync(from, join(destNm, dep), { recursive: true, dereference: true });
  }
}

const child = spawn(process.execPath, [join(REPO, "bin", "pi-web.js"), "--port", String(PORT)], {
  cwd: REPO,
  env: {
    ...process.env,
    HOME: TEST_HOME, USERPROFILE: TEST_HOME,
    PI_WEB_PKG_DIR: REPO, PI_CODING_AGENT_DIR: dirs.agent, PI_WEB_DATA_DIR: dirs.data,
    PI_WEB_EXTENSIONS_DIR: dirs.extensions, PI_WEB_BUNDLED_EXTENSIONS_DIR: dirs.bundled,
    PI_WEB_JITI_CACHE_DIR: dirs.jiti, PI_WEB_TRASH_DIR: dirs.trash, AITI_BRIDGE_DATA_DIR: dirs.bridge,
    PI_WEB_PI_PLUGIN_DIRS: join(root, "pi-plugins"),
    PORT: String(PORT), NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  },
  stdio: ["ignore", "inherit", "inherit"],
});
console.log(`[demo] pid=${child.pid} port=${PORT} root=${root}`);
console.log(`[demo] kill with: kill ${child.pid} && rm -rf ${root}`);
