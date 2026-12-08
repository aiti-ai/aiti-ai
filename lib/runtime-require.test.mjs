import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
});

// The bundling hazard itself (createRequire rewritten into a throwing stub) only
// shows up in a built server; here we cover the contract the routes rely on: the
// returned require loads install-dir CJS files, absolutely and via the anchor.
test("getRuntimeRequire loads install-dir CJS files", async () => {
  const { getRuntimeRequire } = await jiti.import("./runtime-require.ts");

  const fromBinary = getRuntimeRequire();
  const updateModule = fromBinary(join(process.cwd(), "bin", "pi-web-update.js"));
  assert.equal(typeof updateModule.findNpmInvocation, "function");
  assert.equal(typeof updateModule.getInstallKind, "function");

  const fromRoot = getRuntimeRequire(join(process.cwd(), "package.json"));
  assert.equal(typeof fromRoot("./bin/pi-web-update.js").npmChildEnv, "function");
});
