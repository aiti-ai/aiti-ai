import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  baseName,
  createOpenFileState,
  isAbsolutePath,
  newRequestId,
  openFileKind,
  validateOpenFileTarget,
} from "../src/open-file.mjs";
import { sharesLocalFs } from "../src/instances.mjs";
import { startHomeServer } from "../src/home-server.mjs";
import { createInstallStatus } from "../src/status-server.mjs";
import { parseArgs } from "../src/cli.mjs";

test("CLI accepts --open-file as a value flag", () => {
  assert.equal(parseArgs(["--open-file", "/tmp/deck.ppt.html"]).openFile, "/tmp/deck.ppt.html");
  assert.throws(() => parseArgs(["--open-file"]), /requires a value/);
});

test("file kinds: only *.ppt.html and scene.json are supported", () => {
  assert.equal(openFileKind("/a/b/deck.ppt.html"), "ppt-deck");
  assert.equal(openFileKind("C:\\Users\\me\\Deck.PPT.HTML"), "ppt-deck");
  assert.equal(openFileKind("/p/scene.json"), "video-scene");
  assert.equal(openFileKind("/p/SCENE.JSON"), "video-scene");
  assert.equal(openFileKind("/p/page.html"), null);
  assert.equal(openFileKind("/p/other.json"), null);
  assert.equal(baseName("C:\\Users\\me\\scene.json"), "scene.json");
});

test("absolute path detection handles POSIX, drive and UNC paths", () => {
  assert.equal(isAbsolutePath("/home/x"), true);
  assert.equal(isAbsolutePath("C:\\x"), true);
  assert.equal(isAbsolutePath("C:/x"), true);
  assert.equal(isAbsolutePath("\\\\server\\share\\x"), true);
  assert.equal(isAbsolutePath("relative/scene.json"), false);
  assert.equal(isAbsolutePath("C:relative"), false);
});

test("validateOpenFileTarget checks existence, file-ness and name", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-open-file-"));
  const deck = join(dir, "demo.ppt.html");
  const other = join(dir, "notes.html");
  writeFileSync(deck, "<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>");
  writeFileSync(other, "<html>");

  assert.equal(validateOpenFileTarget(deck).ok, true);
  assert.equal(validateOpenFileTarget(deck).kind, "ppt-deck");
  assert.equal(validateOpenFileTarget(other).ok, false);
  assert.match(validateOpenFileTarget(other).error, /only \*\.ppt\.html and scene\.json/);
  assert.equal(validateOpenFileTarget(join(dir, "missing.ppt.html")).ok, false);
  assert.equal(validateOpenFileTarget(dir).ok, false);
  assert.equal(validateOpenFileTarget("relative.ppt.html").ok, false);
  assert.equal(validateOpenFileTarget("").ok, false);
  // scene.json needs a real file too (the validator does not parse JSON here)
  const scene = join(dir, "scene.json");
  writeFileSync(scene, "{}");
  assert.equal(validateOpenFileTarget(scene).ok, true);
  assert.equal(validateOpenFileTarget(scene).kind, "video-scene");
});

test("sharesLocalFs: only local, non-container instances share the desktop filesystem", () => {
  assert.equal(sharesLocalFs({ kind: "local", port: 20341, runtime: "auto" }), true);
  assert.equal(sharesLocalFs({ kind: "remote", url: "https://pi.example.com" }), false);
  assert.equal(sharesLocalFs({ kind: "local", port: 20341, runtime: "docker" }), false);
  assert.equal(sharesLocalFs({ kind: "local", port: 20341, runtime: "auto", engine: "docker" }), false);
  assert.equal(sharesLocalFs(null), false);
});

test("request ids are opaque and unique enough", () => {
  const a = newRequestId({ now: 1, pid: 2, random: () => 0.5 });
  const b = newRequestId({ now: 1, pid: 2, random: () => 0.75 });
  assert.match(a, /^[a-z0-9]+-[a-z0-9]+-[a-f0-9]{8}$/);
  assert.notEqual(a, b);
});

test("pending open-file state: set, subscribers, single latest, clear", () => {
  let clock = 1000;
  const timer = { fn: null, cleared: 0 };
  const state = createOpenFileState({
    ttlMs: 600_000,
    now: () => clock,
    setTimer: (fn) => { timer.fn = fn; return { id: 1 }; },
    clearTimer: () => { timer.cleared += 1; },
  });
  const seen = [];
  const off = state.subscribe((value) => seen.push(value));

  assert.equal(state.get(), null);
  const first = state.set("/a/one.ppt.html", "req-1");
  assert.equal(first.path, "/a/one.ppt.html");
  assert.equal(first.requestId, "req-1");
  assert.equal(first.expiresAt, clock + 600_000);

  const second = state.set("/a/two.ppt.html");
  assert.equal(second.path, "/a/two.ppt.html");
  assert.ok(second.requestId);
  assert.match(second.requestId, /^[a-z0-9]+-[a-z0-9]+-[a-f0-9]{8}$/, "default request id uses the numeric clock");
  assert.doesNotMatch(second.requestId, /function|native code/);
  assert.equal(state.get().requestId, second.requestId);

  // expiry fires once and clears the pending entry (single timeout, no polling)
  clock += 600_000;
  timer.fn();
  assert.equal(state.get(), null);

  state.set("/a/three.ppt.html", "req-3");
  state.clear();
  assert.equal(state.get(), null);
  off();
  const before = seen.length;
  state.set("/a/four.ppt.html", "req-4");
  assert.equal(seen.length, before, "unsubscribed listener stays silent");
});

async function homeServer(t, openFile) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-open-file-home-"));
  const server = await startHomeServer({
    html: "<!doctype html><title>home</title>",
    token: "tok",
    deps: {
      instancesFile: join(dir, "instances.json"),
      runtimeInfo: async () => ({ launcher: "node", node: "/n", bun: null, engine: "node" }),
      piWebInfo: async () => ({ resolved: "/p", version: "0", kind: "js" }),
      openInstance: async (entry) => {
        server.opened = [...(server.opened || []), entry.id];
        return `http://127.0.0.1:${entry.port || 30141}/`;
      },
      stopInstance: async () => ({ stopped: false }),
      status: async () => ({ up: true, identity: "pi-web" }),
      installStatus: createInstallStatus(),
      openFile,
      log: () => {},
    },
  });
  t.after(() => server.close());
  return server;
}

test("home server exposes pendingOpenFile in state and refuses remote instances while pending", async (t) => {
  const openFile = createOpenFileState();
  openFile.set("/tmp/deck.ppt.html", "req-1");
  const server = await homeServer(t, openFile);
  // seed one local and one remote instance through the API
  const post = (path, body) => fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal((await post("api/instances", { name: "dev", kind: "local", port: 20341, cwd: "/tmp" })).status, 201);
  assert.equal((await post("api/instances", { name: "far", kind: "remote", url: "https://pi.example.com/" })).status, 201);

  const state = await (await fetch(`${server.url}api/state`)).json();
  assert.equal(state.pendingOpenFile.path, "/tmp/deck.ppt.html");
  assert.equal(state.pendingOpenFile.requestId, "req-1");

  const far = await fetch(`${server.url}api/instances/far/open`, { method: "POST" });
  assert.equal(far.status, 409);
  const farBody = await far.json();
  assert.equal(farBody.code, "OPEN_FILE_REMOTE_UNSUPPORTED");
  assert.deepEqual(server.opened || [], []);

  const local = await fetch(`${server.url}api/instances/dev/open`, { method: "POST" });
  assert.equal(local.status, 200);
  assert.deepEqual(server.opened, ["dev"]);
});

test("home server /api/open-file accepts a pending target and broadcasts it", async (t) => {
  const openFile = createOpenFileState();
  const server = await homeServer(t, openFile);
  const dir = mkdtempSync(join(tmpdir(), "pi-web-open-file-post-"));
  const deck = join(dir, "deck.ppt.html");
  writeFileSync(deck, "<!-- aiti-ppt-deck:1 -->");
  const res = await fetch(`${server.url}api/open-file`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: deck, requestId: "req-9" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.pendingOpenFile.path, deck);
  assert.equal(body.pendingOpenFile.requestId, "req-9");
  assert.equal(openFile.get().path, deck);
  const bad = await fetch(`${server.url}api/open-file`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: join(dir, "other.html") }),
  });
  assert.equal(bad.status, 400);
});

test("packaging registers the desktop open-file entries without touching defaults", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const nsi = readFileSync(join(root, "packaging/windows/installer.nsi"), "utf8");
  assert.match(nsi, /SystemFileAssociations\\.html\\shell\\pi-web-desktop-open/);
  assert.match(nsi, /SystemFileAssociations\\.json\\shell\\pi-web-desktop-open/);
  assert.match(nsi, /AppliesTo" 'System\.FileName:"\*\.ppt\.html"'/);
  assert.match(nsi, /AppliesTo" 'System\.FileName:"scene\.json"'/);
  assert.match(nsi, /--open-file "%1"/);
  assert.match(nsi, /SHChangeNotify/);
  assert.match(nsi, /DeleteRegKey HKCU "Software\\Classes\\SystemFileAssociations/);
  assert.doesNotMatch(nsi, /WriteReg[^\n]*(?:FileExts|UserChoice)/);
  const linux = readFileSync(join(root, "packaging/targets/linux.mjs"), "utf8");
  assert.match(linux, /--open-file %f/);
  const macos = readFileSync(join(root, "packaging/targets/macos.mjs"), "utf8");
  assert.match(macos, /CFBundleDocumentTypes/);
  assert.match(macos, /public\.html/);
  assert.match(macos, /public\.json/);
});

test("home server /api/events streams the current pending file and later changes", async (t) => {
  const openFile = createOpenFileState();
  const server = await homeServer(t, openFile);
  const controller = new AbortController();
  const res = await fetch(`${server.url}api/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const readUntil = async (needle) => {
    while (!buffer.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  };
  await readUntil("pendingOpenFile");
  assert.match(buffer, /"pendingOpenFile":null/);
  openFile.set("/tmp/scene.json", "req-2");
  await readUntil("scene.json");
  assert.match(buffer, /"path":"\/tmp\/scene\.json"/);
  assert.match(buffer, /"requestId":"req-2"/);
  controller.abort();
});
