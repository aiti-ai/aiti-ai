import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-range-")));
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const { GET, POST } = await jiti.import("./[...path]/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/allowed-roots.ts");
allowFileRoot(root);

test("download ranges require at least one bound and preserve valid suffix/open ranges", async () => {
  // Fork contract: file paths never enter URLs — exchange the path for a short
  // ticket (POST /api/files/ticket), then GET /api/files/_t/<ticket> with the
  // Range header.
  const file = path.join(root, "download.txt");
  fs.writeFileSync(file, "abcdef");
  const request = async (range) => {
    const issued = await POST(new NextRequest("http://localhost/api/files/ticket", {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ path: file, type: "download" }),
    }), { params: Promise.resolve({ path: ["ticket"] }) });
    assert.equal(issued.status, 200);
    const ticket = (await issued.json()).ticket;
    return GET(new NextRequest(`http://localhost/api/files/_t/${ticket}`, { headers: { range } }), {
      params: Promise.resolve({ path: ["_t", ticket] }),
    });
  };
  const invalid = await request("bytes=-");
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */6");
  for (const [range, content] of [["bytes=-2", "ef"], ["bytes=2-", "cdef"], ["bytes=1-3", "bcd"]]) {
    const response = await request(range);
    assert.equal(response.status, 206);
    assert.equal(await response.text(), content);
  }
});

test("a file's bytes are sent again only once the file changed", async (t) => {
  const file = path.join(root, "chart.png");
  fs.writeFileSync(file, "first!");
  // Fork contract: the path never enters a URL — exchange it for a ticket, then GET _t/<ticket>.
  const request = async (headers = {}, type = "read") => {
    const issued = await POST(new NextRequest("http://localhost/api/files/ticket", {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ path: file, type }),
    }), { params: Promise.resolve({ path: ["ticket"] }) });
    assert.equal(issued.status, 200);
    const ticket = (await issued.json()).ticket;
    return GET(new NextRequest(`http://localhost/api/files/_t/${ticket}`, { headers }), {
      params: Promise.resolve({ path: ["_t", ticket] }),
    });
  };
  // Written a moment ago, it could change again within one tick of the file system's clock.
  assert.equal((await request()).headers.get("etag"), null);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 60_000);

  const first = await request();
  const etag = first.headers.get("etag");
  assert.match(etag, /^"[^"]+"$/);
  assert.equal(first.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(await first.text(), "first!");
  for (const value of [etag, `W/${etag}`, `"other", ${etag}`]) {
    const unchanged = await request({ "if-none-match": value });
    assert.equal(unchanged.status, 304, value);
    assert.equal(unchanged.headers.get("etag"), etag);
    assert.equal(await unchanged.text(), "");
  }
  assert.equal((await request({ "if-none-match": etag }, "download")).status, 304);

  // Playback goes on from a copy of the same bytes; after a change it starts over.
  const resumed = await request({ range: "bytes=2-", "if-range": etag });
  assert.equal(resumed.status, 206);
  assert.equal(await resumed.text(), "rst!");
  fs.writeFileSync(file, "second");
  const changed = await request({ "if-none-match": etag });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), etag);
  assert.equal(await changed.text(), "second");
  const restarted = await request({ range: "bytes=2-", "if-range": etag });
  assert.equal(restarted.status, 200);
  assert.equal(await restarted.text(), "second");
});
