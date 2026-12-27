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

/** Files under `root` that reference createRequire in code (comments and property reads do not count).
 *  A bare reference is as dangerous as a call: the bundler drops the import binding, so
 *  `{ createRequire }` passed as a value fails with "createRequire is not defined" in the
 *  built server exactly like a direct call does. */
function findCreateRequireRefs(root) {
  const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  // `module.createRequire(...)` is the safe form this repo uses; only a bare value reference is
  // the hazard. Property keys/type members (`createRequire:`) and erased `typeof createRequire`
  // type positions never reach the runtime, so they stay allowed.
  const bareReference = /(?<![\w.])(?<!typeof )createRequire\b(?!\s*:)/;
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry) && !entry.includes(".test.")) {
        if (bareReference.test(stripComments(readFileSync(path, "utf8")))) offenders.push(path);
      }
    }
  };
  walk(root);
  return offenders;
}

test("the createRequire scan flags code and ignores comments and property reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-require-guard-"));
  const nested = join(dir, "api", "probe");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "route.ts"), "const r = createRequire(import.meta.url);\n");
  writeFileSync(join(nested, "value.ts"), "const factory = createRequire;\n");
  writeFileSync(join(nested, "type.ts"), "type Factory = typeof createRequire;\n");
  writeFileSync(join(dir, "commented.ts"), "// createRequire(import.meta.url) is a stub when bundled\nconst x = 1;\n");
  writeFileSync(join(dir, "safe.ts"), "const b = process.getBuiltinModule('module');\nconst r = b.createRequire(import.meta.url);\n");
  writeFileSync(join(dir, "client.test.ts"), "createRequire(import.meta.url);\n");
  try {
    assert.deepEqual(findCreateRequireRefs(dir).map((path) => path.slice(dir.length + 1)).sort(), [
      join("api", "probe", "route.ts"),
      join("api", "probe", "value.ts"),
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// app/ and lib/ are bundled: a createRequire() there is a stub that throws
// MODULE_NOT_FOUND, so code loading a file outside the bundle graph breaks only
// in the built server (2026-12-07: reconcile-deps answered 500; the update
// center's host-graph pi lookup silently fell through in every build). Both must
// go through lib/runtime-require.ts.
test("no bundled module references createRequire directly", () => {
  const offenders = [...findCreateRequireRefs("app"), ...findCreateRequireRefs("lib")];
  assert.deepEqual(offenders, [], "use getRuntimeRequire()/getRuntimeCreateRequire() from lib/runtime-require.ts instead");
});
