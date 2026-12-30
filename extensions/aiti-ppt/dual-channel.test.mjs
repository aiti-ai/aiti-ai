/**
 * aiti-ppt dual-channel import/export server support:
 * - /deck POST accepts server path / URL HTML sources
 * - /deck/background accepts server path image source
 * - /deck/audio-export writes to server outDir or registers a downloadable artifact
 * - source resolution rejects invalid paths / protocols / extensions
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.AITI_PPT_SKILL_DIR = path.resolve("../../skills/ppt-deck");
const ext = (await import("./index.ts")).default;
const TMP = mkdtempSync(path.join(tmpdir(), "aiti-ppt-dual-test-"));
const WORK = path.join(TMP, "workspace");
mkdirSync(WORK, { recursive: true });
const ctxFor = (part) => ({ path: [part], searchParams: new URLSearchParams(), cacheDir: WORK, stateDir: WORK, configDir: WORK });
const post = (part, body) => new Request(`http://127.0.0.1/api/extensions/aiti-ppt/${part}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const HTML_SRC = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>.slide{width:1920px;height:1080px;position:relative}</style></head><body><section class="slide"><h1>Server Source</h1></section></body></html>\n`;

test("POST /deck imports HTML from a server path and names the deck after it", async () => {
  const src = path.join(TMP, "server-deck.html");
  writeFileSync(src, HTML_SRC);
  const res = await ext.server.api(post("deck", { cwd: WORK, sourcePath: src }), ctxFor("deck"));
  const d = await res.json();
  assert.equal(res.status, 200);
  assert.equal(d.ok, true);
  assert.equal(path.basename(d.path), "server-deck.ppt.html");
  assert.match(readFileSync(d.path, "utf8"), /Server Source/);
  assert.match(readFileSync(d.path, "utf8"), /aiti-ppt-deck:1/);
});

test("POST /deck imports HTML from an http URL and rejects bad sources", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/deck.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(HTML_SRC);
      return;
    }
    if (req.url === "/redir") { res.writeHead(302, { location: "/deck.html" }); res.end(); return; }
    if (req.url === "/big.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("x".repeat(11 * 1024 * 1024));
      return;
    }
    res.writeHead(404); res.end("nope");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const r1 = await ext.server.api(post("deck", { cwd: WORK, sourceUrl: `http://127.0.0.1:${port}/redir`, name: "from-url" }), ctxFor("deck"));
    const d1 = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(d1.ok, true);
    assert.match(readFileSync(d1.path, "utf8"), /Server Source/);

    const r2 = await ext.server.api(post("deck", { cwd: WORK, sourcePath: "relative/path.html" }), ctxFor("deck"));
    assert.equal(r2.status, 400);
    const r3 = await ext.server.api(post("deck", { cwd: WORK, sourceUrl: "file:///etc/passwd" }), ctxFor("deck"));
    assert.equal(r3.status, 400);
    const r4 = await ext.server.api(post("deck", { cwd: WORK, sourcePath: path.join(TMP, "server-deck.html"), name: "" }), ctxFor("deck"));
    assert.equal(r4.status, 200); // still allowed with omitted name
    const r5 = await ext.server.api(post("deck", { cwd: WORK, sourceUrl: `http://127.0.0.1:${port}/big.html` }), ctxFor("deck"));
    assert.equal(r5.status, 413);
    const wrongExt = path.join(TMP, "note.txt");
    writeFileSync(wrongExt, "hi");
    const r6 = await ext.server.api(post("deck", { cwd: WORK, sourcePath: wrongExt }), ctxFor("deck"));
    assert.equal(r6.status, 415);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("POST /deck/background accepts a server path image and validates type", async () => {
  const deckPath = path.join(WORK, "bg-deck.ppt.html");
  writeFileSync(deckPath, HTML_SRC);
  const img = path.join(TMP, "pixel.png");
  writeFileSync(img, Buffer.from("89504e470d0a1a0a001122334455", "hex"));
  const r = await ext.server.api(post("deck/background", { deckPath, sourcePath: img }), { ...ctxFor("deck"), path: ["deck", "background"] });
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.ok, true);
  assert.equal(d.inline, true);
  assert.match(String(d.dataUrl || ""), /^data:image\/png;base64,/);
  const bad = path.join(TMP, "fake.png.txt");
  writeFileSync(bad, "not an image");
  const r2 = await ext.server.api(post("deck/background", { deckPath, sourcePath: bad }), { ...ctxFor("deck"), path: ["deck", "background"] });
  assert.equal(r2.status, 415);
});

test("POST /deck/audio-export writes server path or downloadable artifact", async () => {
  const deckPath = path.join(WORK, "audio-deck.ppt.html");
  writeFileSync(deckPath, HTML_SRC);
  const audioRel = "clip.mp3";
  writeFileSync(path.join(WORK, audioRel), Buffer.from("ID3fake-audio-bytes"));
  const outDir = path.join(TMP, "audio-out");
  mkdirSync(outDir, { recursive: true });

  const r1 = await ext.server.api(post("deck/audio-export", { deckPath, index: 1, src: audioRel, outDir }), { ...ctxFor("deck"), path: ["deck", "audio-export"] });
  const d1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(d1.ok, true);
  assert.equal(d1.saved, true);
  assert.equal(d1.path, path.join(outDir, "audio-deck-slide-2.mp3"));
  assert.equal(readFileSync(d1.path, "utf8"), "ID3fake-audio-bytes");

  const r2 = await ext.server.api(post("deck/audio-export", { deckPath, index: 1, src: audioRel }), { ...ctxFor("deck"), path: ["deck", "audio-export"] });
  const d2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(d2.ok, true);
  assert.match(d2.downloadUrl, /^\/download\/aiti-ppt-/);
  assert.equal(d2.contentType, "audio/mpeg");
  assert.equal(d2.name, "audio-deck-slide-2.mp3");
  const dl = await ext.server.api(new Request("http://127.0.0.1/api/extensions/aiti-ppt" + d2.downloadUrl), { ...ctxFor("download"), path: ["download", d2.id] });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get("content-type"), "audio/mpeg");
  assert.match(dl.headers.get("content-disposition"), /attachment/);
  assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), "ID3fake-audio-bytes");

  const r3 = await ext.server.api(post("deck/audio-export", { deckPath, index: 0, src: "missing.mp3" }), { ...ctxFor("deck"), path: ["deck", "audio-export"] });
  assert.equal(r3.status, 404);
});

test("POST /import validates server path sources before touching the toolkit", async () => {
  const bad = await ext.server.api(post("import", { sourcePath: "relative.pptx" }), ctxFor("import"));
  assert.equal(bad.status, 400);
  const miss = await ext.server.api(post("import", { sourcePath: path.join(TMP, "missing.pptx") }), ctxFor("import"));
  assert.equal(miss.status, 400);
  const txt = path.join(TMP, "not-pptx.txt");
  writeFileSync(txt, "x");
  const wrong = await ext.server.api(post("import", { sourcePath: txt }), ctxFor("import"));
  assert.equal(wrong.status, 415);
});

test.after(() => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
