import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPwaFileName,
  handlePwaLaunchFiles,
  installPwaLaunchQueue,
  pwaInboxId,
  planPwaUpload,
} from "./pwa-open-file.ts";

test("classify matches only *.ppt.html and scene.json (case-insensitive, any separator)", () => {
  assert.equal(classifyPwaFileName("deck.ppt.html"), "ppt-deck");
  assert.equal(classifyPwaFileName("Deck.PPT.HTML"), "ppt-deck");
  assert.equal(classifyPwaFileName("C:\\tmp\\deck.ppt.html"), "ppt-deck");
  assert.equal(classifyPwaFileName("scene.json"), "video-scene");
  assert.equal(classifyPwaFileName("SCENE.JSON"), "video-scene");
  assert.equal(classifyPwaFileName("page.html"), null);
  assert.equal(classifyPwaFileName("data.json"), null);
  assert.equal(classifyPwaFileName("scene.json.bak"), null);
  assert.equal(classifyPwaFileName(""), null);
});

test("upload plan puts files under <cwd>/.pi-attachments/pwa-open/<id>/<name>", () => {
  const id = pwaInboxId(123456, () => 0.5);
  assert.match(id, /^[a-z0-9]+-[a-f0-9]{8}$/);
  const plan = planPwaUpload({ name: "deck.ppt.html", cwd: "/home/me/work/", id: "abc" });
  assert.deepEqual(plan, {
    directory: "/home/me/work/.pi-attachments",
    uploadPath: "pwa-open/abc/deck.ppt.html",
    serverPath: "/home/me/work/.pi-attachments/pwa-open/abc/deck.ppt.html",
  });
  const win = planPwaUpload({ name: "scene.json", cwd: "C:\\work\\proj\\", id: "id2" });
  assert.equal(win.directory, "C:\\work\\proj/.pi-attachments");
  assert.equal(win.serverPath, "C:\\work\\proj/.pi-attachments/pwa-open/id2/scene.json");
});

function fakeFile(name, text = "x") {
  return new File([text], name, { type: "application/octet-stream" });
}

test("handler uploads supported files, opens server paths and notifies notes", async () => {
  const uploaded = [];
  const opened = [];
  const notices = [];
  let seq = 0;
  await handlePwaLaunchFiles(
    [
      { name: "deck.ppt.html", getFile: async () => fakeFile("deck.ppt.html", "deck") },
      { name: "scene.json", getFile: async () => fakeFile("scene.json", "{}") },
    ],
    {
      getCwd: async () => "/ws",
      uploadFile: async (file, directory, uploadPath) => {
        uploaded.push({ name: file.name, directory, uploadPath, text: await file.text() });
        return { ok: true };
      },
      openServerFile: (serverPath, fileName) => opened.push({ serverPath, fileName }),
      notify: (notice) => notices.push(notice),
      now: () => 1000,
      random: () => (seq += 0.1) / 2,
    },
  );
  assert.equal(uploaded.length, 2);
  assert.equal(uploaded[0].directory, "/ws/.pi-attachments");
  assert.match(uploaded[0].uploadPath, /^pwa-open\/[a-z0-9]+-[a-f0-9]{8}\/deck\.ppt\.html$/);
  assert.equal(uploaded[1].uploadPath.endsWith("/scene.json"), true);
  assert.equal(opened.length, 2);
  assert.equal(opened[0].serverPath, `/ws/.pi-attachments/${uploaded[0].uploadPath}`);
  assert.equal(opened[0].fileName, "deck.ppt.html");
  assert.equal(opened[1].fileName, "scene.json");
  assert.match(opened[1].serverPath, /\/scene\.json$/);
  assert.deepEqual(notices.map((n) => n.key), ["pwaFile.sceneNote"]);
});

test("handler rejects non-target files without uploading and reports failures", async () => {
  const uploaded = [];
  const opened = [];
  const notices = [];
  await handlePwaLaunchFiles(
    [
      { name: "page.html", getFile: async () => fakeFile("page.html") },
      { name: "data.json", getFile: async () => fakeFile("data.json") },
      { name: "bad.ppt.html", getFile: async () => fakeFile("bad.ppt.html") },
      { name: "ok.ppt.html", getFile: async () => fakeFile("ok.ppt.html") },
    ],
    {
      getCwd: () => "/ws",
      uploadFile: async (file) => {
        if (file.name === "bad.ppt.html") return { ok: false, error: "HTTP 413" };
        uploaded.push(file.name);
        return { ok: true };
      },
      openServerFile: (_serverPath, fileName) => opened.push(fileName),
      notify: (notice) => notices.push(notice),
      now: () => 1,
      random: () => 0.25,
    },
  );
  assert.deepEqual(uploaded, ["ok.ppt.html"]);
  assert.deepEqual(opened, ["ok.ppt.html"]);
  assert.deepEqual(notices.map((n) => n.key), [
    "pwaFile.unsupported",
    "pwaFile.unsupported",
    "pwaFile.uploadFailed",
  ]);
  assert.equal(notices[0].params.name, "page.html");
  assert.match(notices[2].params.error, /413/);
});

test("missing workspace and getFile failure are reported without opening", async () => {
  const notices = [];
  let opened = 0;
  await handlePwaLaunchFiles([{ name: "scene.json", getFile: async () => fakeFile("scene.json") }], {
    getCwd: () => null,
    uploadFile: async () => ({ ok: true }),
    openServerFile: () => { opened += 1; },
    notify: (notice) => notices.push(notice),
  });
  assert.equal(opened, 0);
  assert.deepEqual(notices.map((n) => n.key), ["pwaFile.noWorkspace"]);

  const notices2 = [];
  await handlePwaLaunchFiles([{ name: "deck.ppt.html", getFile: async () => { throw new Error("denied"); } }], {
    getCwd: () => "/ws",
    uploadFile: async () => ({ ok: true }),
    openServerFile: () => { opened += 1; },
    notify: (notice) => notices2.push(notice),
  });
  assert.equal(opened, 0);
  assert.equal(notices2[0].key, "pwaFile.uploadFailed");
  assert.match(notices2[0].params.error, /denied/);
});

test("installPwaLaunchQueue guards unsupported browsers and ignores empty launches", () => {
  const prev = globalThis.launchQueue;
  try {
    delete globalThis.launchQueue;
    assert.equal(installPwaLaunchQueue(() => {}), false);
    let consumer = null;
    globalThis.launchQueue = { setConsumer(fn) { consumer = fn; } };
    const got = [];
    assert.equal(installPwaLaunchQueue((files) => got.push(...files)), true);
    assert.equal(typeof consumer, "function");
    consumer({ files: [] });
    assert.equal(got.length, 0);
    const fake = { name: "deck.ppt.html", getFile: async () => fakeFile("deck.ppt.html") };
    consumer({ files: [fake] });
    assert.equal(got.length, 1);
    // A hostile/restricted environment throws from setConsumer: degrade quietly.
    globalThis.launchQueue = { setConsumer() { throw new Error("not allowed"); } };
    assert.equal(installPwaLaunchQueue(() => {}), false);
  } finally {
    if (prev === undefined) delete globalThis.launchQueue;
    else globalThis.launchQueue = prev;
  }
});
