import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSpec,
  nextDelay,
  packagePath,
  packageUrl,
  distTagsUrl,
  guessTarballUrl,
  probeSpec,
  waitForVisible,
  parseArgs,
} from "./wait-npm-visible.mjs";

const REG = "https://registry.example.test";

/** Minimal fetch double: handler(url, init) -> { status, body?, headers? }. */
function fetchDouble(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" });
    const r = handler(String(url), init) || { status: 404 };
    return {
      status: r.status,
      ok: r.status >= 200 && r.status < 300,
      headers: r.headers || new Headers(),
      json: async () => {
        if (r.body === undefined) throw new Error("no body");
        return r.body;
      },
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

test("parseSpec: scoped and plain names, optional version", () => {
  assert.deepEqual(parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4"), {
    raw: "@aiti-ai/pi-web@0.21.0-aiti.4", name: "@aiti-ai/pi-web", version: "0.21.0-aiti.4",
  });
  const bare = parseSpec("@aiti-ai/ext-shared");
  assert.equal(bare.name, "@aiti-ai/ext-shared");
  assert.equal(bare.version, "");
  assert.deepEqual(parseSpec("justget"), { raw: "justget", name: "justget", version: "" });
  assert.deepEqual(parseSpec("justget@1.2.3"), { raw: "justget@1.2.3", name: "justget", version: "1.2.3" });
  assert.deepEqual(parseSpec("justget@next"), { raw: "justget@next", name: "justget", version: "next" });
  assert.throws(() => parseSpec(""), /empty/);
  assert.throws(() => parseSpec("   "), /empty/);
});

test("nextDelay: short first, widens, then flat 300s", () => {
  assert.equal(nextDelay(0), 15000);
  assert.equal(nextDelay(1), 15000);
  assert.equal(nextDelay(2), 30000);
  assert.equal(nextDelay(3), 30000);
  assert.equal(nextDelay(4), 60000);
  assert.equal(nextDelay(5), 120000);
  assert.equal(nextDelay(6), 180000);
  assert.equal(nextDelay(7), 300000);
  assert.equal(nextDelay(50), 300000);
});

test("URL builders: scoped names keep @ and encode the slash", () => {
  assert.equal(packagePath("@aiti-ai/pi-web"), "@aiti-ai%2fpi-web");
  assert.equal(packagePath("justget"), "justget");
  assert.equal(packageUrl(REG, "@aiti-ai/pi-web"), `${REG}/@aiti-ai%2fpi-web`);
  assert.equal(packageUrl(`${REG}/`, "@aiti-ai/pi-web"), `${REG}/@aiti-ai%2fpi-web`);
  assert.equal(distTagsUrl(REG, "@aiti-ai/pi-web"), `${REG}/-/package/@aiti-ai%2fpi-web/dist-tags`);
  assert.equal(guessTarballUrl(REG, "@aiti-ai/pi-web", "1.0.0"), `${REG}/@aiti-ai%2fpi-web/-/pi-web-1.0.0.tgz`);
  assert.equal(guessTarballUrl(REG, "justget", "1.0.0"), `${REG}/justget/-/justget-1.0.0.tgz`);
});

test("probeSpec: an exact version needs the document and a fetchable tarball", async () => {
  const fetchImpl = fetchDouble((url, init) => {
    if (init.method === "HEAD") return { status: 200 };
    return {
      status: 200,
      body: { version: "0.21.0-aiti.4", dist: { tarball: `${REG}/@aiti-ai/pi-web/-/pi-web-0.21.0-aiti.4.tgz` } },
    };
  });
  const r = await probeSpec(fetchImpl, REG, parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4"));
  assert.equal(r.ok, true);
  assert.equal(r.resolvedVersion, "0.21.0-aiti.4");
  // The tarball HEAD carries a cache-buster, the document GET does not.
  const head = fetchImpl.calls.find((c) => c.method === "HEAD");
  assert.match(head.url, /\.tgz\?wait=/);
});

test("probeSpec: a 404 version document is 'missing' (the publish-time scan window)", async () => {
  const fetchImpl = fetchDouble(() => ({ status: 404 }));
  const r = await probeSpec(fetchImpl, REG, parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4"));
  assert.equal(r.ok, false);
  assert.match(r.reason, /version document missing/);
});

test("probeSpec: latest spec resolves through dist-tags", async () => {
  const fetchImpl = fetchDouble((url, init) => {
    if (url.endsWith("/dist-tags")) return { status: 200, body: { latest: "0.1.37", next: "0.1.38" } };
    if (init.method === "HEAD") return { status: 206 };
    return { status: 200, body: { version: "0.1.37" } }; // no dist.tarball -> guessed URL
  });
  const r = await probeSpec(fetchImpl, REG, parseSpec("@aiti-ai/ext-shared"));
  assert.equal(r.ok, true);
  assert.equal(r.resolvedVersion, "0.1.37");
  const head = fetchImpl.calls.find((c) => c.method === "HEAD");
  assert.equal(head.url.split("?")[0], `${REG}/@aiti-ai%2fext-shared/-/ext-shared-0.1.37.tgz`);
});

test("probeSpec: a version document that comes back as another version is not visible yet", async () => {
  const fetchImpl = fetchDouble(() => ({ status: 200, body: { version: "0.21.0-aiti.3" } }));
  const r = await probeSpec(fetchImpl, REG, parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4"));
  assert.equal(r.ok, false);
  assert.match(r.reason, /mismatch/);
});

test("probeSpec: a tarball 404 keeps the spec pending even when the document is served", async () => {
  const fetchImpl = fetchDouble((url, init) => {
    if (init.method === "HEAD") return { status: 404 };
    return { status: 200, body: { version: "0.21.0-aiti.4" } };
  });
  const r = await probeSpec(fetchImpl, REG, parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4"));
  assert.equal(r.ok, false);
  assert.match(r.reason, /tarball missing/);
});

test("probeSpec: 401/403 is fatal (permissions, not delay)", async () => {
  const fetchImpl = fetchDouble(() => ({ status: 401 }));
  const r = await probeSpec(fetchImpl, REG, parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4"));
  assert.equal(r.ok, false);
  assert.equal(r.fatal, true);
});

test("waitForVisible: retries with backoff until the version lands", async () => {
  let clock = 1_000_000;
  const sleeps = [];
  let probes = 0;
  const fetchImpl = fetchDouble((url, init) => {
    if (init.method === "HEAD") return { status: probes > 0 ? 200 : 404 };
    probes += 1;
    return probes === 1
      ? { status: 404 }
      : { status: 200, body: { version: "0.21.0-aiti.4" } };
  });
  const r = await waitForVisible([parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4")], {
    registry: REG,
    timeoutSec: 600,
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    log: () => {},
  });
  assert.equal(r.ok, true);
  assert.deepEqual(sleeps, [15000]);
  assert.ok(r.elapsedMs >= 15000);
});

test("waitForVisible: times out with a per-spec reason", async () => {
  let clock = 0;
  const sleeps = [];
  const fetchImpl = fetchDouble(() => ({ status: 404 }));
  const r = await waitForVisible([parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4")], {
    registry: REG,
    timeoutSec: 40,
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    log: () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.ok(sleeps.length >= 1);
  assert.ok(clock >= 40_000);
  assert.match(r.results[0].reason, /missing/);
});

test("waitForVisible: a fatal result stops immediately without more sleeps", async () => {
  let clock = 0;
  const sleeps = [];
  const fetchImpl = fetchDouble(() => ({ status: 403 }));
  const r = await waitForVisible([parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4")], {
    registry: REG,
    timeoutSec: 600,
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    log: () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(r.fatal, true);
  assert.deepEqual(sleeps, []);
});

test("waitForVisible: --once returns the current state without waiting", async () => {
  const fetchImpl = fetchDouble(() => ({ status: 404 }));
  const r = await waitForVisible([parseSpec("@aiti-ai/pi-web@0.21.0-aiti.4")], {
    registry: REG,
    once: true,
    fetchImpl,
    log: () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, false);
});

test("parseArgs: collects specs and rejects unknown flags", () => {
  const opts = parseArgs(["--spec", "@aiti-ai/pi-web@1.0.0", "--spec", "justget", "--timeout", "60", "--once", "--json"]);
  assert.deepEqual(opts.specs, ["@aiti-ai/pi-web@1.0.0", "justget"]);
  assert.equal(opts.timeoutSec, 60);
  assert.equal(opts.once, true);
  assert.equal(opts.json, true);
  assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
  assert.throws(() => parseArgs(["--spec"]), /needs a value/);
  assert.throws(() => parseArgs(["--timeout", "0"]), /positive/);
});
