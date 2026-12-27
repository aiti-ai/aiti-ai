/**
 * aiti-drawio-selfhost static route tests.
 * Run: node --test extensions/aiti-drawio-selfhost/server/drawio-static.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  parseDrawioRoute,
  isSafeRelativePath,
  drawioPublicBase,
  buildPreConfigSuffix,
  handleDrawioRequest,
  EXT_ID,
} = await import("./drawio-static.ts");

const BASE = `/dev/api/extensions/${EXT_ID}/drawio`;

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), "drawio-static-"));
  const vendor = join(root, "vendor");
  const preview = join(root, "preview.html");
  await mkdir(join(vendor, "js"), { recursive: true });
  await mkdir(join(vendor, "styles"), { recursive: true });
  await mkdir(join(vendor, "resources"), { recursive: true });
  await writeFile(join(vendor, "index.html"), "<!doctype html><title>drawio</title>");
  await writeFile(join(vendor, "js", "app.min.js"), "console.log('app');");
  await writeFile(join(vendor, "js", "stencils.min.js"), "/* stencils */");
  await writeFile(join(vendor, "js", "viewer-static.min.js"), "/* viewer */");
  await writeFile(join(vendor, "js", "PreConfig.js"), "window.PRE = 1;");
  await writeFile(join(vendor, "js", "PostConfig.js"), "window.POST = 1;");
  await writeFile(join(vendor, "styles", "grapheditor.css"), "body{}");
  await writeFile(join(vendor, "resources", "dia.txt"), "key=value\n");
  await writeFile(join(root, "secret.txt"), "TOP SECRET");
  await writeFile(preview, "<!doctype html><title>preview</title>");
  return { vendorDir: vendor, previewFile: preview, version: "33.0.9" };
}

function req(path, init) {
  return new Request("http://pi.example.test" + path, init);
}

test("parseDrawioRoute: matches with basePath and rejects foreign routes", () => {
  assert.equal(parseDrawioRoute("/api/extensions/other/drawio/status"), null);
  assert.deepEqual(parseDrawioRoute(`${BASE}/status`), { kind: "status" });
  assert.deepEqual(parseDrawioRoute(`${BASE}/preview.html`), { kind: "preview" });
  assert.deepEqual(parseDrawioRoute(`${BASE}/`), { kind: "file", rel: "index.html" });
  assert.deepEqual(parseDrawioRoute(`${BASE}/js/app.min.js`), { kind: "file", rel: "js/app.min.js" });
  assert.deepEqual(parseDrawioRoute(`/win/api/extensions/${EXT_ID}/drawio/js/app.min.js`), { kind: "file", rel: "js/app.min.js" });
  assert.deepEqual(parseDrawioRoute(`${BASE}/%2e%2e%2fsecret.txt`), { kind: "invalid" });
  assert.deepEqual(parseDrawioRoute(`${BASE}/..%2fsecret.txt`), { kind: "invalid" });
  assert.deepEqual(parseDrawioRoute(`${BASE}/%E0%A4%A`), { kind: "invalid" });
});

test("isSafeRelativePath blocks traversal, backslashes and absolute paths", () => {
  assert.equal(isSafeRelativePath("js/app.min.js"), true);
  assert.equal(isSafeRelativePath("../secret.txt"), false);
  assert.equal(isSafeRelativePath("js/../../secret.txt"), false);
  assert.equal(isSafeRelativePath("js\\..\\secret.txt"), false);
  assert.equal(isSafeRelativePath("/etc/passwd"), false);
  assert.equal(isSafeRelativePath("C:/windows/win.ini"), false);
  assert.equal(isSafeRelativePath("a\0b"), false);
  assert.equal(isSafeRelativePath(""), false);
});

test("drawioPublicBase uses forwarded proto/host and preserves basePath", () => {
  const r = req(`${BASE}/js/PreConfig.js`, { headers: { "x-forwarded-proto": "https", host: "internal:20341", "x-forwarded-host": "pi.example.test" } });
  assert.equal(drawioPublicBase(r, new URL(r.url), EXT_ID), `https://pi.example.test${BASE}`);
  const plain = req(`${BASE}/js/PreConfig.js`);
  assert.equal(drawioPublicBase(plain, new URL(plain.url), EXT_ID), `http://pi.example.test${BASE}`);
});

test("buildPreConfigSuffix points draw.io at the local base and disables cloud keys", () => {
  const s = buildPreConfigSuffix("https://pi.example.test/dev/api/extensions/aiti-drawio-selfhost/drawio");
  assert.match(s, /var base = "https:\/\/pi\.example\.test\/dev\/api\/extensions\/aiti-drawio-selfhost\/drawio"/);
  assert.match(s, /window\.DRAWIO_BASE_URL = base;/);
  assert.match(s, /DRAWIO_VIEWER_URL = base \+ '\/js\/viewer-static\.min\.js'/);
  assert.match(s, /urlParams\[keys\[i\]\] = '0'/);
});

test("status reports missing vendor with a 503 hint, then ok after materialization", async () => {
  const opts = await makeFixture();
  const empty = { ...opts, vendorDir: join(opts.vendorDir, "nope") };
  const missing = await handleDrawioRequest(req(`${BASE}/status`), empty);
  assert.equal(missing.status, 503);
  const body = await missing.json();
  assert.equal(body.ok, false);
  assert.match(body.hint, /vendor-drawio\.mjs/);

  const ok = await handleDrawioRequest(req(`${BASE}/status`), opts);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, version: "33.0.9", license: "Apache-2.0" });
});

test("serves index.html with MIME, nosniff, frame-ancestors and ETag 304", async () => {
  const opts = await makeFixture();
  const r1 = await handleDrawioRequest(req(`${BASE}/`), opts);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(r1.headers.get("x-content-type-options"), "nosniff");
  assert.match(r1.headers.get("content-security-policy") || "", /frame-ancestors 'self'/);
  const etag = r1.headers.get("etag");
  assert.ok(etag);
  assert.match(await r1.text(), /drawio/);

  const r2 = await handleDrawioRequest(req(`${BASE}/`, { headers: { "if-none-match": etag } }), opts);
  assert.equal(r2.status, 304);

  const head = await handleDrawioRequest(req(`${BASE}/styles/grapheditor.css`, { method: "HEAD" }), opts);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(await head.text(), "");
});

test("PreConfig / PostConfig get self-hosted suffix injected", async () => {
  const opts = await makeFixture();
  const pre = await handleDrawioRequest(req(`${BASE}/js/PreConfig.js`, { headers: { "x-forwarded-proto": "https", "x-forwarded-host": "pi.example.test" } }), opts);
  assert.equal(pre.status, 200);
  assert.equal(pre.headers.get("content-type"), "text/javascript; charset=utf-8");
  const preText = await pre.text();
  assert.match(preText, /window\.PRE = 1;/);
  assert.match(preText, new RegExp(`var base = "https://pi\\.example\\.test/dev/api/extensions/${EXT_ID}/drawio"`));
  assert.match(preText, /window\.DRAWIO_BASE_URL = base;/);

  const post = await handleDrawioRequest(req(`${BASE}/js/PostConfig.js`), opts);
  const postText = await post.text();
  assert.match(postText, /window\.POST = 1;/);
  assert.match(postText, /window\.VSS_CONVERT_URL = null;/);
});

test("preview.html route serves the preview page", async () => {
  const opts = await makeFixture();
  const r = await handleDrawioRequest(req(`${BASE}/preview.html`), opts);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await r.text(), /preview/);
});

test("rejects traversal, unknown files and non-GET methods", async () => {
  const opts = await makeFixture();
  const traversal = await handleDrawioRequest(req(`${BASE}/%2e%2e%2fsecret.txt`), opts);
  assert.equal(traversal.status, 400);
  const traversal2 = await handleDrawioRequest(req(`${BASE}/js/%2e%2e%2f%2e%2e%2fsecret.txt`), opts);
  assert.equal(traversal2.status, 400);
  const missing = await handleDrawioRequest(req(`${BASE}/js/missing.js`), opts);
  assert.equal(missing.status, 404);
  const post = await handleDrawioRequest(req(`${BASE}/status`, { method: "POST" }), opts);
  assert.equal(post.status, 405);
});

test("missing vendor returns 503 for asset requests too; unrelated paths return null", async () => {
  const opts = await makeFixture();
  const missingVendor = { ...opts, vendorDir: join(opts.vendorDir, "nope") };
  const r = await handleDrawioRequest(req(`${BASE}/js/app.min.js`), missingVendor);
  assert.equal(r.status, 503);
  const other = await handleDrawioRequest(req("/api/extensions/other/something"), opts);
  assert.equal(other, null);
});
