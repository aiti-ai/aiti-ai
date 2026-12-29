import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ext from "../index.ts";
import { initWorkspaces, listWorkspaces } from "../server/workspaces.ts";

const scene = JSON.stringify({
  name: "t",
  target: { url: "https://example.com/" },
  steps: [{ action: "wait", ms: 10 }],
});

async function postOpenFile(body) {
  const res = await ext.server.api(
    new Request("http://127.0.0.1/api/extensions/aiti-video-studio/open-file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { path: ["open-file"], searchParams: new URLSearchParams() },
  );
  return { status: res.status, body: await res.json() };
}

test("R6: /open-file refuses over-broad workspace roots unless explicitly confirmed", async (t) => {
  const oldHome = process.env.HOME;
  const fakeHome = mkdtempSync(join(tmpdir(), "vs-r6-home-"));
  const state = mkdtempSync(join(tmpdir(), "vs-r6-state-"));
  const config = mkdtempSync(join(tmpdir(), "vs-r6-cfg-"));
  const normalRoot = mkdtempSync(join(tmpdir(), "vs-r6-normal-"));
  process.env.HOME = fakeHome; // homedir() reads HOME at call time (POSIX)
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  });
  initWorkspaces({ configDir: config, stateDir: state });

  // ~/Downloads/scene.json -> workspace would be home itself
  mkdirSync(join(fakeHome, "Downloads"), { recursive: true });
  const broadScene = join(fakeHome, "Downloads", "scene.json");
  writeFileSync(broadScene, scene);
  const before = listWorkspaces().length;
  const refused = await postOpenFile({ filePath: broadScene });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "WORKSPACE_BROAD");
  assert.equal(listWorkspaces().length, before, "refusal must not register anything");

  const forced = await postOpenFile({ filePath: broadScene, allowBroadWorkspace: true });
  assert.equal(forced.status, 200);
  assert.equal(forced.body.ok, true);
  assert.ok(forced.body.id);
  assert.ok(listWorkspaces().some((w) => w.path === fakeHome), "explicit confirmation registers the workspace");

  // An ordinary workspace/project layout still auto-registers without confirmation.
  const ws = join(normalRoot, "ws");
  const projectDir = join(ws, "proj");
  mkdirSync(projectDir, { recursive: true });
  const normalScene = join(projectDir, "scene.json");
  writeFileSync(normalScene, scene);
  const auto = await postOpenFile({ filePath: normalScene });
  assert.equal(auto.status, 200, JSON.stringify(auto.body));
  assert.equal(auto.body.ok, true);
  assert.equal(auto.body.added, true);
  assert.ok(listWorkspaces().some((w) => w.path === ws));
});
