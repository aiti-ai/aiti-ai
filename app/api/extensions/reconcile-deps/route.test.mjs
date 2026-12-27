/**
 * Regression test for POST /api/extensions/reconcile-deps on the Docker layout:
 * the compiled app lives in <root>/app (with bin/bundled-extensions-reconcile.js
 * but no extensions dir) while the deployed extensions live in <root>/extensions.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const base = mkdtempSync(join(tmpdir(), "pi-web-reconcile-route-"));
const app = join(base, "app");
const root = join(base, "root");
const extensions = join(root, "extensions");
const calledPath = join(root, "called.txt");

mkdirSync(join(app, "bin"), { recursive: true });
mkdirSync(join(extensions, "ext-a"), { recursive: true });
mkdirSync(join(root, "node_modules"), { recursive: true });
writeFileSync(join(root, "node_modules", ".bundled-reconcile.json"), JSON.stringify({ failed: true, error: "old npm tail" }));
writeFileSync(
  join(app, "bin", "bundled-extensions-reconcile.js"),
  `const fs = require("fs");
module.exports = {
  reconcileBundledExtensions(pkgDir) {
    fs.writeFileSync(${JSON.stringify(calledPath)}, pkgDir);
    return Promise.resolve({ skipped: "reuse-only" });
  },
};
`,
);

const ENV_KEYS = ["PI_WEB_PKG_DIR", "PI_WEB_EXTENSIONS_DIR", "PI_WEB_EXTENSIONS_ROOT", "PI_CODING_AGENT_DIR", "HOME", "USERPROFILE"];
const previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.PI_WEB_PKG_DIR = app;
process.env.PI_WEB_EXTENSIONS_DIR = extensions;
delete process.env.PI_WEB_EXTENSIONS_ROOT;
process.env.PI_CODING_AGENT_DIR = join(base, "agent");
process.env.HOME = base;
process.env.USERPROFILE = base;

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET, POST } = await jiti.import("./route.ts");

after(() => {
  for (const key of ENV_KEYS) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

const post = () =>
  POST(new Request("http://localhost/api/extensions/reconcile-deps", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: "{}",
  }));

test("GET reports the reconcile root for the separated Docker layout", async () => {
  const res = await GET(new Request("http://localhost/api/extensions/reconcile-deps", { headers: { host: "localhost" } }));
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.pkgDir, root);
  assert.equal(body.status?.failed, true);
});

test("POST runs the script from the app dir against the deployed extensions root", async () => {
  const res = await post();
  const body = await res.json();
  assert.equal(res.status, 202, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.started, true);
  assert.equal(body.pkgDir, root);
  assert.equal(readFileSync(calledPath, "utf8"), root);
  assert.equal(existsSync(join(root, "node_modules", ".bundled-reconcile.json")), false, "retry clears the failed marker");
});
