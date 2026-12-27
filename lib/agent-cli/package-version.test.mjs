import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPackageVersionFromPath } from "./package-version.ts";

const root = mkdtempSync(join(tmpdir(), "agent-cli-pkg-"));
test.after(() => rmSync(root, { recursive: true, force: true }));

test("walks up from the executable to its package.json", async () => {
  const pkg = join(root, "node_modules", "@scope", "cli");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "2.3.4" }));
  writeFileSync(join(pkg, "dist", "index.js"), "");
  assert.equal(await readPackageVersionFromPath(join(pkg, "dist", "index.js")), "2.3.4");
});

test("ignores malformed versions and missing package files", async () => {
  const pkg = join(root, "bad");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "not-a-version" }));
  writeFileSync(join(pkg, "cli.js"), "");
  assert.equal(await readPackageVersionFromPath(join(pkg, "cli.js")), null);
  assert.equal(await readPackageVersionFromPath(join(root, "empty", "x.js")), null);
});
