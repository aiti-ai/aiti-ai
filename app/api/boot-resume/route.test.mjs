import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Isolated agent dir: the route reads/writes pi-web-boot-resume.json there.
const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-boot-resume-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT } = await jiti.import("./route.ts");

function get(sessionId) {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
  return GET(new Request(`http://localhost/api/boot-resume${query}`));
}

function put(body, headers = { host: "localhost", "Content-Type": "application/json" }) {
  return PUT(new Request("http://localhost/api/boot-resume", {
    method: "PUT",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

test("reads everything off, then round-trips the global and session switches", async () => {
  assert.deepEqual(await (await get()).json(), { globalEnabled: false });
  assert.deepEqual(await (await get("s1")).json(), { globalEnabled: false, sessionEnabled: false });

  assert.deepEqual(await (await put({ enabled: true })).json(), { globalEnabled: true });
  assert.deepEqual(await (await put({ enabled: true, sessionId: "s1" })).json(), { globalEnabled: true, sessionEnabled: true });
  assert.deepEqual(await (await get("s1")).json(), { globalEnabled: true, sessionEnabled: true });
  assert.deepEqual(await (await get("s2")).json(), { globalEnabled: true, sessionEnabled: false });

  assert.deepEqual(await (await put({ enabled: false })).json(), { globalEnabled: false });
  // The session's own mark stays when the master goes off.
  assert.deepEqual(await (await get("s1")).json(), { globalEnabled: false, sessionEnabled: true });
});

test("refuses bad input, a foreign origin and a non-JSON body", async () => {
  assert.equal((await put({ enabled: "yes" })).status, 400);
  assert.equal((await put({ enabled: true, sessionId: "__proto__" })).status, 400);
  assert.equal((await put({})).status, 400);
  assert.equal((await put("{")).status, 400);
  assert.equal((await put({ enabled: true }, { host: "localhost", "Content-Type": "text/plain" })).status, 415);
  assert.equal((await put({ enabled: true }, { host: "localhost", origin: "https://evil.example", "Content-Type": "application/json" })).status, 403);
});
