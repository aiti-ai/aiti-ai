import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const dir = await mkdtemp(path.join(os.tmpdir(), "pi-web-keybindings-route-"));
const file = path.join(dir, "pi-web-bindings.json");
const previousFile = process.env.PI_WEB_KEYBINDINGS_FILE;
process.env.PI_WEB_KEYBINDINGS_FILE = file;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
for (const key of ["API_ALLOW_ORIGINS", "PI_WEB_BASE_DOMAIN", "PI_WEB_ALLOWED_HOSTS", "PI_WEB_HOSTNAME"]) {
  delete process.env[key];
}
test.after(async () => {
  if (previousFile === undefined) delete process.env.PI_WEB_KEYBINDINGS_FILE;
  else process.env.PI_WEB_KEYBINDINGS_FILE = previousFile;
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(dir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET, PUT } = await jiti.import("./route.ts");

const JSON_HEADERS = { host: "localhost", "content-type": "application/json" };

function request(method, body, headers = JSON_HEADERS) {
  return new Request("http://localhost/api/keybindings", {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

const get = (headers = { host: "localhost" }) => GET(request("GET", undefined, headers));
const put = (body, headers = JSON_HEADERS) => PUT(request("PUT", body, headers));

test("GET starts from the empty document", async () => {
  const response = await get();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { version: 1, enabled: true, bindings: [], interrupt: ["escape"] });
});

test("PUT stores the document and GET reads it back", async () => {
  const doc = {
    version: 1,
    enabled: false,
    bindings: [
      { command: "composer.openModelSelector", key: "mod+alt+m" },
      { command: "-core.session.new" },
    ],
  };
  const response = await put(doc);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), doc);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), doc);
  assert.deepEqual(await (await get()).json(), { ...doc, interrupt: ["escape"] });
});

test("an invalid entry refuses the whole document and leaves the file alone", async () => {
  const before = JSON.parse(await readFile(file, "utf8"));
  const response = await put({ version: 1, enabled: true, bindings: [{ command: "x", key: "hyper+m" }] });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, "invalid keybindings");
  assert.match(body.errors.join(" "), /hyper/);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), before);
});

test("a body that is not JSON is refused", async () => {
  const response = await put("{ not json");
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "body is not JSON");
});

test("the content type must be JSON", async () => {
  const response = await put({ version: 1, bindings: [] }, { host: "localhost", "content-type": "text/plain" });
  assert.equal(response.status, 415);
});

test("an oversized body is refused before parsing", async () => {
  const huge = JSON.stringify({ version: 1, bindings: [], padding: "x".repeat(70 * 1024) });
  const response = await put(huge);
  assert.equal(response.status, 413);
});

test("a corrupt file on disk reads as empty instead of failing", async () => {
  const { writeFile: write } = await import("node:fs/promises");
  await write(file, "{ definitely not json");
  const response = await get();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).bindings, []);
  // The next write sets the broken file aside rather than silently replacing it.
  await put({ version: 1, enabled: true, bindings: [] });
  const names = await import("node:fs/promises").then((fs) => fs.readdir(dir));
  assert.ok(names.some((name) => name.includes(".corrupt-")));
});