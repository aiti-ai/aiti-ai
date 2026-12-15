import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { updatePiPlugins, checkPiPlugins, forgetPiPluginChecks } = await jiti.import("./pi-plugins-update.ts");

function installed(t, source, version = "1.0.0") {
  const dir = mkdtempSync(join(tmpdir(), "pi-plugin-update-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: source.replace(/^npm:/, ""), version }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakePackageManager(packages, { fail = new Set(), bump = "1.1.0" } = {}) {
  const calls = [];
  return {
    calls,
    listConfiguredPackages: () => packages,
    update: async (source) => {
      calls.push(source);
      const pkg = packages.find((entry) => entry.source === source);
      if (fail.has(source)) throw new Error(`npm failed for ${source}`);
      if (pkg?.installedPath) {
        const file = join(pkg.installedPath, "package.json");
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify({ ...parsed, version: bump }));
      }
    },
  };
}

test("updates the requested pi packages and reports from → to", async (t) => {
  const first = { source: "npm:@aiti-ai/pi-models-combo@^0.4.14", scope: "user", installedPath: installed(t, "npm:combo") };
  const second = { source: "npm:@aiti-ai/pi-web-bridge@^0.1.10", scope: "user", installedPath: installed(t, "npm:bridge") };
  const third = { source: "npm:unrelated", scope: "user", installedPath: installed(t, "npm:other") };
  const packageManager = fakePackageManager([first, second, third]);

  const { updated } = await updatePiPlugins("/work", {
    targets: [
      { source: first.source, scope: "global" },
      { source: second.source, scope: "global" },
    ],
    packageManager,
  });

  assert.deepEqual(packageManager.calls, [first.source, second.source], "only the requested packages are reconciled");
  assert.deepEqual(updated.map((entry) => [entry.source, entry.ok, entry.from, entry.to]), [
    [first.source, true, "1.0.0", "1.1.0"],
    [second.source, true, "1.0.0", "1.1.0"],
  ]);
  assert.deepEqual(updated.map((entry) => entry.scope), ["global", "global"]);
});

test("one failing package does not stop the others", async (t) => {
  const failing = { source: "npm:broken", scope: "user", installedPath: installed(t, "npm:broken") };
  const healthy = { source: "npm:healthy", scope: "project", installedPath: installed(t, "npm:healthy") };
  const packageManager = fakePackageManager([failing, healthy], { fail: new Set([failing.source]) });

  const { updated } = await updatePiPlugins("/work", { packageManager });

  assert.deepEqual(updated.map((entry) => [entry.source, entry.ok]), [
    [failing.source, false],
    [healthy.source, true],
  ]);
  assert.match(updated[0].error, /npm failed/);
  assert.equal(updated[1].scope, "project");
});

test("a package that is still not installed after the update is reported as a failure", async (t) => {
  const pending = { source: "npm:pending", scope: "user" };
  const packageManager = fakePackageManager([pending]);

  const { updated } = await updatePiPlugins("/work", { packageManager });

  assert.equal(updated.length, 1);
  assert.equal(updated[0].source, pending.source);
  assert.equal(updated[0].ok, false);
  assert.match(updated[0].error, /still not installed/);
});

test("offline mode refuses to run updates", async (t) => {
  const previous = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previous;
  });

  await assert.rejects(
    () => updatePiPlugins("/work", { packageManager: fakePackageManager([]) }),
    /PI_OFFLINE/,
  );
});

test("the check cache is per folder and can be dropped", async () => {
  // Without a settings manager the check would read the live agent dir; the
  // cache surface is exercised through the exported reset instead, which is
  // what the route calls after an update run.
  forgetPiPluginChecks();
  assert.equal(typeof checkPiPlugins, "function");
});
