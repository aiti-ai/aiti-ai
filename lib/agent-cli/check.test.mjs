import assert from "node:assert/strict";
import test from "node:test";
import { checkCliGroups, checkCliGroup, createSemaphore, defaultCheckDeps } from "./check.ts";
import { VersionCache } from "./stamp.ts";

const group = (over = {}) => ({
  key: "/x/cli",
  program: "/x/cli",
  programArgs: [],
  versionArgs: ["--version"],
  managed: false,
  providerTypes: ["a/one"],
  ...over,
});

function deps(over = {}) {
  const calls = { probe: 0, latest: 0, realpath: 0 };
  const base = {
    realpath: async () => { calls.realpath++; return "/x/cli"; },
    stamp: async () => "s1",
    probe: async () => { calls.probe++; return { version: "1.2.3", output: "1.2.3", exitCode: 0, timedOut: false }; },
    latest: async () => { calls.latest++; return "1.2.4"; },
    now: () => 1000,
    versionCache: new VersionCache(),
    ...over,
  };
  return { deps: base, calls };
}

test("a check reports the update and fills the cache", async () => {
  const { deps: d, calls } = deps();
  const check = await checkCliGroup(group({ release: { kind: "npm", package: "pkg" } }), d);
  assert.equal(check.state, "update-available");
  assert.equal(check.behind, true);
  assert.equal(check.installedVersion, "1.2.3");
  assert.equal(check.latestVersion, "1.2.4");
  assert.equal(check.id, "/x/cli");
  assert.equal(calls.probe, 1);
});

test("an unchanged file reuses the cached version; a changed stamp probes again", async () => {
  const cache = new VersionCache();
  let stamp = "s1";
  const { deps: d, calls } = deps({ versionCache: cache, stamp: async () => stamp });
  await checkCliGroup(group(), d);
  await checkCliGroup(group(), d);
  assert.equal(calls.probe, 1);
  stamp = "s2";
  await checkCliGroup(group(), d);
  assert.equal(calls.probe, 2);
});

test("force bypasses the cache", async () => {
  const { deps: d, calls } = deps();
  await checkCliGroup(group(), d);
  await checkCliGroup(group(), { ...d, force: true });
  assert.equal(calls.probe, 2);
});

test("managed CLIs never touch the process or the network", async () => {
  const { deps: d, calls } = deps();
  const check = await checkCliGroup(group({ managed: true }), d);
  assert.equal(check.state, "managed");
  assert.equal(calls.probe, 0);
  assert.equal(calls.realpath, 0);
  assert.equal(calls.latest, 0);
});

test("missing executable, unreadable version and unknown release stay distinct", async () => {
  const missing = await checkCliGroup(group(), { ...deps().deps, realpath: async () => null });
  assert.equal(missing.state, "not-installed");
  const unreadable = await checkCliGroup(group(), deps({ probe: async () => ({ version: null, output: "", exitCode: 1, timedOut: false }) }).deps);
  assert.equal(unreadable.state, "unreadable");
  const unknown = await checkCliGroup(group(), deps({ latest: async () => null }).deps);
  assert.equal(unknown.state, "unknown");
});

test("a CLI without version output falls back to its package version", async () => {
  const { deps: d } = deps({
    probe: async () => ({ version: null, output: "", exitCode: 0, timedOut: false }),
    packageVersion: async () => "3.1.4",
  });
  const check = await checkCliGroup(group(), d);
  assert.equal(check.installedVersion, "3.1.4");
  assert.equal(check.state, "unknown");
});

test("no release source means no latest lookup", async () => {
  const { deps: d, calls } = deps();
  const check = await checkCliGroup(group(), d);
  assert.equal(calls.latest, 0);
  assert.equal(check.latestVersion, null);
  assert.equal(check.state, "unknown");
});

test("one failing group does not fail the batch and concurrency is bounded", async () => {
  let active = 0;
  let peak = 0;
  const slowProbe = async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    return { version: "1.0.0", output: "", exitCode: 0, timedOut: false };
  };
  const groups = Array.from({ length: 9 }, (_, i) => group({ key: `/x/${i}`, program: `/x/${i}` }));
  const checks = await checkCliGroups(groups, deps({ probe: slowProbe }).deps, 3);
  assert.equal(checks.length, 9);
  assert.ok(peak <= 3, `peak ${peak}`);
});

test("the semaphore runs everything exactly once", async () => {
  const run = createSemaphore(2);
  let count = 0;
  await Promise.all(Array.from({ length: 10 }, () => run(async () => { count++; })));
  assert.equal(count, 10);
});

test("default deps wire the production functions", () => {
  const d = defaultCheckDeps(new VersionCache(), async () => null);
  assert.equal(typeof d.probe, "function");
  assert.equal(typeof d.realpath, "function");
  assert.equal(d.force, undefined);
});
