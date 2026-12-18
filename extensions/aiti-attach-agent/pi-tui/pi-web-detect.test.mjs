/**
 * probePiWeb — the one-shot reachability probe behind the /web setup form.
 *
 * Extracts the exported helper straight from pi-web-bridge.ts
 * (stripTypeScriptTypes) so the test pins the shipped implementation, with an
 * injected fetch: no network, no timers, no real pi-web needed.
 *
 * Run: node --test extensions/aiti-attach-agent/pi-tui/pi-web-detect.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("export async function probePiWeb(");
assert.ok(start >= 0, "probePiWeb must be exported from pi-web-bridge.ts");
const end = src.indexOf("\n}\n", start) + 3;
assert.ok(end > start, "probePiWeb must close at module top level");
const body = stripTypeScriptTypes(src.slice(start, end).replace("export ", ""), { mode: "strip" });
const probePiWeb = new Function(`${body}; return probePiWeb;`)();

const portStart = src.indexOf("export function portInUse(");
assert.ok(portStart >= 0, "portInUse must be exported from pi-web-bridge.ts");
const portEnd = src.indexOf("\n}\n", portStart) + 3;
const portBody = stripTypeScriptTypes(src.slice(portStart, portEnd).replace("export ", ""), { mode: "strip" });
const portInUse = new Function("createConnection", `${portBody}; return portInUse;`)(createConnection);

/** fetch stub: records every URL, answers ok only for the given prefixes. */
function stubFetch(reachable = []) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const hit = reachable.some((prefix) => url.startsWith(prefix));
    return { ok: hit, status: hit ? 200 : 503 };
  };
  return { impl, calls };
}

test("candidates are trimmed, de-duplicated and lose their trailing slash", async () => {
  const { impl, calls } = stubFetch();
  const out = await probePiWeb([" http://a:1/ ", "http://a:1", "", "http://b:2"], { fetchImpl: impl });
  assert.deepEqual(out.checked, ["http://a:1", "http://b:2"]);
  assert.deepEqual(calls.map((c) => c.url).sort(), ["http://a:1/api/ping", "http://b:2/api/ping"]);
});

test("the first reachable candidate wins, in candidate order", async () => {
  const { impl } = stubFetch(["http://b:2"]);
  const out = await probePiWeb(["http://a:1", "http://b:2", "http://c:3"], { fetchImpl: impl });
  assert.equal(out.reachable, "http://b:2");
  assert.deepEqual(out.checked, ["http://a:1", "http://b:2", "http://c:3"]);
});

test("nothing reachable: no reachable field, every candidate still reported", async () => {
  const { impl } = stubFetch();
  const out = await probePiWeb(["http://a:1"], { fetchImpl: impl });
  assert.equal("reachable" in out, false);
  assert.deepEqual(out.checked, ["http://a:1"]);
});

test("one request per candidate, each carrying an abort signal (no retries, no polling)", async () => {
  const { impl, calls } = stubFetch();
  await probePiWeb(["http://a:1", "http://a:1", "http://b:2"], { fetchImpl: impl });
  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.init?.signal instanceof AbortSignal);
});

test("a throwing fetch is contained: other candidates still decide", async () => {
  const impl = async (url) => {
    if (url.startsWith("http://boom")) throw new Error("ECONNREFUSED");
    return { ok: true, status: 200 };
  };
  const out = await probePiWeb(["http://boom:1", "http://ok:2"], { fetchImpl: impl });
  assert.equal(out.reachable, "http://ok:2");
});

test("empty candidates: no fetch at all", async () => {
  const { impl, calls } = stubFetch();
  const out = await probePiWeb(["", "  "], { fetchImpl: impl });
  assert.deepEqual(out, { checked: [] });
  assert.equal(calls.length, 0);
});

test("portInUse: true while a listener holds the port, false after it closes", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  assert.equal(await portInUse(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await portInUse(port), false);
});
