/**
 * deploy-target unit tests (node --test).
 *
 * Pins the 2026-11-30 incident: `deploy-all --only aiti-containers --prod` never forwarded
 * `--prod` to the extension's own deploy script, so the child script kept its dev-only
 * behaviour and the prod tree stayed empty. The flag contract now lives here and deploy-all
 * forwards it to every child: default = both trees, --prod = prod only, --dev = dev only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parseDeployTarget, deployTrees } from "./deploy-target.mjs";

test("no flag selects dev + prod", () => {
  const trees = deployTrees("demo", { argv: [], home: "/home/u" });
  assert.deepEqual(trees.map((t) => t.name), ["dev", "prod"]);
  assert.equal(trees[0].dir, join("/home/u", ".pi", "web-dev", "extensions", "demo"));
  assert.equal(trees[0].repo, join("/home/u", ".pi", "web-dev", "extensions"));
  assert.equal(trees[1].dir, join("/home/u", ".pi", "web", "extensions", "demo"));
});

test("--prod selects the prod tree only", () => {
  const trees = deployTrees("demo", { argv: ["--prod"], home: "/home/u" });
  assert.deepEqual(trees.map((t) => t.name), ["prod"]);
  assert.equal(trees[0].dir, join("/home/u", ".pi", "web", "extensions", "demo"));
});

test("--dev selects the dev tree only", () => {
  const trees = deployTrees("demo", { argv: ["--dev"], home: "/home/u" });
  assert.deepEqual(trees.map((t) => t.name), ["dev"]);
});

test("--prod --dev is rejected instead of silently picking one", () => {
  assert.equal(parseDeployTarget(["--prod", "--dev"]).error !== undefined, true);
  assert.throws(() => deployTrees("demo", { argv: ["--prod", "--dev"] }), /mutually exclusive/);
});

test("unrelated flags do not change the target", () => {
  assert.deepEqual(deployTrees("demo", { argv: ["--no-reload"], home: "/home/u" }).map((t) => t.name), ["dev", "prod"]);
});
