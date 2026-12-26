import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-web-pi-update-route-"));
const agentDir = join(root, "agent");
const project = join(root, "project");
const localPlugin = join(root, "local-plugin");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousPkgDir = process.env.PI_WEB_PKG_DIR;
const previousOffline = process.env.PI_OFFLINE;
process.env.PI_CODING_AGENT_DIR = agentDir;
// Keep the runtime lookup away from this repository's node_modules; the
// assertions below only care about the shape, not which tier answers.
process.env.PI_WEB_PKG_DIR = join(root, "empty-app");

await mkdir(join(agentDir, "extensions"), { recursive: true });
await mkdir(project);
await mkdir(localPlugin, { recursive: true });
await writeFile(join(localPlugin, "package.json"), JSON.stringify({ name: "local-plugin", version: "1.0.0" }));
await writeFile(join(agentDir, "settings.json"), JSON.stringify({
  packages: [localPlugin, "npm:pinned-plugin@1.2.3"],
}));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { GET, POST } = await jiti.import("./route.ts");
allowFileRoot(project);

after(async () => {
  for (const [name, value] of Object.entries({
    PI_CODING_AGENT_DIR: previousAgentDir,
    PI_WEB_PKG_DIR: previousPkgDir,
    PI_OFFLINE: previousOffline,
  })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

function jsonRequest(body) {
  return new Request("http://localhost/api/pi-update", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("GET reports the runtime and the configured packages (offline: no network)", async () => {
  process.env.PI_OFFLINE = "1";
  const response = await GET(new Request(`http://localhost/api/pi-update?cwd=${encodeURIComponent(project)}`));
  const body = await response.json();
  delete process.env.PI_OFFLINE;

  assert.equal(response.status, 200);
  assert.equal(body.offline, true);
  assert.equal(body.runtime.policy, "follow-app");
  assert.equal(body.runtime.latestSource, "npm");
  assert.equal(body.runtime.updateAvailable, false);
  assert.match(body.runtime.error, /PI_OFFLINE/);
  assert.equal(body.plugins.total, 2);
  assert.equal(body.plugins.updatable, 0);
  // A local path and an exact npm pin cannot be checked automatically.
  assert.deepEqual(body.plugins.entries.map((entry) => entry.state), ["unsupported", "unsupported"]);
  assert.deepEqual(body.plugins.entries.map((entry) => entry.scope), ["global", "global"]);
});

test("POST rejects unknown actions, malformed bodies and missing content type", async () => {
  const unknown = await POST(jsonRequest({ action: "runtime", cwd: project }));
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /Unsupported action/);

  const malformed = await POST(jsonRequest({ action: "plugins", cwd: project, sources: [{ source: "npm:x", scope: "everywhere" }] }));
  assert.equal(malformed.status, 400);

  const wrongType = await POST(new Request("http://localhost/api/pi-update", {
    method: "POST",
    headers: { host: "localhost", "content-type": "text/plain" },
    body: "{}",
  }));
  assert.equal(wrongType.status, 415);
});

test("POST rejects an untrusted request origin", async () => {
  const response = await POST(new Request("http://localhost/api/pi-update", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ action: "plugins", cwd: project }),
  }));
  assert.equal(response.status, 403);
});

test("POST runs a plugin update through the official package manager", async () => {
  const response = await POST(jsonRequest({
    action: "plugins",
    cwd: project,
    sources: [{ source: localPlugin, scope: "global" }],
  }));
  const body = await response.json();

  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.deepEqual(body.updated, [{
    source: localPlugin,
    scope: "global",
    ok: true,
    from: "1.0.0",
    to: "1.0.0",
  }]);
  // The refreshed status comes back with the run (the client renders it without another check).
  assert.equal(body.plugins.total, 2);
});

test("POST refuses to update while PI_OFFLINE is set", async () => {
  process.env.PI_OFFLINE = "1";
  const response = await POST(jsonRequest({ action: "plugins", cwd: project }));
  delete process.env.PI_OFFLINE;

  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /PI_OFFLINE/);
});
