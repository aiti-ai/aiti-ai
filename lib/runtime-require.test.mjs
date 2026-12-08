import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

// Node below the 22.19 floor has no process.getBuiltinModule. The helper must name
// that instead of returning undefined and failing as "x is not a function" later.
test("getRuntimeRequire names the runtime floor when getBuiltinModule is missing", async () => {
  const { getRuntimeRequire } = await jiti.import("./runtime-require.ts");
  const original = Object.getOwnPropertyDescriptor(process, "getBuiltinModule");
  Object.defineProperty(process, "getBuiltinModule", { value: undefined, configurable: true, writable: true });
  try {
    assert.throws(() => getRuntimeRequire(), /Node\.js 22\.19\+/);
  } finally {
    if (original) Object.defineProperty(process, "getBuiltinModule", original);
    else delete process.getBuiltinModule;
  }
  assert.equal(typeof getRuntimeRequire()("node:path").join, "function", "restored afterwards");
});

/** Files under `root` that call createRequire in code (comments do not count). */
function findCreateRequireCalls(root) {
  const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry) && !entry.includes(".test.")) {
        if (/\bcreateRequire\s*\(/.test(stripComments(readFileSync(path, "utf8")))) offenders.push(path);
      }
    }
  };
  walk(root);
  return offenders;
}

test("the createRequire scan flags code and ignores comments", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-require-guard-"));
  const nested = join(dir, "api", "probe");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "route.ts"), 'const r = createRequire(import.meta.url);\n');
  writeFileSync(join(dir, "commented.ts"), "// createRequire(import.meta.url) is a stub when bundled\nconst x = 1;\n");
  writeFileSync(join(dir, "client.test.ts"), "createRequire(import.meta.url);\n");
  try {
    assert.deepEqual(findCreateRequireCalls(dir).map((path) => path.slice(dir.length + 1)), [
      join("api", "probe", "route.ts"),
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Routes are always bundled and have no graceful fallback: a bundled
// createRequire() is a stub that throws MODULE_NOT_FOUND, so a route doing its
// own require breaks only in the built server (2026-12-07: reconcile-deps 500).
// They must go through lib/runtime-require.ts.
test("no route calls createRequire directly", () => {
  assert.deepEqual(findCreateRequireCalls("app"), [], "use getRuntimeRequire() from @/lib/runtime-require instead");
});
