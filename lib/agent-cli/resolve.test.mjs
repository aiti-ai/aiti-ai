import assert from "node:assert/strict";
import test from "node:test";
import { groupCliDeclarations, normalizeProgram, regroupByRealPath } from "./resolve.ts";

const cli = (program, extra = {}) => ({ program, ...extra });

test("normalizes quotes and Windows case", () => {
  assert.equal(normalizeProgram(' "C:\\Tools\\OMP.EXE" ', "win32"), "c:\\tools\\omp.exe");
  assert.equal(normalizeProgram("/usr/bin/omp", "linux"), "/usr/bin/omp");
  assert.equal(normalizeProgram("   ", "linux"), "");
});

test("groups providers sharing one executable and merges their metadata", () => {
  const groups = groupCliDeclarations([
    { providerType: "b/one", cli: cli("/x/cli", { release: { kind: "none" } }) },
    {
      providerType: "a/two",
      cli: cli("/x/cli", {
        release: { kind: "npm", package: "pkg" },
        update: { kind: "self", args: ["update"] },
        installHint: "npm i -g pkg",
        versionArgs: ["--version", "--json"],
      }),
    },
    { providerType: "c/three", cli: cli("/x/cli", { managed: true }) },
    { providerType: "d/four", cli: cli("") },
  ]);
  assert.equal(groups.length, 1);
  const [group] = groups;
  assert.deepEqual(group.providerTypes, ["a/two", "b/one", "c/three"]);
  assert.deepEqual(group.release, { kind: "npm", package: "pkg" });
  assert.deepEqual(group.update, { kind: "self", args: ["update"] });
  assert.deepEqual(group.versionArgs, ["--version", "--json"]);
  assert.equal(group.installHint, "npm i -g pkg");
  assert.equal(group.managed, true);
});

test("keeps separate executables apart and defaults version args", () => {
  const groups = groupCliDeclarations([
    { providerType: "a/one", cli: cli("/a") },
    { providerType: "b/two", cli: cli("/b") },
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].versionArgs, ["--version"]);
  assert.deepEqual(groups[0].programArgs, []);
  assert.equal(groups[0].managed, false);
});

test("re-groups symlinked shims by real path", () => {
  const groups = groupCliDeclarations([
    { providerType: "a/one", cli: cli("/shim/a") },
    { providerType: "b/two", cli: cli("/shim/b") },
    { providerType: "c/three", cli: cli("/missing") },
  ]);
  const real = new Map([["/shim/a", "/real/cli"], ["/shim/b", "/real/cli"]]);
  const out = regroupByRealPath(groups, (g) => real.get(g.program) ?? null);
  assert.equal(out.length, 2);
  const merged = out.find((g) => g.realPath === "/real/cli");
  assert.deepEqual(merged?.providerTypes, ["a/one", "b/two"]);
  assert.equal(out.find((g) => g.program === "/missing")?.realPath, null);
});
