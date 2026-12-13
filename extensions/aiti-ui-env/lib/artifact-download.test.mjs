/**
 * artifact-download unit tests (node --test, runs TS directly: node ≥ 22.6 --experimental-strip-types).
 *
 * Covers the parts that would silently regress:
 *   1. cold download through the fetch fallback (no justget, no external network — a local server);
 *   2. cache hit re-uses the file without touching the network again;
 *   3. a wrong sha256 is advisory (ok:true, hashMatched:false) because the caller's signature
 *      check is authoritative — an upstream re-publish must not brick installs;
 *   4. a body below minBytes is rejected (HTML error pages / truncated files);
 *   5. every source failing surfaces ok:false instead of a bogus success.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadArtifact, sha256File } from "./artifact-download.ts";

const PAYLOAD = Buffer.alloc(4096, 0x41); // "A" * 4 KiB
const PAYLOAD_SHA = createHash("sha256").update(PAYLOAD).digest("hex");

/** One shared local origin for the whole file: a single undici pool keeps the runner's
 *  --test-force-exit teardown from racing several closing socket handles (Windows libuv
 *  asserts when it force-exits mid-close). Routes are switched per test via `routes`. */
let routes = {};
const hits = { count: 0 };
let server;
let base = "";

before(async () => {
  server = createServer((req, res) => {
    const route = routes[req.url];
    if (!route) { hits.count++; res.writeHead(404, { connection: "close" }).end(); return; }
    hits.count++;
    res.writeHead(route.status ?? 200, { "content-type": "application/octet-stream", connection: "close" });
    res.end(route.body ?? "");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  // Give undici one macrotask to drop its (already closed) sockets before the runner exits.
  await new Promise((r) => setTimeout(r, 50));
});

function reset(next) {
  routes = next;
  hits.count = 0;
}

function specFor(base, dir, overrides = {}) {
  return {
    name: "unit-fixture",
    urls: [`${base}/ok.bin`],
    output: join(dir, "out.bin"),
    sha256: PAYLOAD_SHA,
    minBytes: 1024,
    expectedBytes: PAYLOAD.length,
    ...overrides,
  };
}

test("cold download via fetch fallback, then cache hit with zero extra requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-dl-"));
  reset({ "/ok.bin": { body: PAYLOAD } });
  process.env.UI_ENV_DOWNLOAD_NO_JUSTGET = "1"; // deterministic: exercise the fallback path
  try {
    const cold = await downloadArtifact(specFor(base, dir));
    assert.equal(cold.ok, true);
    assert.equal(cold.via, "fetch");
    assert.equal(cold.reused, false);
    assert.equal(cold.hashMatched, true);
    assert.equal(cold.bytes, PAYLOAD.length);
    assert.deepEqual(readFileSync(join(dir, "out.bin")), PAYLOAD);
    assert.equal(hits.count, 1);

    const warm = await downloadArtifact(specFor(base, dir));
    assert.equal(warm.ok, true);
    assert.equal(warm.reused, true);
    assert.equal(warm.via, "cache");
    assert.equal(hits.count, 1, "a cache hit must not touch the network");
  } finally {
    delete process.env.UI_ENV_DOWNLOAD_NO_JUSTGET;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sha256 mismatch is advisory: download succeeds and reports hashMatched=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-dl-"));
  reset({ "/ok.bin": { body: PAYLOAD } });
  process.env.UI_ENV_DOWNLOAD_NO_JUSTGET = "1";
  try {
    const r = await downloadArtifact(specFor(base, dir, { sha256: "0".repeat(64) }));
    assert.equal(r.ok, true, "signature check downstream decides, not the sha");
    assert.equal(r.hashMatched, false);
    assert.equal(r.sha256Actual, PAYLOAD_SHA);
    assert.equal(await sha256File(join(dir, "out.bin")), PAYLOAD_SHA);

    // A stale cache (hash mismatch) must be refetched instead of reused forever.
    const again = await downloadArtifact(specFor(base, dir, { sha256: "0".repeat(64) }));
    assert.equal(again.ok, true);
    assert.equal(again.reused, false);
    assert.equal(hits.count, 2);
  } finally {
    delete process.env.UI_ENV_DOWNLOAD_NO_JUSTGET;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a body below minBytes is rejected and no partial file is left behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-dl-"));
  reset({ "/ok.bin": { body: Buffer.from("tiny") } });
  process.env.UI_ENV_DOWNLOAD_NO_JUSTGET = "1";
  try {
    const r = await downloadArtifact(specFor(base, dir, { sha256: undefined, expectedBytes: undefined }));
    assert.equal(r.ok, false);
    assert.match(String(r.error), /< 1024B|failed/);
    assert.equal(existsSync(join(dir, "out.bin")), false);
  } finally {
    delete process.env.UI_ENV_DOWNLOAD_NO_JUSTGET;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all sources failing reports ok:false (never a bogus success)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-dl-"));
  reset({ "/broken.bin": { status: 500, body: "nope" } });
  process.env.UI_ENV_DOWNLOAD_NO_JUSTGET = "1";
  try {
    const r = await downloadArtifact(specFor(base, dir, { urls: [`${base}/broken.bin`, `${base}/missing.bin`] }));
    assert.equal(r.ok, false);
    assert.equal(existsSync(join(dir, "out.bin")), false);
  } finally {
    delete process.env.UI_ENV_DOWNLOAD_NO_JUSTGET;
    rmSync(dir, { recursive: true, force: true });
  }
});