// Unit tests for the server-internet monitor (lib/server-internet.ts).
//
// Contract:
//   - any HTTP response (4xx included) proves reachability; transport failures don't;
//   - two consecutive failed rounds broadcast "down", one success recovers;
//   - env override > settings.json networkProbeUrl > built-in 204 endpoints;
//   - provider transport-error messages trigger a (coalesced) confirmation probe;
//     provider API errors do not.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });

const originalFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
const originalEnv = {
  probe: process.env.PIWEB_NETWORK_PROBE_URL,
  agentDir: process.env.PI_CODING_AGENT_DIR,
};

function setEnv(env) {
  if (env.probe === undefined) delete process.env.PIWEB_NETWORK_PROBE_URL;
  else process.env.PIWEB_NETWORK_PROBE_URL = env.probe;
  if (env.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = env.agentDir;
}

function restoreEnv() {
  setEnv(originalEnv);
  if (originalFetch) Object.defineProperty(globalThis, "fetch", originalFetch);
  else delete globalThis.fetch;
}

function makeAgentDir(settings) {
  const dir = mkdtempSync(join(tmpdir(), "piweb-server-internet-"));
  if (settings) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings), "utf8");
  return dir;
}

function stubFetch(impl) {
  const calls = [];
  Object.defineProperty(globalThis, "fetch", {
    value: (url, init) => {
      calls.push(String(url));
      return impl(String(url), init);
    },
    configurable: true,
    writable: true,
  });
  return calls;
}

function okResponse(status = 204) {
  return Promise.resolve({ status, body: null });
}

async function freshLib() {
  const lib = await jiti.import("./server-internet.ts");
  lib.resetServerInternetForTests();
  return lib;
}

test("any HTTP response counts as reachable, 4xx included; defaults are used without an override", async () => {
  const agentDir = makeAgentDir();
  setEnv({ probe: undefined, agentDir });
  const calls = stubFetch(() => okResponse(404));
  const lib = await freshLib();
  try {
    const state = await lib.probeServerInternetNow();
    assert.equal(state, "online");
    assert.deepEqual(calls, [...lib.DEFAULT_PROBE_URLS]);
  } finally {
    lib.resetServerInternetForTests();
    restoreEnv();
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("two failed rounds broadcast down; one success recovers", async () => {
  const agentDir = makeAgentDir();
  setEnv({ probe: "http://127.0.0.1:9/probe", agentDir });
  let reachable = false;
  stubFetch(() => (reachable ? okResponse() : Promise.reject(new TypeError("fetch failed"))));
  const lib = await freshLib();
  try {
    const states = [];
    lib.onServerInternetChange((state) => states.push(state));

    assert.equal(await lib.probeServerInternetNow(), "online", "a single failed round must not raise the banner");
    assert.deepEqual(states, []);
    assert.equal(await lib.probeServerInternetNow(), "down");
    assert.deepEqual(states, ["down"]);

    reachable = true;
    assert.equal(await lib.probeServerInternetNow(), "online");
    assert.deepEqual(states, ["down", "online"]);
  } finally {
    lib.resetServerInternetForTests();
    restoreEnv();
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("env override replaces the default list; settings override applies when env is unset", async () => {
  const agentDir = makeAgentDir({ networkProbeUrl: "https://probe.example/generate_204" });
  setEnv({ probe: "http://127.0.0.1:8/probe", agentDir });
  const calls = stubFetch(() => okResponse());
  const lib = await freshLib();
  try {
    await lib.probeServerInternetNow();
    assert.deepEqual(calls, ["http://127.0.0.1:8/probe"]);

    calls.length = 0;
    setEnv({ probe: undefined, agentDir });
    await lib.probeServerInternetNow();
    assert.deepEqual(calls, ["https://probe.example/generate_204"]);
  } finally {
    lib.resetServerInternetForTests();
    restoreEnv();
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("provider transport errors trigger one confirmation probe; API errors do not", async () => {
  const agentDir = makeAgentDir();
  setEnv({ probe: "http://127.0.0.1:7/probe", agentDir });
  const calls = stubFetch(() => Promise.reject(new TypeError("fetch failed: getaddrinfo ENOTFOUND api.anthropic.com")));
  const lib = await freshLib();
  try {
    lib.noteProviderNetworkFailure("400 invalid_request_error: messages: role invalid");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 0, "a provider API error must not probe");

    lib.noteProviderNetworkFailure("Connection error.: fetch failed: getaddrinfo ENOTFOUND api.anthropic.com");
    await lib.probeServerInternetNow(); // joins the probe the trigger started
    assert.equal(calls.length, 1, "trigger and manual probe are coalesced");
  } finally {
    lib.resetServerInternetForTests();
    restoreEnv();
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("classification and URL validation", async () => {
  const agentDir = makeAgentDir();
  setEnv({ probe: undefined, agentDir });
  const lib = await freshLib();
  try {
    for (const message of [
      "fetch failed",
      "connect ECONNREFUSED 127.0.0.1:1234",
      "getaddrinfo ENOTFOUND api.openai.com",
      "request timed out (ETIMEDOUT)",
      "UND_ERR_CONNECT_TIMEOUT",
      "socket hang up",
      "self-signed certificate in certificate chain",
    ]) {
      assert.equal(lib.looksLikeProviderNetworkError(message), true, message);
    }
    for (const message of [
      "400 invalid_request_error",
      "401 authentication failed",
      "429 rate limit exceeded",
      undefined,
    ]) {
      assert.equal(lib.looksLikeProviderNetworkError(message), false, String(message));
    }

    assert.equal(lib.parseProbeUrl("https://example.com/generate_204"), "https://example.com/generate_204");
    assert.equal(lib.parseProbeUrl("http://10.0.0.2/health"), "http://10.0.0.2/health");
    assert.equal(lib.parseProbeUrl("ftp://example.com/file"), undefined);
    assert.equal(lib.parseProbeUrl(""), undefined);
    assert.equal(lib.parseProbeUrl(42), undefined);
  } finally {
    lib.resetServerInternetForTests();
    restoreEnv();
    rmSync(agentDir, { recursive: true, force: true });
  }
});
