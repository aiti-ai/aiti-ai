/**
 * check-client-bundle unit tests (node --test).
 *
 * Pins the post-deploy verification: an extension whose entry declares
 * `client: "dist/x.mjs"` must have that file in every deployed tree it appears in.
 * Trees the extension was not deployed to are skipped; non-literal declarations are
 * reported as dynamic instead of being guessed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkExtensionDir, scanDeployedTrees } from "./check-client-bundle.mjs";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "client-bundle-"));
  const roots = {
    dev: join(home, ".pi", "web-dev", "extensions"),
    prod: join(home, ".pi", "web", "extensions"),
  };
  const ext = (root, id, indexText, clients = []) => {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ piWeb: { extensions: [{ id, entry: "./index.ts" }] } }));
    writeFileSync(join(dir, "index.ts"), indexText);
    for (const rel of clients) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), "// bundle\n");
    }
  };
  return { home, roots, ext };
}

const DECL = 'export default { id: "x", client: "dist/x-client.mjs" };\n';

test("declared client present in both deployed trees → no findings", () => {
  const { home, roots, ext } = fixture();
  try {
    ext(roots.dev, "good", DECL, ["dist/x-client.mjs"]);
    ext(roots.prod, "good", DECL, ["dist/x-client.mjs"]);
    const res = scanDeployedTrees({ ids: ["good"], roots: [roots.dev, roots.prod], home });
    assert.equal(res.checked.length, 2);
    assert.deepEqual(res.missing, []);
    assert.deepEqual(res.dynamic, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a tree without the extension is skipped (dev-only deploy is legitimate)", () => {
  const { home, roots, ext } = fixture();
  try {
    ext(roots.dev, "devonly", DECL, ["dist/x-client.mjs"]);
    const res = scanDeployedTrees({ ids: ["devonly"], roots: [roots.dev, roots.prod], home });
    assert.equal(res.checked.length, 1);
    assert.equal(res.checked[0].root, roots.dev);
    assert.deepEqual(res.missing, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a declared client missing from the deployed tree is reported with root and id", () => {
  const { home, roots, ext } = fixture();
  try {
    ext(roots.dev, "half", DECL); // deploy copied the server but not dist/
    const res = scanDeployedTrees({ ids: ["half"], roots: [roots.dev, roots.prod], home });
    assert.deepEqual(res.missing, [{ root: roots.dev, id: "half", path: "dist/x-client.mjs" }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("non-literal client declarations are dynamic, never missing", () => {
  const { home, roots, ext } = fixture();
  try {
    ext(roots.dev, "dyn", 'const CLIENT = "dist/d.mjs";\nexport default {\n  client: CLIENT,\n};\n', ["dist/d.mjs"]);
    ext(roots.dev, "tpl", "export default { client: `dist/${name}.mjs` };\n");
    // An identifier that is not a string literal is unrelated code, not a bundle declaration.
    ext(roots.dev, "rpc", "const sharedClient = connect();\nstart({\n  client: sharedClient,\n});\n");
    const res = scanDeployedTrees({ ids: ["dyn", "tpl", "rpc"], roots: [roots.dev], home });
    assert.deepEqual(res.missing, []);
    assert.deepEqual(res.dynamic.map((d) => d.id).sort(), ["dyn", "tpl"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("client paths resolve against the entry's directory (multi-extension package)", () => {
  const { home, roots } = fixture();
  try {
    const dir = join(roots.dev, "multi");
    mkdirSync(join(dir, "lazy", "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      piWeb: { extensions: [{ id: "multi", entry: "./index.ts" }, { id: "multi-lazy", entry: "./lazy/index.ts" }] },
    }));
    writeFileSync(join(dir, "index.ts"), 'export default { id: "multi" };\n');
    writeFileSync(join(dir, "lazy", "index.ts"), 'export default { id: "multi-lazy", client: "dist/lazy-client.mjs" };\n');
    writeFileSync(join(dir, "lazy", "dist", "lazy-client.mjs"), "// bundle\n");
    const res = scanDeployedTrees({ ids: ["multi"], roots: [roots.dev], home });
    assert.deepEqual(res.missing, []);
    // A copy at the package root is NOT the declared location: the host resolves from the entry dir.
    rmSync(join(dir, "lazy", "dist", "lazy-client.mjs"));
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "lazy-client.mjs"), "// bundle\n");
    const res2 = scanDeployedTrees({ ids: ["multi"], roots: [roots.dev], home });
    assert.deepEqual(res2.missing, [{ root: roots.dev, id: "multi-lazy", path: "dist/lazy-client.mjs" }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an extension with no client declaration is checked with an empty bundle list", () => {
  const { home, roots, ext } = fixture();
  try {
    ext(roots.dev, "serveronly", 'export default { id: "serveronly" };\n');
    const res = scanDeployedTrees({ ids: ["serveronly"], roots: [roots.dev], home });
    assert.deepEqual(res.checked, [{ root: roots.dev, id: "serveronly", clients: [] }]);
    assert.deepEqual(res.missing, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("no ids scans every deployed extension directory", () => {
  const { home, roots, ext } = fixture();
  try {
    ext(roots.dev, "a", DECL, ["dist/x-client.mjs"]);
    ext(roots.dev, "b", 'export default { id: "b" };\n');
    ext(roots.prod, "a", DECL, []);
    const res = scanDeployedTrees({ roots: [roots.dev, roots.prod], home });
    assert.deepEqual(
      res.checked.map((c) => `${c.root === roots.dev ? "dev" : "prod"}:${c.id}`).sort(),
      ["dev:a", "dev:b", "prod:a"],
    );
    assert.deepEqual(res.missing.map((m) => `${m.id}:${m.path}`), ["a:dist/x-client.mjs"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("checkExtensionDir reports one deployed tree", () => {
  const { home, roots, ext } = fixture();
  try {
    ext(roots.dev, "one", DECL, ["dist/x-client.mjs"]);
    const ok = checkExtensionDir(join(roots.dev, "one"));
    assert.equal(ok.checked.length, 1);
    assert.deepEqual(ok.missing, []);
    const absent = checkExtensionDir(join(roots.dev, "nope"));
    assert.deepEqual(absent.checked, []);
    assert.deepEqual(absent.missing, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
