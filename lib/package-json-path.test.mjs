import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { findPackageJsonPath, resolvePackageJsonPath } from "./package-json-path.ts";

const SDK = "@earendil-works/pi-coding-agent";
const MCP = "@earendil-works/pi-mcp";
const projectPackageJson = join(process.cwd(), "package.json");

// The failure this helper exists for (prod on Bun, "… is not a function") only
// shows up on a runtime without the native call, so the fallback is covered by
// its own tests instead of only through the native branch.
test("findPackageJsonPath agrees with the native call", () => {
  const native = findPackageJSON(SDK, pathToFileURL(projectPackageJson).href);
  assert.ok(native);
  assert.equal(findPackageJsonPath(SDK, pathToFileURL(projectPackageJson).href), native);
  assert.equal(findPackageJsonPath(SDK, projectPackageJson), native, "plain paths are accepted too");
});

test("the fallback resolves the same package file as the native call", () => {
  for (const specifier of [SDK, MCP]) {
    const native = findPackageJSON(specifier, pathToFileURL(projectPackageJson).href);
    assert.ok(native, specifier);
    const fallback = resolvePackageJsonPath(specifier, projectPackageJson);
    assert.ok(fallback, specifier);
    assert.equal(realpathSync(fallback), realpathSync(native), specifier);
  }
});

test("the fallback walks nested node_modules like the native call", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-pkg-json-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outer = join(root, "node_modules", "@example", "outer");
  const inner = join(outer, "node_modules", "@example", "inner");
  mkdirSync(inner, { recursive: true });
  writeFileSync(join(inner, "package.json"), JSON.stringify({ name: "@example/inner" }));
  const importer = join(outer, "dist", "extensions", "mcp", "runtime.js");
  mkdirSync(dirname(importer), { recursive: true });
  writeFileSync(importer, "");

  const expected = join(inner, "package.json");
  assert.equal(resolvePackageJsonPath("@example/inner", importer), expected);
  assert.equal(findPackageJsonPath("@example/inner", pathToFileURL(importer).href), expected);
});

test("an unknown package resolves to nothing instead of an unrelated package.json", () => {
  assert.equal(findPackageJsonPath("@example/definitely-not-installed", projectPackageJson), undefined);
  assert.equal(resolvePackageJsonPath("@example/definitely-not-installed", projectPackageJson), undefined);
});

// The native call answers for a subpath too (the owning package.json), and it
// throws instead of returning undefined when nothing matches.
test("subpaths resolve to their owning package, and a dead base yields undefined", () => {
  const subpath = `${SDK}/dist/core/mcp-servers.js`;
  const native = findPackageJSON(subpath, pathToFileURL(projectPackageJson).href);
  assert.ok(native);
  assert.equal(findPackageJsonPath(subpath, projectPackageJson), native);
  // Both sides go through realpath: a worktree's node_modules is a symlink, and
  // the lexical path differs from the resolved one there.
  assert.equal(realpathSync(resolvePackageJsonPath(subpath, projectPackageJson)), realpathSync(native));

  assert.doesNotThrow(() => findPackageJsonPath(SDK, join(tmpdir(), "pi-web-absent-base", "package.json")));
  assert.equal(findPackageJsonPath(SDK, join(tmpdir(), "pi-web-absent-base", "package.json")), undefined);
});

/** Bundled .ts/.tsx files that take `findPackageJSON` as a named import, which is undefined on Bun. */
function findNamedFindPackageJSONImports(root) {
  const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const namedImport = /import\s[^;]*?from\s*["']node:module["']/gs;
  // Destructuring off a require is the same hazard; scanned per line, which covers
  // how this repo writes it (`const { x } = require("node:module")`).
  const namedRequire = /^[^;\n]*require\(\s*["']node:module["']\s*\)[^;\n]*/gm;
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry) && !entry.includes(".test.")) {
        const source = stripComments(readFileSync(path, "utf8"));
        const hazard = [...source.matchAll(namedImport), ...source.matchAll(namedRequire)]
          .some((match) => /\bfindPackageJSON\b/.test(match[0]));
        if (hazard) offenders.push(path);
      }
    }
  };
  walk(root);
  return offenders;
}

// app/…hooks/ are bundled: a named import of an export the runtime lacks turns
// into `undefined` in the built server only — prod on Bun ran every session into
// "(0, g.findPackageJSON) is not a function" while dev on Node stayed green.
test("bundled code reaches findPackageJSON only through lib/package-json-path.ts", () => {
  const offenders = ["app", "lib", "components", "hooks"].flatMap((dir) => findNamedFindPackageJSONImports(dir));
  assert.deepEqual(offenders, [], "use findPackageJsonPath() from lib/package-json-path.ts instead");
});

test("the findPackageJSON scan flags named imports and leaves property reads alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-findpkg-guard-"));
  const nested = join(dir, "lib", "probe");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "named.ts"), 'import { findPackageJSON } from "node:module";\n');
  writeFileSync(join(nested, "required.ts"), 'const { findPackageJSON } = require("node:module");\n');
  writeFileSync(join(nested, "commented.ts"), '// import { findPackageJSON } from "node:module";\nconst x = 1;\n');
  writeFileSync(join(nested, "safe.ts"), 'const m = process.getBuiltinModule("module");\nm.findPackageJSON("x", "y");\n');
  writeFileSync(join(nested, "named.test.ts"), 'import { findPackageJSON } from "node:module";\n');
  try {
    assert.deepEqual(findNamedFindPackageJSONImports(dir).map((path) => path.slice(dir.length + 1)).sort(), [
      join("lib", "probe", "named.ts"),
      join("lib", "probe", "required.ts"),
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const bunCheck = spawnSync("bun", ["--version"], { encoding: "utf8" });
const bunSkip = !bunCheck.error && bunCheck.status === 0 ? false : "bun is not installed";

test("Bun, which has no module.findPackageJSON, resolves the SDK anyway", { skip: bunSkip }, () => {
  const helper = pathToFileURL(join(process.cwd(), "lib", "package-json-path.ts")).href;
  const script = [
    `const found = await import(${JSON.stringify(helper)});`,
    `const path = found.findPackageJsonPath(${JSON.stringify(SDK)}, ${JSON.stringify(pathToFileURL(projectPackageJson).href)});`,
    "if (!path) { console.error('nothing resolved'); process.exit(1); }",
    "console.log(path);",
  ].join("\n");
  const run = spawnSync("bun", ["-e", script], { encoding: "utf8", cwd: process.cwd() });
  assert.equal(run.status, 0, run.stderr);
  const expected = findPackageJSON(SDK, pathToFileURL(projectPackageJson).href);
  assert.equal(realpathSync(run.stdout.trim()), realpathSync(expected));
});