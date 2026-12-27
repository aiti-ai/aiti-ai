import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");

function request(body, headers = {}) {
  return new Request("http://localhost/api/cwd/browse", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("lists and creates one directory under a browsable parent", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-web-cwd-browse-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "existing"));

  const list = await POST(request({ path: root }));
  assert.equal(list.status, 200);
  const listed = await list.json();
  assert.equal(listed.path, root);
  assert.deepEqual(listed.directories.map((entry) => entry.name), ["existing"]);

  const created = await POST(request({ path: root, name: "fresh" }));
  assert.equal(created.status, 200);
  assert.equal((await created.json()).path, path.join(root, "fresh"));
});

test("refuses cross-site browser requests and non-JSON bodies", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-web-cwd-browse-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const crossSite = await POST(request({ path: root }, {
    Origin: "https://evil.example",
    "Sec-Fetch-Site": "cross-site",
  }));
  assert.equal(crossSite.status, 403);

  const wrongType = await POST(new Request("http://localhost/api/cwd/browse", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "text/plain" },
    body: JSON.stringify({ path: root }),
  }));
  assert.equal(wrongType.status, 415);
});
