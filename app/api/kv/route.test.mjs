import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const dataRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-kv-route-"));
const previousDataDir = process.env.PI_WEB_DATA_DIR;
process.env.PI_WEB_DATA_DIR = dataRoot;
// Same baseline as the other API-route tests: a host session widens the request gate.
for (const key of ["API_ALLOW_ORIGINS", "PI_WEB_BASE_DOMAIN", "PI_WEB_ALLOWED_HOSTS", "PI_WEB_HOSTNAME"]) delete process.env[key];

test.after(async () => {
  if (previousDataDir === undefined) delete process.env.PI_WEB_DATA_DIR;
  else process.env.PI_WEB_DATA_DIR = previousDataDir;
  await rm(dataRoot, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET, POST, dynamic } = await jiti.import("./route.ts");

const JSON_HEADERS = { host: "localhost", "Content-Type": "application/json" };

function get(category) {
  return GET(new Request(`http://localhost/api/kv${category === undefined ? "" : `?category=${encodeURIComponent(category)}`}`, { headers: { host: "localhost" } }));
}

function post(body, headers = JSON_HEADERS) {
  return POST(new Request("http://localhost/api/kv", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

test("GET answers an empty category and never creates it", async () => {
  assert.equal(dynamic, "force-dynamic");
  const response = await get("route.test");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true, category: "route.test", rev: 0, values: {} });
});

test("POST set answers the new revision and GET reads it back", async () => {
  const write = await post({ category: "route.test", ifRev: 0, ops: [{ op: "set", key: "a", value: [1, 2] }] });
  assert.equal(write.status, 200);
  assert.deepEqual(await write.json(), { ok: true, category: "route.test", rev: 1, values: { a: [1, 2] } });
  const read = await get("route.test");
  assert.deepEqual(await read.json(), { ok: true, category: "route.test", rev: 1, values: { a: [1, 2] } });
});

test("a stale ifRev answers 409 with the current snapshot", async () => {
  const response = await post({ category: "route.test", ifRev: 0, ops: [{ op: "set", key: "b", value: 2 }] });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.rev, 1);
  assert.deepEqual(body.values, { a: [1, 2] });
});

test("clear drops the values and bumps the revision", async () => {
  const cleared = await post({ category: "route.test", clear: true });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json()).values, {});
});

test("the route refuses bad categories, bodies and cross-origin callers", async () => {
  assert.equal((await get("Bad/Category")).status, 400);
  assert.equal((await get()).status, 400);
  assert.equal((await post({ category: "route.test" }, { host: "localhost" })).status, 415);
  assert.equal((await post("{not json")).status, 400);
  assert.equal((await post("x".repeat(1024 * 1024 + 10))).status, 413);
  assert.equal((await post({ category: "route.test", ops: [] })).status, 400);
  const untrusted = await POST(new Request("http://localhost/api/kv", {
    method: "POST",
    headers: { host: "localhost", "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ category: "route.test", clear: true }),
  }));
  assert.equal(untrusted.status, 403);
  const untrustedRead = await GET(new Request("http://localhost/api/kv?category=route.test", {
    headers: { host: "localhost", Origin: "https://evil.example" },
  }));
  assert.equal(untrustedRead.status, 403);
});