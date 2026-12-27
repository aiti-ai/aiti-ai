import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const home = mkdtempSync(join(tmpdir(), "agent-cli-settings-"));
process.env.PI_WEB_AGENT_CLI_DIR = join(home, "shared");
process.env.PI_WEB_DATA_DIR = join(home, "data");

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { GET, POST } = await jiti.import("./route.ts");

const req = (init = {}) =>
  new Request("http://127.0.0.1/api/agent-cli/settings", {
    headers: { host: "127.0.0.1", ...(init.body ? { "content-type": "application/json" } : {}) },
    ...init,
  });

test.after(() => rmSync(home, { recursive: true, force: true }));

test("settings default to remind and persist a chosen mode", async () => {
  const initial = await (await GET(req())).json();
  assert.deepEqual(initial, { mode: "remind" });

  const saved = await POST(req({ method: "POST", body: JSON.stringify({ mode: "auto" }) }));
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { mode: "auto" });
  assert.deepEqual(await (await GET(req())).json(), { mode: "auto" });
});

test("invalid modes are rejected and never overwrite the stored one", async () => {
  const bad = await POST(req({ method: "POST", body: JSON.stringify({ mode: "install" }) }));
  assert.equal(bad.status, 400);
  assert.deepEqual(await (await GET(req())).json(), { mode: "auto" });
});

test("the write endpoint requires JSON", async () => {
  const res = await POST(new Request("http://127.0.0.1/api/agent-cli/settings", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "text/plain" },
    body: "mode=off",
  }));
  assert.equal(res.status, 415);
});
