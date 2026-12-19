import assert from "node:assert/strict";
import test from "node:test";
import { discoverInstances, portHint, probeCandidates, sniffRootRedirect, WELL_KNOWN_PORTS } from "../src/discover.mjs";

/** A probe fake driven by a url → verdict map (default "down"). */
function fakeProbe(map = {}) {
  const calls = [];
  return {
    calls,
    probe: async (url) => {
      calls.push(url);
      const key = url.replace(/\/$/, "");
      for (const [pattern, verdict] of Object.entries(map)) {
        if (key === pattern.replace(/\/$/, "")) return verdict;
      }
      return "down";
    },
  };
}

test("a base path the table does not know is picked up from the root redirect", async () => {
  // /win-style instances (24/23 machines) answer /api/ping 404 at the root but
  // redirect / → /win/ — the redirect names the base path to check.
  const { probe } = fakeProbe({ "http://127.0.0.1:20341/win/": "pi-web" });
  const request = async () => ({ status: 307, headers: { location: "/win/" } });
  const detected = await discoverInstances({ stateFile, probe, request });
  assert.deepEqual(detected, [
    { port: 20341, basePath: "/win", url: "http://127.0.0.1:20341/win/", identity: "pi-web", hint: null, source: "redirect" },
  ]);
});

test("a redirect is only followed when the target proves pi-web identity", async () => {
  const { probe } = fakeProbe({});
  const request = async () => ({ status: 307, headers: { location: "/other/" } });
  const detected = await discoverInstances({ stateFile, probe, request });
  assert.equal(detected.length, 0);

  // A redirect to another host resolves to "/" here — never a candidate.
  const external = await discoverInstances({
    stateFile,
    probe: fakeProbe({ "http://127.0.0.1:20341/other/": "pi-web" }).probe,
    request: async () => ({ status: 302, headers: { location: "https://example.com/other/" } }),
  });
  assert.equal(external.length, 0);
});

test("sniffRootRedirect ignores non-redirect answers and junk targets", async () => {
  const ok = await sniffRootRedirect(1, { request: async () => ({ status: 307, headers: { location: "/win/" } }) });
  assert.equal(ok, "/win");
  const absolute = await sniffRootRedirect(1, { request: async () => ({ status: 307, headers: { location: "http://127.0.0.1:1/win" } }) });
  assert.equal(absolute, "/win");
  assert.equal(await sniffRootRedirect(1, { request: async () => ({ status: 200, headers: {} }) }), null);
  assert.equal(await sniffRootRedirect(1, { request: async () => ({ status: 307, headers: { location: "/" } }) }), null);
  assert.equal(await sniffRootRedirect(1, { request: async () => ({ status: 307, headers: {} }) }), null);
  assert.equal(await sniffRootRedirect(1, { request: async () => null }), null);
  assert.equal(await sniffRootRedirect(1, { request: async () => { throw new Error("down"); } }), null);
});

const stateFile = "/nonexistent/servers.json";

test("well-known prod instance at the root is detected", async () => {
  const { probe, calls } = fakeProbe({ "http://127.0.0.1:20341/": "pi-web" });
  const detected = await discoverInstances({ stateFile, probe });
  assert.deepEqual(detected, [
    { port: 20341, basePath: "", url: "http://127.0.0.1:20341/", identity: "pi-web", hint: "prod", source: "well-known" },
  ]);
  // Candidates include the launch-record pass first, then the well-known table
  // with its base-path preference (dev under /dev first).
  assert.ok(calls.includes("http://127.0.0.1:30142/dev/"));
  assert.ok(calls.includes("http://127.0.0.1:30142/"));
});

test("dev instance answering only under /dev is detected with its base path", async () => {
  const { probe } = fakeProbe({ "http://127.0.0.1:30142/dev/": "pi-web" });
  const detected = await discoverInstances({ stateFile, probe });
  assert.deepEqual(detected, [
    { port: 30142, basePath: "/dev", url: "http://127.0.0.1:30142/dev/", identity: "pi-web", hint: "dev", source: "well-known" },
  ]);
});

test("foreign and unknown listeners are never suggested", async () => {
  const { probe } = fakeProbe({
    "http://127.0.0.1:30141/": "foreign",
    "http://127.0.0.1:20341/": "unknown",
  });
  const detected = await discoverInstances({ stateFile, probe });
  assert.equal(detected.length, 0);
});

test("instances the user already added (same port and base path) are filtered out", async () => {
  const { probe } = fakeProbe({
    "http://127.0.0.1:20341/": "pi-web",
    "http://127.0.0.1:30142/dev/": "pi-web",
  });
  const existing = [
    { id: "prod", name: "Prod", kind: "local", port: 20341, basePath: "", cwd: "/home/user", runtime: "auto" },
  ];
  const detected = await discoverInstances({ stateFile, existing, probe });
  assert.deepEqual(detected.map((entry) => entry.port), [30142]);
});

test("launch records add candidate ports with their base path", async () => {
  const { probe } = fakeProbe({ "http://127.0.0.1:4599/x/": "pi-web" });
  const readRecords = () => ({
    version: 1,
    servers: {
      4599: { pid: 1, port: 4599, url: "http://127.0.0.1:4599/x/", runtime: "bun", cli: "/p/pi-web.js" },
      junk: { pid: "not-a-number", url: "http://127.0.0.1:1/" },
    },
  });
  const detected = await discoverInstances({ stateFile, probe, readRecords });
  assert.deepEqual(detected, [
    { port: 4599, basePath: "/x", url: "http://127.0.0.1:4599/x/", identity: "pi-web", hint: null, source: "records" },
  ]);
});

test("results are sorted by port; probeCandidates keeps one hit per port", async () => {
  const { probe } = fakeProbe({
    "http://127.0.0.1:30142/dev/": "pi-web",
    "http://127.0.0.1:20341/": "pi-web",
    "http://127.0.0.1:30141/": "pi-web",
  });
  const detected = await discoverInstances({ stateFile, probe });
  assert.deepEqual(detected.map((entry) => entry.port), [20341, 30141, 30142]);
  assert.equal(detected.find((entry) => entry.port === 30142).basePath, "/dev");
});

test("probeCandidates reports the first matching path per port only", async () => {
  const { probe, calls } = fakeProbe({
    "http://127.0.0.1:30142/dev/": "pi-web",
    "http://127.0.0.1:30142/": "pi-web",
  });
  const hits = await probeCandidates([{ port: 30142, basePath: "/dev", hint: "dev" }, { port: 30142, basePath: "", hint: "dev" }], { probe });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].basePath, "/dev");
  assert.equal(calls.length, 2);
});

test("portHint names only the preferred shape of a well-known port", () => {
  assert.equal(portHint(30141, ""), "desktop");
  assert.equal(portHint(30142, "/dev"), "dev");
  assert.equal(portHint(30142, ""), null);
  assert.equal(portHint(20341, ""), "prod");
  assert.equal(portHint(8080, ""), null);
});

test("the well-known table matches the launcher's own defaults", () => {
  assert.deepEqual(WELL_KNOWN_PORTS.map((entry) => entry.port), [30141, 30142, 20341]);
});
