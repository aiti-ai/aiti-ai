import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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