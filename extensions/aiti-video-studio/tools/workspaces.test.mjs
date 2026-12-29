import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  initWorkspaces, listWorkspaces, listAllProjects, addWorkspace, updateWorkspace,
  removeWorkspace, ensureCurrentWorkspace, resolveProject, requireProject, parseProjectKey, findWorkspaceByPath,
  isBroadWorkspaceRoot,
  MAX_UNPINNED,
} from "../server/workspaces.ts";

function project(root, id, name = id) {
  mkdirSync(join(root, id), { recursive: true });
  writeFileSync(join(root, id, "scene.json"), JSON.stringify({ name }), "utf8");
}

test("workspace scan only sees immediate dirs with scene.json", () => {
  const tmp = mkdtempSync(join(tmpdir(), "vs-ws-"));
  const state = join(tmp, "state");
  const root = join(tmp, "root");
  project(join(state, "video-studio"), "managed-a", "Managed A");
  project(root, "p1", "P1");
  mkdirSync(join(root, "no-marker"), { recursive: true });
  mkdirSync(join(root, "nested", "deep"), { recursive: true });
  writeFileSync(join(root, "nested", "deep", "scene.json"), "{}", "utf8");

  initWorkspaces({ configDir: join(tmp, "config"), stateDir: state });
  assert.equal(listWorkspaces()[0].id, "managed");
  assert.equal(listWorkspaces()[0].projectCount, 1);
  const w = addWorkspace(root, "External");
  const rows = listAllProjects();
  assert.deepEqual(rows.map((p) => p.id), ["managed-a", `${w.id}/p1`]);
  assert.equal(requireProject(`${w.id}/p1`).dirId, "p1");
  assert.equal(parseProjectKey(`${w.id}/p1`).dirId, "p1");
  assert.equal(resolveProject("missing/thing"), null);
  rmSync(tmp, { recursive: true, force: true });
});

test("unpinned workspace limit is 3; pinning bypasses it", () => {
  const tmp = mkdtempSync(join(tmpdir(), "vs-ws-"));
  initWorkspaces({ configDir: join(tmp, "config"), stateDir: join(tmp, "state") });
  const ids = [];
  for (let i = 0; i < MAX_UNPINNED; i++) {
    const root = join(tmp, `root-${i}`);
    mkdirSync(root, { recursive: true });
    ids.push(addWorkspace(root, `W${i}`).id);
  }
  const extra = join(tmp, "root-extra");
  mkdirSync(extra, { recursive: true });
  assert.throws(() => addWorkspace(extra, "Extra"), /at most 3 unpinned/);
  updateWorkspace(ids[0], { pinned: true });
  const pinnedExtra = addWorkspace(extra, "Extra", false);
  assert.ok(pinnedExtra.id);
  assert.equal(listWorkspaces().filter((w) => !w.system && !w.pinned).length, MAX_UNPINNED);
  assert.throws(() => updateWorkspace(ids[0], { pinned: false }), /at most 3 unpinned/);
  assert.equal(removeWorkspace(ids[0]).removed, true);
  assert.throws(() => removeWorkspace("managed"), /cannot be removed/);
  rmSync(tmp, { recursive: true, force: true });
});

test("findWorkspaceByPath matches registered paths only", () => {
  const tmp = mkdtempSync(join(tmpdir(), "vs-ws-"));
  initWorkspaces({ configDir: join(tmp, "config"), stateDir: join(tmp, "state") });
  const root = join(tmp, "root");
  mkdirSync(root, { recursive: true });
  assert.equal(findWorkspaceByPath(root), null);
  const w = addWorkspace(root, "Root");
  assert.equal(findWorkspaceByPath(root)?.id, w.id);
  assert.equal(findWorkspaceByPath(join(tmp, "nope")), null);
  rmSync(tmp, { recursive: true, force: true });
});

test("current cwd is auto-added once and does not duplicate", () => {
  const tmp = mkdtempSync(join(tmpdir(), "vs-ws-"));
  initWorkspaces({ configDir: join(tmp, "config"), stateDir: join(tmp, "state") });
  const root = join(tmp, "cwd");
  mkdirSync(root, { recursive: true });
  const first = ensureCurrentWorkspace(root);
  assert.ok(first.workspace);
  const second = ensureCurrentWorkspace(root);
  assert.equal(second.workspace.id, first.workspace.id);
  assert.equal(listWorkspaces().filter((w) => w.path === root).length, 1);
  removeWorkspace(first.workspace.id);
  assert.equal(ensureCurrentWorkspace(root).workspace, null);
  rmSync(tmp, { recursive: true, force: true });
});

test("R6: isBroadWorkspaceRoot refuses home, ancestors of home and filesystem roots", () => {
  const home = homedir();
  assert.equal(isBroadWorkspaceRoot(home), true, "home itself is broad");
  if (dirname(home) !== home) assert.equal(isBroadWorkspaceRoot(dirname(home)), true, "home ancestor is broad");
  if (process.platform !== "win32") assert.equal(isBroadWorkspaceRoot("/"), true, "filesystem root is broad");
  const tmp = mkdtempSync(join(tmpdir(), "vs-broad-"));
  try {
    const normal = join(tmp, "workspace", "project");
    mkdirSync(normal, { recursive: true });
    assert.equal(isBroadWorkspaceRoot(join(tmp, "workspace")), false, "ordinary project workspace is not broad");
    assert.equal(isBroadWorkspaceRoot(normal), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
