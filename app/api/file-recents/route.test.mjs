import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-file-recents-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_WEB_FILE_SANDBOX = "1";
for (const key of ["API_ALLOW_ORIGINS", "PI_WEB_BASE_DOMAIN", "PI_WEB_ALLOWED_HOSTS", "PI_WEB_HOSTNAME"]) {
  delete process.env[key];
}
test.after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET, POST, DELETE } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
allowFileRoot(agentDir);

const statePath = path.join(agentDir, "pi-web-file-recents.json");
const JSON_HEADERS = { host: "localhost", "Content-Type": "application/json" };
// The recents store normalizes separators to "/" on every platform.
const slash = (p) => p.replace(/\\/g, "/");

function request(method, body, headers = JSON_HEADERS) {
  return new Request(`http://localhost/api/file-recents`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

function post(body, headers = JSON_HEADERS) { return POST(request("POST", body, headers)); }
async function entries(response) {
  assert.equal(response.status, 200);
  return (await response.json()).entries;
}

test("GET starts empty and POST records an MRU entry", async () => {
  assert.deepEqual(await entries(await GET(request("GET", undefined, { host: "localhost" }))), []);
  const a = await entries(await post({ path: path.join(agentDir, "a.md"), kind: "file" }));
  assert.equal(a.length, 1);
  assert.equal(a[0].kind, "file");
  assert.equal(typeof a[0].at, "number");
  const b = await entries(await post({ path: path.join(agentDir, "dir", "b.md"), kind: "file" }));
  assert.equal(b.length, 2);
  assert.equal(b[0].path, slash(path.join(agentDir, "dir", "b.md")));
  const again = await entries(await post({ path: path.join(agentDir, "a.md"), kind: "file" }));
  assert.equal(again.length, 2);
  assert.equal(again[0].path, slash(path.join(agentDir, "a.md")));
  assert.ok(again[0].at >= b[0].at);
});

test("a folder and a file with the same path are separate entries", async () => {
  await entries(await DELETE(request("DELETE", undefined, { host: "localhost" })));
  const p = path.join(agentDir, "same");
  const list = await entries(await post({ path: p, kind: "folder" }));
  assert.equal(list.length, 1);
  const both = await entries(await post({ path: p, kind: "file" }));
  assert.equal(both.length, 2);
  assert.deepEqual(both.map((e) => e.kind).sort(), ["file", "folder"]);
});

test("DELETE removes one entry or clears the whole list", async () => {
  await entries(await DELETE(request("DELETE", undefined, { host: "localhost" })));
  const p = path.join(agentDir, "same");
  await post({ path: p, kind: "folder" });
  await post({ path: p, kind: "file" });
  const afterOne = await entries(await DELETE(request("DELETE", { path: p, kind: "file" })));
  assert.equal(afterOne.length, 1);
  assert.equal(afterOne[0].kind, "folder");
  const afterAll = await entries(await DELETE(request("DELETE", undefined, { host: "localhost" })));
  assert.deepEqual(afterAll, []);
  assert.equal(await GET(request("GET", undefined, { host: "localhost" })).then((r) => r.status), 200);
});

test("refuses untrusted, non-JSON, invalid and out-of-root requests without writing", async () => {
  await entries(await DELETE(request("DELETE", undefined, { host: "localhost" })));
  const cases = [
    [post({ path: path.join(agentDir, "a"), kind: "file" }, { ...JSON_HEADERS, Origin: "https://evil.example" }), 403],
    [post({ path: path.join(agentDir, "a"), kind: "file" }, { ...JSON_HEADERS, "Sec-Fetch-Site": "cross-site" }), 403],
    [post({ path: path.join(agentDir, "a"), kind: "file" }, { ...JSON_HEADERS, host: "evil.example" }), 403],
    [post({ path: path.join(agentDir, "a"), kind: "file" }, { host: "localhost", "Content-Type": "text/plain" }), 415],
    [post({ path: "relative.md", kind: "file" }), 400],
    [post({ path: path.join(agentDir, "a"), kind: "link" }), 400],
    [post({ path: "x".repeat(4097), kind: "file" }), 400],
    [post({ path: "/outside/root/a.md", kind: "file" }), 403],
    [post("{ broken"), 400],
    [post(`{"path":"${agentDir}/a","kind":"file","pad":"${'x'.repeat(20 * 1024)}"}`), 413],
  ];
  for (const [pending, status] of cases) {
    const response = await pending;
    assert.equal(response.status, status, await response.text());
  }
  assert.deepEqual(await entries(await GET(request("GET", undefined, { host: "localhost" }))), []);
});

test("an oversized state file is backed up and writes recover", async () => {
  await mkdir(agentDir, { recursive: true });
  await writeFile(statePath, `${JSON.stringify({ entries: [] })}${" ".repeat(257 * 1024)}`);
  const list = await entries(await post({ path: path.join(agentDir, "after-oversize.md"), kind: "file" }));
  assert.equal(list.length, 1);
  const backups = (await readdir(agentDir)).filter((name) => name.startsWith("pi-web-file-recents.json.corrupt-"));
  assert.ok(backups.length >= 1, "oversized file was set aside");
  assert.equal((await stat(statePath)).size < 257 * 1024, true, "fresh file is small again");
});

test("a corrupt state file is backed up and the list starts over", async () => {
  await mkdir(agentDir, { recursive: true });
  for (const name of await readdir(agentDir)) {
    if (name.startsWith("pi-web-file-recents.json.corrupt-")) await rm(path.join(agentDir, name));
  }
  await writeFile(statePath, "{ broken");
  const warnings = [];
  const previousWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    assert.deepEqual(await entries(await GET(request("GET", undefined, { host: "localhost" }))), []);
    const list = await entries(await post({ path: path.join(agentDir, "fresh.md"), kind: "file" }));
    assert.equal(list.length, 1);
  } finally {
    console.warn = previousWarn;
  }
  const backups = (await readdir(agentDir)).filter((name) => name.startsWith("pi-web-file-recents.json.corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(path.join(agentDir, backups[0]), "utf8"), "{ broken");
});
