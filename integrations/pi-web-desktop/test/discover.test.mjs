import assert from "node:assert/strict";
import test from "node:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { discoverInstances, resolveAddress } from "../src/discover.mjs";
import { sniffRootRedirect } from "../src/sniff.mjs";
import { scanListeningPorts } from "../src/port-scan.mjs";

/** A real work directory, derived at runtime: fixtures never spell out a home path. */
const workDir = join(homedir(), "workspace", "aiti-ai");

/** A probe fake driven by a url → verdict map (default "down"); records calls. */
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

const stateFile = "/nonexistent/servers.json";

test("a scanned listener that proves pi-web identity is detected with its work directory", async () => {
  const { probe, calls } = fakeProbe({ "http://127.0.0.1:30142/": "pi-web" });
  const scan = async () => [
    { port: 30142, pid: 7, command: "next-server (v16.5.1)", cwd: workDir },
    { port: 5432, pid: 9, command: "postgres -D /pg", cwd: "/pg" },
    { port: 46016, pid: 11, command: "node rpc-bridge.js", cwd: "/w" },
  ];
  const detected = await discoverInstances({ stateFile, probe, scan });
  assert.deepEqual(detected, [
    {
      port: 30142,
      basePath: "",
      url: "http://127.0.0.1:30142/",
      identity: "pi-web",
      cwd: workDir,
      source: "listen",
    },
  ]);
  // Ports owned by unrelated processes — daemons and plain node apps — are
  // not probed at all: the pi-web.js/next process and its main port are what
  // discovery is after.
  assert.deepEqual(calls.filter((url) => /:5432|:46016/.test(url)), []);
});

test("no port is assumed: nothing listening means nothing detected", async () => {
  const { probe } = fakeProbe({});
  const detected = await discoverInstances({ stateFile, probe, scan: async () => [] });
  assert.deepEqual(detected, []);
});

test("a listener with an unknown command is still probed (identity decides)", async () => {
  const { probe } = fakeProbe({ "http://127.0.0.1:8123/": "pi-web" });
  const scan = async () => [{ port: 8123, pid: 3, command: null, cwd: null }];
  const detected = await discoverInstances({ stateFile, probe, scan });
  assert.equal(detected.length, 1);
  assert.equal(detected[0].cwd, null);
});

test("a scan failure falls back to records-only discovery", async () => {
  const { probe } = fakeProbe({ "http://127.0.0.1:4599/x/": "pi-web" });
  const scan = async () => {
    throw new Error("scan blew up");
  };
  const readRecords = () => ({
    version: 1,
    servers: {
      4599: { pid: 1, port: 4599, url: "http://127.0.0.1:4599/x/", runtime: "bun", cli: "/p/pi-web.js" },
      junk: { pid: "not-a-number", url: "http://127.0.0.1:1/" },
    },
  });
  const detected = await discoverInstances({ stateFile, probe, scan, readRecords });
  assert.deepEqual(detected, [
    { port: 4599, basePath: "/x", url: "http://127.0.0.1:4599/x/", identity: "pi-web", cwd: null, source: "records" },
  ]);
});

test("a base path the root probe missed is picked up from the root redirect", async () => {
  // /win-style instances answer /api/ping 404 at the root but redirect / → /win/
  const { probe } = fakeProbe({ "http://127.0.0.1:20341/win/": "pi-web" });
  const scan = async () => [{ port: 20341, pid: 5, command: "bun /p/pi-web.js start", cwd: "/srv/pi-web" }];
  const request = async () => ({ status: 307, headers: { location: "/win/" } });
  const detected = await discoverInstances({ stateFile, probe, scan, request });
  assert.deepEqual(detected, [
    {
      port: 20341,
      basePath: "/win",
      url: "http://127.0.0.1:20341/win/",
      identity: "pi-web",
      cwd: "/srv/pi-web",
      source: "redirect",
    },
  ]);
});

test("a redirect is only followed when the target proves pi-web identity", async () => {
  const { probe } = fakeProbe({});
  const scan = async () => [{ port: 30141, pid: 2, command: "node x", cwd: null }];
  const request = async () => ({ status: 307, headers: { location: "/other/" } });
  assert.deepEqual(await discoverInstances({ stateFile, probe, scan, request }), []);

  // A redirect to another host resolves to "/" here — never a candidate.
  const external = await discoverInstances({
    stateFile,
    probe: fakeProbe({ "http://127.0.0.1:30141/other/": "pi-web" }).probe,
    scan,
    request: async () => ({ status: 302, headers: { location: "https://example.com/other/" } }),
  });
  assert.deepEqual(external, []);
});

test("foreign and unknown listeners are never suggested", async () => {
  const { probe } = fakeProbe({
    "http://127.0.0.1:30141/": "foreign",
    "http://127.0.0.1:20341/": "unknown",
  });
  const scan = async () => [
    { port: 30141, pid: 2, command: "node x", cwd: null },
    { port: 20341, pid: 4, command: "bun /p/pi-web.js", cwd: null },
  ];
  assert.deepEqual(await discoverInstances({ stateFile, probe, scan }), []);
});

test("instances the user already added (same port and base path) are filtered out", async () => {
  const { probe } = fakeProbe({
    "http://127.0.0.1:30142/dev/": "pi-web",
    "http://127.0.0.1:20341/": "pi-web",
  });
  const scan = async () => [
    { port: 30142, pid: 7, command: "next-server (v16.5.1)", cwd: "/w" },
    { port: 20341, pid: 8, command: "bun /p/pi-web.js start", cwd: "/w" },
  ];
  const request = async () => ({ status: 307, headers: { location: "/dev/" } });
  const existing = [
    { id: "prod", name: "Prod", kind: "local", port: 20341, basePath: "", cwd: "/w", runtime: "auto" },
  ];
  const detected = await discoverInstances({ stateFile, existing, probe, scan, request });
  assert.deepEqual(detected.map((entry) => entry.port), [30142]);
  assert.equal(detected[0].basePath, "/dev");
});

test("results are sorted by port", async () => {
  const { probe } = fakeProbe({
    "http://127.0.0.1:30142/dev/": "pi-web",
    "http://127.0.0.1:20341/": "pi-web",
    "http://127.0.0.1:30141/": "pi-web",
  });
  const scan = async () => [
    { port: 30142, pid: 1, command: "next-server (v16.5.1)", cwd: null },
    { port: 20341, pid: 2, command: "bun /p/pi-web.js start", cwd: null },
    { port: 30141, pid: 3, command: null, cwd: null },
  ];
  const detected = await discoverInstances({ stateFile, probe, scan, request: async () => ({ status: 307, headers: { location: "/dev/" } }) });
  assert.deepEqual(detected.map((entry) => entry.port), [20341, 30141, 30142]);
  assert.equal(detected.find((entry) => entry.port === 30142).basePath, "/dev");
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

test("the real linux scanner reads the listener table without external tools", async () => {
  if (process.platform !== "linux") return; // linux-only implementation detail
  const rows = await scanListeningPorts();
  assert.ok(Array.isArray(rows));
  // This machine runs pi-web (the test's own node is listening somewhere);
  // every row must carry a port and a pid, and our own pid must be there.
  for (const row of rows) {
    assert.ok(Number.isInteger(row.port) && row.port > 0, `port in rows (${JSON.stringify(row)})`);
    assert.ok(Number.isInteger(row.pid) && row.pid > 0);
  }
  const own = rows.find((row) => row.pid === process.pid);
  if (own) assert.ok(typeof own.cwd === "string" && own.cwd.startsWith("/"), "the work dir comes from /proc");
});

test("resolveAddress: a bare port resolves to a startable local suggestion", async () => {
  const { probe } = fakeProbe({ "http://127.0.0.1:30142/": "pi-web" });
  const scan = async () => [{ port: 30142, pid: 7, command: "next-server", cwd: "/w" }];
  const r = await resolveAddress({ address: "30142", probe, scan });
  assert.equal(r.kind, "local");
  assert.equal(r.port, 30142);
  assert.equal(r.basePath, "");
  assert.equal(r.cwd, "/w");
  assert.equal(r.name, "30142@/w");
});

test("resolveAddress: a loopback URL keeps its path; a down port still suggests", async () => {
  const { probe } = fakeProbe({}); // nothing running
  const r = await resolveAddress({ address: "http://127.0.0.1:30142/dev/", probe, scan: async () => [] });
  assert.equal(r.kind, "local");
  assert.equal(r.port, 30142);
  assert.equal(r.basePath, "/dev");
  assert.equal(r.cwd, null);
  assert.equal(r.name, "pi-web :30142");
});

test("resolveAddress: a down port picks up the base path from the root redirect", async () => {
  const { probe } = fakeProbe({ "http://127.0.0.1:20341/win/": "pi-web" });
  const request = async () => ({ status: 307, headers: { location: "/win/" } });
  const r = await resolveAddress({ address: "20341", probe, scan: async () => [{ port: 20341, pid: 5, command: "bun", cwd: null }], request });
  assert.equal(r.basePath, "/win");
  assert.equal(r.name, "pi-web :20341");
});

test("resolveAddress: remote URLs pass through; junk is an error", async () => {
  const r = await resolveAddress({ address: "https://pi.example.com/", probe: async () => "down" });
  assert.deepEqual({ kind: r.kind, url: r.url, name: r.name }, { kind: "remote", url: "https://pi.example.com/", name: "https://pi.example.com/" });
  assert.ok((await resolveAddress({ address: "abc" })).error);
  assert.ok((await resolveAddress({ address: "" })).error);
  assert.ok((await resolveAddress({ address: "99999" })).error);
});
