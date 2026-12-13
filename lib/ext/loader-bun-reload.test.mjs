/**
 * Bun reload channel: jiti's tryNative mode (auto-enabled on Bun) routes modules
 * through Bun's native ESM import, whose cache is URL-keyed and cannot be evicted
 * in-process — without the ModuleGraph bridge a rewritten extension file stays at
 * its boot-time module and POST /api/extensions/reload never picks up changes.
 * The loader bridges via a per-load Bun.ModuleGraph (internal nativeImport).
 *
 * On Node the public createJiti path is byte-identical to before; the Bun cases
 * skip automatically (`typeof Bun === "undefined"`).
 * Run: node --experimental-strip-types --test lib/ext/loader-bun-reload.test.mjs
 *      bun --test lib/ext/loader-bun-reload.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const IS_BUN = typeof globalThis.Bun !== "undefined";

function writeExt(root, id, entry) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.ts"), entry);
  return dir;
}

test("bun: rewritten entry re-evaluates on reload (same process)", { skip: !IS_BUN }, async () => {
  const { loadExtensionFromDir } = await import("./loader.ts");
  const root = mkdtempSync(join(tmpdir(), "pi-bun-reload-"));
  process.env.PI_WEB_JITI_CACHE_DIR = mkdtempSync(join(tmpdir(), "pi-bun-reload-cache-"));
  try {
    const dir = writeExt(root, "rld", `export default { id: "rld", name: "v1", version: "1.0.0" };\n`);
    const a = await loadExtensionFromDir(dir);
    assert.equal(a?.name, "v1");
    writeFileSync(join(dir, "index.ts"), `export default { id: "rld", name: "v2", version: "1.0.0" };\n`);
    const b = await loadExtensionFromDir(dir);
    assert.equal(b?.name, "v2", "same-process reload must see the new entry");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(process.env.PI_WEB_JITI_CACHE_DIR, { recursive: true, force: true });
    delete process.env.PI_WEB_JITI_CACHE_DIR;
  }
});

test("bun: rewritten transitive local dep re-evaluates on reload (i18n-table shape)", { skip: !IS_BUN }, async () => {
  const { loadExtensionFromDir } = await import("./loader.ts");
  const root = mkdtempSync(join(tmpdir(), "pi-bun-reload-"));
  process.env.PI_WEB_JITI_CACHE_DIR = mkdtempSync(join(tmpdir(), "pi-bun-reload-cache-"));
  try {
    const dir = join(root, "rld2");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "table.ts"), `export const TABLE = { greet: "v1" };\n`);
    writeFileSync(join(dir, "index.ts"), `import { TABLE } from "./table.ts";\nexport default { id: "rld2", name: TABLE.greet, version: "1.0.0" };\n`);
    const a = await loadExtensionFromDir(dir);
    assert.equal(a?.name, "v1");
    writeFileSync(join(dir, "table.ts"), `export const TABLE = { greet: "v2" };\n`);
    const b = await loadExtensionFromDir(dir);
    assert.equal(b?.name, "v2", "same-process reload must see the new dependency");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(process.env.PI_WEB_JITI_CACHE_DIR, { recursive: true, force: true });
    delete process.env.PI_WEB_JITI_CACHE_DIR;
  }
});

test("node: public jiti path still reloads (unchanged baseline)", { skip: IS_BUN }, async () => {
  const { loadExtensionFromDir } = await import("./loader.ts");
  const root = mkdtempSync(join(tmpdir(), "pi-node-reload-"));
  process.env.PI_WEB_JITI_CACHE_DIR = mkdtempSync(join(tmpdir(), "pi-node-reload-cache-"));
  try {
    const dir = writeExt(root, "rld", `export default { id: "rld", name: "v1", version: "1.0.0" };\n`);
    const a = await loadExtensionFromDir(dir);
    assert.equal(a?.name, "v1");
    writeFileSync(join(dir, "index.ts"), `export default { id: "rld", name: "v2", version: "1.0.0" };\n`);
    const b = await loadExtensionFromDir(dir);
    assert.equal(b?.name, "v2", "moduleCache:false must keep Node reload working");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(process.env.PI_WEB_JITI_CACHE_DIR, { recursive: true, force: true });
    delete process.env.PI_WEB_JITI_CACHE_DIR;
  }
});
