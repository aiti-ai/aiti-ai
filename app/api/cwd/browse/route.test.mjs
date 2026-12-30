import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm } from "node:fs/promises";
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

// Windows ignores the mode bits, and root reads every folder.
const skip = process.platform === "win32" || process.getuid?.() === 0;

test("a folder that cannot be read is refused as such, not reported missing", { skip }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-web-browse-route-"));
  const locked = path.join(root, "locked");
  t.after(async () => {
    await chmod(locked, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(locked, "inner"), { recursive: true });
  await chmod(locked, 0o000);
  const browse = async (directory) => {
    const response = await POST(request({ path: directory }));
    return [response.status, (await response.json()).error];
  };
  assert.deepEqual(await browse(locked), [403, "Permission denied"]);
  assert.deepEqual(await browse(path.join(locked, "inner")), [403, "Permission denied"]);
  assert.deepEqual(await browse(path.join(root, "missing")), [404, "Directory does not exist"]);
});
