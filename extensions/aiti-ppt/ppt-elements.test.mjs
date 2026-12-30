/**
 * aiti-ppt deck chrome custom elements: sync engine + API (elements ops, background upload,
 * relative file serving, rename and asset dir migration/copy semantics).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.AITI_PPT_SKILL_DIR = path.resolve(HERE, "../../skills/ppt-deck");

const ext = (await import("./index.ts")).default;
const mod = await import("../../skills/ppt-deck/scripts/ppt-elements.mjs");

const TMP = mkdtempSync(path.join(tmpdir(), "aiti-ppt-elements-test-"));
const WORK = path.join(TMP, "workspace");
mkdirSync(WORK, { recursive: true });

const ctxFor = (work = WORK) => ({
  path: ["status"],
  searchParams: new URLSearchParams(),
  cacheDir: work,
  stateDir: work,
  configDir: work,
});

const post = (route, body) => new Request(`http://127.0.0.1/api/extensions/aiti-ppt/${route}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const DECK = `<!-- aiti-ppt-deck:1 -->
<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Element Deck</title>
<style>.slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #ffffff; color: #111111; font-family: Arial, sans-serif; }</style>
</head><body>
<section class="slide">
  <ppt-background preset="grid" color="#fdfae7" accent="#1e2bfa" angle="135"></ppt-background>
  <h1>One</h1>
  <ppt-header align="left">Header {title}</ppt-header>
  <ppt-footer align="left">Confidential</ppt-footer>
  <ppt-footer align="right"><ppt-page-number format="{n:2} / {total:2}" start="1"></ppt-page-number></ppt-footer>
</section>
<section class="slide" data-pptx-hidden="1"><h1>Hidden</h1></section>
<section class="slide">
  <h1>Three</h1>
  <ppt-footer align="right"><ppt-page-number format="{n} / {total}"></ppt-page-number></ppt-footer>
</section>
<section class="slide">
  <h1>Hold</h1>
  <ppt-footer align="right"><ppt-page-number format="{n} / {total}" mode="hold"></ppt-page-number></ppt-footer>
</section>
<section class="slide">
  <h1>Skip</h1>
  <ppt-footer align="right"><ppt-page-number format="{n} / {total}" mode="skip"></ppt-page-number></ppt-footer>
</section>
<section class="slide">
  <h1>Restart</h1>
  <ppt-footer align="right"><ppt-page-number format="第{n}页 共{subtotal}页 总{total}页" start="5"></ppt-page-number></ppt-footer>
</section>
</body></html>
`;

function api(work) {
  const ctx = ctxFor(work);
  return {
    ctx,
    get: (route, query = "") => ext.server.api(new Request(`http://127.0.0.1/api/extensions/aiti-ppt/${route}${query}`, { method: "GET" }), { ...ctx, path: route.split("/").filter(Boolean), searchParams: new URLSearchParams(query.replace(/^\?/, "")) }),
    post: (route, body) => ext.server.api(post(route, body), { ...ctx, path: route.split("/").filter(Boolean) }),
  };
}

test("syncDeckElements: numbering (hidden/hold/skip/start/total/subtotal/pad), tokens, background style, idempotent", () => {
  const r1 = mod.syncDeckElements(DECK, { filePath: path.join(WORK, "demo.ppt.html"), date: "2026-12-30" });
  assert.equal(r1.changed, true);
  const html = r1.html;
  // visible pages: 1 normal, hidden skipped, 3 normal, 4 hold, 5 skip, 6 restart
  assert.match(html, /<ppt-header align="left"><span class="ppt-el" data-ppt-el="1">Header Element Deck<\/span><\/ppt-header>/);
  assert.match(html, /<ppt-footer align="left"><span class="ppt-el" data-ppt-el="1">Confidential<\/span><\/ppt-footer>/);
  // slide1 n=1 total=3 (counted: 1,3,6), subtotal segment 1 = 2 (slides 1 and 3)
  assert.match(html, /<ppt-page-number format="\{n:2\} \/ \{total:2\}" start="1">01 \/ 03<\/ppt-page-number>/);
  // slide3 n=2 total=3
  assert.match(html, /<ppt-page-number format="\{n\} \/ \{total\}">2 \/ 3<\/ppt-page-number>/);
  // slide4 hold shows previous number 2, not counted
  assert.match(html, /mode="hold">2 \/ 3<\/ppt-page-number>/);
  // slide5 skip: empty + hidden
  assert.match(html, /mode="skip" hidden><\/ppt-page-number>/);
  // slide6 restart at 5; subtotal segment2 = 1 (slide6 only); total = 3
  assert.match(html, /第5页 共1页 总3页/);
  // background derived styles (managed inline style)
  assert.match(html, /<ppt-background preset="grid" color="#fdfae7" accent="#1e2bfa" angle="135" style="background-color: #fdfae7; background-image: url\(&quot;data:image\/svg\+xml/);
  // framework style block generated once
  assert.match(html, /<style data-ppt-elements="1">/);
  // idempotent
  const r2 = mod.syncDeckElements(html, { filePath: path.join(WORK, "demo.ppt.html"), date: "2026-12-30" });
  assert.equal(r2.changed, false);
  assert.equal(r2.html, html);
});

test("syncDeckElements: old deck without elements is untouched", () => {
  const plain = `<!DOCTYPE html><html><head><title>x</title></head><body><section class="slide"><h1>Hello</h1></section></body></html>`;
  const r = mod.syncDeckElements(plain, { filePath: "/tmp/plain.ppt.html" });
  assert.equal(r.changed, false);
  assert.equal(r.html, plain);
  assert.equal(r.elements, 0);
});

test("applyElementsOp: header/footer with scope all/missing/current, page number slot + style, background all, pageMode, clear", () => {
  const opts = { filePath: path.join(WORK, "ops.ppt.html"), date: "2026-12-30" };
  let out = mod.applyElementsOp(DECK, { op: "header", align: "center", text: "Center {title}", style: "font-size: 24px; color: #666; opacity: 0.7", scope: "all" }, opts).html;
  assert.equal((out.match(/<ppt-header align="center"/g) || []).length, 6);
  assert.match(out, /<ppt-header align="center" style="font-size: 24px; color: #666; opacity: 0.7">/);
  // only-missing must not overwrite existing
  out = mod.applyElementsOp(out, { op: "header", align: "center", text: "WRONG", scope: "missing" }, opts).html;
  assert.equal((out.match(/>WRONG</g) || []).length, 0);
  // background all applies to every slide
  out = mod.applyElementsOp(DECK, { op: "background", preset: "dots", color: "#101010", accent: "#00ff00", scope: "all" }, opts).html;
  assert.equal((out.match(/<ppt-background preset="dots"/g) || []).length, 6);
  // background missing on deck where only slide1 has it -> adds to other 5 only
  out = mod.applyElementsOp(DECK, { op: "background", preset: "gradient", color: "#111111", accent: "#222222", scope: "missing" }, opts).html;
  assert.equal((out.match(/<ppt-background preset="grid"/g) || []).length, 1);
  assert.equal((out.match(/<ppt-background preset="gradient"/g) || []).length, 5);
  // page number format + slot move (current slide): existing footer-right page-number moves into header-left zone
  out = mod.applyElementsOp(DECK, { op: "pageNumber", enabled: true, format: "{n} / {total}", slot: "header-left", scope: "current", index: 0 }, opts).html;
  const firstSlideOut = out.split("</section>")[0];
  assert.match(firstSlideOut, /<ppt-header align="left"[^>]*>[\s\S]*<ppt-page-number format="\{n\} \/ \{total\}" start="1">/);
  assert.doesNotMatch(firstSlideOut, /<ppt-footer align="right">[\s\S]*<ppt-page-number/);
  // pageMode hold on slide 3 (index 2) sets mode attr
  out = mod.applyElementsOp(DECK, { op: "pageMode", index: 2, mode: "hold" }, opts).html;
  assert.match(out, /<ppt-page-number format="\{n\} \/ \{total\}" mode="hold">1 \/ 2<\/ppt-page-number>/);
  // pageMode skip on a slide without page number adds a hidden placeholder marker
  out = mod.applyElementsOp(DECK, { op: "pageMode", index: 1, mode: "skip" }, opts).html;
  assert.match(out, /<ppt-page-number mode="skip" hidden><\/ppt-page-number>/);
  // clear header/footer/background on current slide
  out = mod.applyElementsOp(DECK, { op: "clear", index: 0, targets: ["header", "footer", "background"] }, opts).html;
  assert.doesNotMatch(out, /<ppt-header align="left">/);
  assert.doesNotMatch(out, /<ppt-background/);
  // extractChromeElements + insertChromeIntoSkeleton inherits chrome for new pages
  const chrome = mod.extractChromeElements(DECK);
  assert.match(chrome, /ppt-background/);
  assert.match(chrome, /ppt-page-number/);
  const blank = `<section class="slide"><h2>New</h2></section>`;
  const withChrome = mod.insertChromeIntoSkeleton(blank, chrome);
  const synced = mod.syncDeckElements(withChrome, opts);
  assert.match(synced.html, /<ppt-background preset="grid"/);
  assert.match(synced.html, /<ppt-footer align="right">/);
});

test("API: /deck/elements operations + auto sync after page ops + new page inherits chrome", async () => {
  const deckPath = path.join(WORK, "api-elements.ppt.html");
  writeFileSync(deckPath, mod.syncDeckElements(DECK, { filePath: deckPath, date: "2026-12-30" }).html);
  const a7 = api();

  const st = await (await a7.get("status")).json();
  assert.equal(st.elements, true);

  // header apply current
  let r = await a7.post("deck/elements", { path: deckPath, op: "header", align: "left", text: "HDR {title}", style: "font-size: 22px; color: #333; opacity: 0.8", scope: "current", index: 2 });
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.ok, true);
  let html = readFileSync(deckPath, "utf8");
  assert.match(html, /<ppt-header align="left" style="font-size: 22px; color: #333; opacity: 0.8"><span class="ppt-el" data-ppt-el="1">HDR Element Deck<\/span><\/ppt-header>/);

  // background all dots
  r = await a7.post("deck/elements", { path: deckPath, op: "background", preset: "dots", color: "#ffffff", accent: "#ff0055", scope: "all" });
  body = await r.json();
  assert.equal(body.ok, true);
  html = readFileSync(deckPath, "utf8");
  assert.equal((html.match(/<ppt-background preset="dots"/g) || []).length, 6);

  // page ops: new page after slide 1 inherits chrome + numbers refreshed
  const beforeCount = mod.scanSlides(html).length;
  r = await a7.post("deck/page/new", { path: deckPath, index: 0 });
  body = await r.json();
  assert.equal(body.ok, true);
  html = readFileSync(deckPath, "utf8");
  assert.equal(mod.scanSlides(html).length, beforeCount + 1);
  const newSlide = mod.scanSlides(html)[1];
  const newSlideHtml = html.slice(newSlide.start, newSlide.end);
  assert.match(newSlideHtml, /<ppt-background preset="dots"/);
  assert.match(newSlideHtml, /<ppt-page-number format="\{n:2\} \/ \{total:2\}" start="1">01 \/ 04<\/ppt-page-number>/);
  // original slide 2 (previously slide1) now has n=02 / 04 (it kept the start="1" element? new blank copied page-number too)
  // hide a page -> numbers recompute (total drops)
  r = await a7.post("deck/page/visibility", { path: deckPath, index: 0, hidden: true });
  body = await r.json();
  assert.equal(body.hidden, true);
  html = readFileSync(deckPath, "utf8");
  assert.match(html, /02 \/ 03|01 \/ 03/);

  // delete new page -> numbers recompute back
  r = await a7.post("deck/page/delete", { path: deckPath, index: 0 });
  body = await r.json();
  assert.equal(body.ok, true);
  html = readFileSync(deckPath, "utf8");
  assert.doesNotMatch(html, /HDR Element Deck<\/span><\/ppt-header>\s*<\/section>\s*<section class="slide"[^>]*>\s*<ppt-background[^>]*>\s*<h1>Hidden/);
});

test("API: background upload stores hash-named file in deck asset dir with meta.json; GET /deck/file serves it; no data URL inline", async () => {
  const deckPath = path.join(WORK, "bg-deck.ppt.html");
  writeFileSync(deckPath, DECK);
  const a7 = api();
  // small uploads (<= 64 KB) are inlined as data URLs, no file/dir is created
  const smallPng = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001", "hex");
  const rs = await a7.post("deck/background", { deckPath, name: "tiny.png", mime: "image/png", base64: smallPng.toString("base64") });
  const smallBody = await rs.json();
  assert.equal(rs.status, 200);
  assert.equal(smallBody.inline, true);
  assert.match(smallBody.dataUrl, /^data:image\/png;base64,/);
  assert.ok(!existsSync(path.join(WORK, mod.deckAssetsDirname(deckPath))), "no asset dir for inlined small images");
  // large uploads (> 64 KB) go to the deck asset dir as hash-named files
  const png = Buffer.concat([smallPng, Buffer.alloc(70 * 1024, 7)]);
  assert.equal(mod.deckAssetsDirname(deckPath), "bg-deck-" + (await import("node:crypto")).createHash("sha1").update("bg-deck").digest("hex").slice(0, 8) + ".ppt.assets");
  const r = await a7.post("deck/background", { deckPath, name: "My Photo.PNG", mime: "image/png", base64: png.toString("base64") });
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.inline, false);
  const m = /^bg-deck-[0-9a-f]{8}\.ppt\.assets\/bg-[0-9a-f]{16}\.png$/.exec(body.rel);
  assert.ok(m, `unexpected rel ${body.rel}`);
  const abs = path.join(WORK, body.rel);
  assert.ok(existsSync(abs));
  assert.deepEqual(readFileSync(abs), png);
  const meta = JSON.parse(readFileSync(path.join(WORK, body.rel.split("/")[0], "meta.json"), "utf8"));
  assert.equal(meta.source, "bg-deck.ppt.html");
  // apply background image -> attribute stores relative path (not data URL)
  const r2 = await a7.post("deck/elements", { path: deckPath, op: "background", preset: "image", image: body.rel, scope: "current", index: 0 });
  assert.equal((await r2.json()).ok, true);
  const html = readFileSync(deckPath, "utf8");
  assert.match(html, new RegExp(`<ppt-background preset="image"[^>]* image="${body.rel.replace(/[.]/g, "\\.")}"`));
  assert.match(html, new RegExp(`url\\(&quot;${body.rel.replace(/[.]/g, "\\.")}&quot;\\)`));
  // file endpoint serves the image bytes
  const q = `?deckPath=${encodeURIComponent(deckPath)}&rel=${encodeURIComponent(body.rel)}`;
  const fr = await a7.get("deck/file", q);
  assert.equal(fr.status, 200);
  assert.equal(fr.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await fr.arrayBuffer()), png);
  // traversal rejected
  const bad = await a7.get("deck/file", `?deckPath=${encodeURIComponent(deckPath)}&rel=${encodeURIComponent("../../etc/passwd")}`);
  assert.equal(bad.status, 400);
});

test("rename API moves deck + asset dir and rewrites refs/meta; external copy gets its own asset copy", async () => {
  const a7 = api();
  const dir = path.join(WORK, "rename");
  mkdirSync(dir, { recursive: true });
  const oldPath = path.join(dir, "alpha.ppt.html");
  const assetsName = mod.deckAssetsDirname(oldPath);
  const assetsDir = path.join(dir, assetsName);
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(path.join(assetsDir, "meta.json"), JSON.stringify({ version: 1, source: "alpha.ppt.html" }));
  writeFileSync(path.join(assetsDir, "bg-1111111111111111.png"), Buffer.from("img-a"));
  writeFileSync(path.join(assetsDir, "unused.png"), Buffer.from("unused"));
  const html = `<!-- aiti-ppt-deck:1 --><!DOCTYPE html><html><head><title>A</title></head><body><section class="slide"><ppt-background preset="image" image="${assetsName}/bg-1111111111111111.png"></ppt-background><h1>A</h1></section></body></html>`;
  writeFileSync(oldPath, html);

  // external copy while original still exists -> copy own referenced files, leave original intact
  const copyPath = path.join(dir, "beta.ppt.html");
  writeFileSync(copyPath, html);
  let mr = await a7.post("deck/manifest", { path: copyPath });
  assert.equal(mr.status, 200);
  const betaAssets = mod.deckAssetsDirname(copyPath);
  assert.notEqual(betaAssets, assetsName);
  assert.ok(existsSync(path.join(dir, betaAssets, "bg-1111111111111111.png")), "copied asset must exist in beta's own dir");
  assert.ok(!existsSync(path.join(dir, betaAssets, "unused.png")), "copy only files referenced by the deck");
  assert.ok(existsSync(path.join(dir, assetsName, "bg-1111111111111111.png")), "original assets dir untouched");
  assert.equal(JSON.parse(readFileSync(path.join(dir, betaAssets, "meta.json"), "utf8")).source, "beta.ppt.html");
  const betaHtml = readFileSync(copyPath, "utf8");
  assert.match(betaHtml, new RegExp(`${betaAssets.replace(/[.]/g, "\\.")}/bg-1111111111111111\\.png`));
  assert.doesNotMatch(betaHtml, new RegExp(`${assetsName.replace(/[.]/g, "\\.")}/`));

  // rename API -> moves dir to new hash name, rewrites refs + meta
  const rr = await a7.post("deck/rename", { path: oldPath, name: "gamma" });
  assert.equal(rr.status, 200);
  const rdata = await rr.json();
  assert.equal(rdata.path, path.join(dir, "gamma.ppt.html"));
  assert.ok(existsSync(path.join(dir, "gamma.ppt.html")));
  assert.ok(!existsSync(oldPath));
  const gammaAssets = mod.deckAssetsDirname(path.join(dir, "gamma.ppt.html"));
  assert.ok(existsSync(path.join(dir, gammaAssets, "bg-1111111111111111.png")));
  assert.ok(!existsSync(assetsDir), "old asset dir moved away");
  assert.equal(JSON.parse(readFileSync(path.join(dir, gammaAssets, "meta.json"), "utf8")).source, "gamma.ppt.html");
  const gammaHtml = readFileSync(path.join(dir, "gamma.ppt.html"), "utf8");
  assert.match(gammaHtml, new RegExp(`${gammaAssets.replace(/[.]/g, "\\.")}/bg-1111111111111111\\.png`));
  // same-name/invalid name guards
  assert.equal((await a7.post("deck/rename", { path: rdata.path, name: "../evil" })).status, 400);
});

test("legacy <stem>.ppt.assets dir migrates on open and rewrites narration element src", async () => {
  const a7 = api();
  const dir = path.join(WORK, "legacy");
  mkdirSync(dir, { recursive: true });
  const deckPath = path.join(dir, "old.ppt.html");
  const legacyDir = path.join(dir, "old.ppt.assets");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(path.join(legacyDir, "narration-1.mp3"), Buffer.from("MP3"));
  const html = `<!-- aiti-ppt-deck:1 --><!DOCTYPE html><html><head><title>Old</title></head><body><section class="slide"><h1>Old</h1><ppt-narration source="upload" src="old.ppt.assets/narration-1.mp3" audio-duration="1000">hi</ppt-narration></section></body></html>`;
  writeFileSync(deckPath, html);
  const r = await a7.post("deck/manifest", { path: deckPath });
  assert.equal(r.status, 200);
  const newDirName = mod.deckAssetsDirname(deckPath);
  assert.ok(existsSync(path.join(dir, newDirName, "narration-1.mp3")));
  assert.ok(!existsSync(legacyDir));
  const migrated = readFileSync(deckPath, "utf8");
  assert.match(migrated, new RegExp(`src="${newDirName.replace(/[.]/g, "\\.")}/narration-1\\.mp3"`));
  assert.match(migrated, /<ppt-narration source="upload"[^>]*>hi<\/ppt-narration>/);
  assert.equal(JSON.parse(readFileSync(path.join(dir, newDirName, "meta.json"), "utf8")).source, "old.ppt.html");
});

test("syncDeckElements: <ppt-narration> canonicalizes attrs + escaped script text; applyNarrationUpdates merges fields", () => {
  const opts = { filePath: path.join(WORK, "narr.ppt.html"), date: "2026-12-30" };
  const html = `<!DOCTYPE html><html><head><title>N</title></head><body>
<section class="slide"><h1>N</h1><ppt-narration source="record" src="a-12345678.ppt.assets/narration-0123456789abcdef.webm" duration="12000" audio-duration="12400" mime="audio/webm" recorded="2026-12-30T08:00:00Z" subtitle="sub">你好 &amp; 世界</ppt-narration></section>
<section class="slide"><h1>T</h1><ppt-narration>  纯 TTS 脚本  </ppt-narration></section>
</body></html>`;
  const r = mod.syncDeckElements(html, opts);
  assert.equal(r.changed, true);
  assert.match(r.html, /<ppt-narration source="record" src="a-12345678\.ppt\.assets\/narration-0123456789abcdef\.webm" duration="12000" audio-duration="12400" mime="audio\/webm" recorded="2026-12-30T08:00:00Z" subtitle="sub">你好 &amp; 世界<\/ppt-narration>/);
  assert.match(r.html, /<ppt-narration source="tts">纯 TTS 脚本<\/ppt-narration>/);
  assert.match(r.html, /ppt-narration \{ display: none !important; \}/);
  assert.equal(mod.syncDeckElements(r.html, opts).changed, false);
  const parsed = mod.readNarrationElements(r.html);
  assert.equal(parsed[0].source, "record");
  assert.equal(parsed[0].text, "你好 & 世界");
  assert.equal(parsed[0].duration, 12000);
  assert.equal(parsed[0].audioDuration, 12400);
  assert.equal(parsed[0].subtitle, "sub");
  assert.equal(parsed[1].source, "tts");
  assert.equal(parsed[1].text, "纯 TTS 脚本");

  // update text/duration/subtitle while preserving the recording source
  let up = mod.applyNarrationUpdates(r.html, [{ index: 0, text: "新脚本", duration: 9000, subtitle: "新字幕" }], opts);
  assert.match(up.html, /<ppt-narration source="record" src="a-12345678\.ppt\.assets\/narration-0123456789abcdef\.webm" duration="9000" audio-duration="12400" mime="audio\/webm" recorded="2026-12-30T08:00:00Z" subtitle="新字幕">新脚本<\/ppt-narration>/);
  // restore TTS source: keeps text/timing/subtitle, drops audio attrs
  up = mod.applyNarrationUpdates(up.html, [{ index: 0, source: "tts", src: null, "audio-duration": null, mime: null, recorded: null }], opts);
  assert.match(up.html, /<ppt-narration source="tts" duration="9000" subtitle="新字幕">新脚本<\/ppt-narration>/);
  // empty tts element is removed by the op
  up = mod.applyNarrationUpdates(up.html, [{ index: 1, text: "", duration: null, subtitle: null }], opts);
  assert.equal(mod.readNarrationElements(up.html)[1], null);
  // chrome extraction never copies narration elements to new pages
  assert.doesNotMatch(mod.extractChromeElements(html), /ppt-narration/);
});

test("API: /deck/recording attach/clear, narration save merges attrs, clear moves shared-safe files to trash", async () => {
  const a7 = api();
  const dir = path.join(WORK, "recording");
  mkdirSync(dir, { recursive: true });
  const deckPath = path.join(dir, "rec.ppt.html");
  writeFileSync(deckPath, `<!DOCTYPE html><html><head><title>Rec</title></head><body>
<section class="slide"><h1>One</h1><ppt-narration source="tts" duration="3000">第一页脚本</ppt-narration></section>
<section class="slide"><h1>Two</h1><ppt-narration source="tts" duration="2000">第二页脚本</ppt-narration></section>
</body></html>`);
  const st = await (await a7.get("status")).json();
  assert.equal(st.recording, true);

  // attach the same wav bytes to both slides -> one content-addressed file, dedupe on the second
  const wav = Buffer.from("RIFF-xxxxxxxx-WAVE-fake-audio");
  const hash = (await import("node:crypto")).createHash("sha1").update(wav).digest("hex").slice(0, 16);
  const assetsName = mod.deckAssetsDirname(deckPath);
  let r = await a7.post("deck/recording", { path: deckPath, op: "attach", index: 0, base64: wav.toString("base64"), mime: "audio/wav", name: "take1.wav", durationMs: 4200, source: "record" });
  let body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.rel, `${assetsName}/narration-${hash}.wav`);
  assert.equal(body.deduped, false);
  let html = readFileSync(deckPath, "utf8");
  assert.ok(html.includes(`<ppt-narration source="record" src="${assetsName}/narration-${hash}.wav" duration="3000" audio-duration="4200" mime="audio/wav"`));
  assert.ok(existsSync(path.join(dir, body.rel)));

  r = await a7.post("deck/recording", { path: deckPath, op: "attach", index: 1, base64: wav.toString("base64"), mime: "audio/wav", name: "take2.wav", durationMs: 4200, source: "upload" });
  body = await r.json();
  assert.equal(body.deduped, true);
  assert.equal(body.rel, `${assetsName}/narration-${hash}.wav`);
  html = readFileSync(deckPath, "utf8");
  assert.match(html, /<ppt-narration source="upload"[^>]*>第二页脚本<\/ppt-narration>/);

  // narration save updates text/duration/subtitle on elements while preserving audio source/attrs
  r = await a7.post("deck/narration", { path: deckPath, narration: { version: 1, slides: [{ text: "改过的脚本", durationMs: 5000, subtitle: "字幕一" }, { text: "第二页脚本", durationMs: 2500 }] } });
  body = await r.json();
  assert.equal(r.status, 200);
  html = readFileSync(deckPath, "utf8");
  assert.match(html, /<ppt-narration source="record"[^>]* duration="5000"[^>]* subtitle="字幕一">改过的脚本<\/ppt-narration>/);
  assert.match(html, /src="[^"]*narration-[0-9a-f]{16}\.wav"/);

  // clearing slide 0 restores TTS but keeps the shared file (slide 1 still references it)
  r = await a7.post("deck/recording", { path: deckPath, op: "use-tts", index: 0 });
  body = await r.json();
  assert.equal(r.status, 200);
  html = readFileSync(deckPath, "utf8");
  assert.match(html, /<ppt-narration source="tts" duration="5000" subtitle="字幕一">改过的脚本<\/ppt-narration>/);
  assert.ok(existsSync(path.join(dir, `${assetsName}/narration-${hash}.wav`)), "shared clip must not be trashed");

  // clearing the last reference moves the clip to the OS trash (file disappears from the deck)
  r = await a7.post("deck/recording", { path: deckPath, op: "clear", index: 1 });
  body = await r.json();
  assert.equal(r.status, 200);
  html = readFileSync(deckPath, "utf8");
  assert.match(html, /<ppt-narration source="tts" duration="2500">第二页脚本<\/ppt-narration>/);
  assert.equal(existsSync(path.join(dir, `${assetsName}/narration-${hash}.wav`)), false, "unreferenced clip is moved to trash");
});

test("publish --inline-assets inlines referenced local assets as data URLs (single-file site)", async () => {
  const a7 = api();
  const dir = path.join(WORK, "pub-inline");
  mkdirSync(dir, { recursive: true });
  const deckPath = path.join(dir, "site.ppt.html");
  const assetsName = mod.deckAssetsDirname(deckPath);
  mkdirSync(path.join(dir, assetsName), { recursive: true });
  writeFileSync(path.join(dir, assetsName, "meta.json"), JSON.stringify({ version: 1, source: "site.ppt.html" }));
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001", "hex");
  writeFileSync(path.join(dir, assetsName, "bg-aaaaaaaaaaaaaaaa.png"), png);
  const html = `<!-- aiti-ppt-deck:1 --><!DOCTYPE html><html><head><title>Inline Site</title></head><body><section class="slide"><ppt-background preset="image" image="${assetsName}/bg-aaaaaaaaaaaaaaaa.png"></ppt-background><h1>Inline</h1></section></body></html>`;
  writeFileSync(deckPath, html);
  const outParent = path.join(WORK, "pub-inline-out");
  mkdirSync(outParent, { recursive: true });
  const r = await a7.post("publish", { deckPath, target: "local", voice: false, inlineAssets: true, outDir: outParent });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.ok, true);
  const outDir = String(d.dir || "");
  const index = readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.match(index, /data:image\/png;base64,/);
  assert.ok(!existsSync(path.join(outDir, assetsName)), "no asset dir copied when inlining everything");
  const manifest = JSON.parse(readFileSync(path.join(outDir, "manifest.json"), "utf8"));
  assert.equal(manifest.inlineAssets, true);
  assert.ok(manifest.inlinedAssets >= 1);
});

test("style block: default color inherits slide text; 960px decks scale chrome by 0.5", () => {
  const deck960 = `<!DOCTYPE html><html><head><style>.slide { width: 960px; height: 540px; position: relative; overflow: hidden; }</style></head><body>
<section class="slide"><ppt-footer align="left">F</ppt-footer><ppt-footer align="right"><ppt-page-number format="{n} / {total}"></ppt-page-number></ppt-footer></section>
</body></html>`;
  const r = mod.syncDeckElements(deck960, { filePath: "deck960.ppt.html" });
  assert.match(r.html, /font-size: 12px/);
  assert.match(r.html, /color: inherit/);
  assert.doesNotMatch(r.html, /color: #111111/);
});

test("header/footer !unset removes managed inline declarations; color falls back to CSS", () => {
  const opts = { filePath: path.join(WORK, "unset.ppt.html") };
  let html = mod.applyElementsOp(DECK, { op: "header", align: "left", text: "H", style: "font-size: 30px; color: #ff0000; opacity: 0.9", scope: "current", index: 0 }, opts).html;
  assert.match(html, /<ppt-header align="left" style="font-size: 30px; color: #ff0000; opacity: 0.9">/);
  html = mod.applyElementsOp(html, { op: "header", align: "left", text: "H", style: "font-size: !unset; color: !unset; opacity: 0.5", scope: "current", index: 0 }, opts).html;
  assert.match(html, /<ppt-header align="left" style="opacity: 0.5">/);
  assert.doesNotMatch(html, /<ppt-header align="left"[^>]*color:/);
});

test("pageNumber start with scope=all sets only the first target and keeps per-slide starts; null clears it", () => {
  const opts = { filePath: path.join(WORK, "starts.ppt.html") };
  const base = `<!DOCTYPE html><html><head><style>.slide{width:1920px;height:1080px;position:relative;overflow:hidden}</style></head><body>
<section class="slide"><ppt-footer align="right"><ppt-page-number format="{n}" start="3">3</ppt-page-number></ppt-footer></section>
<section class="slide"><ppt-footer align="right"><ppt-page-number format="{n}">4</ppt-page-number></ppt-footer></section>
<section class="slide"><ppt-footer align="right"><ppt-page-number format="{n}">5</ppt-page-number></ppt-footer></section>
</body></html>`;
  let html = mod.applyElementsOp(base, { op: "pageNumber", enabled: true, format: "{n}", slot: "footer-right", start: 10, scope: "all" }, opts).html;
  const starts = [...html.matchAll(/<ppt-page-number[^>]*\bstart="(\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(starts, ["10"], "only first target gets start; no synthetic resets on the rest");
  html = mod.applyElementsOp(html, { op: "pageNumber", enabled: true, format: "{n}", slot: "footer-right", start: null, scope: "all" }, opts).html;
  assert.doesNotMatch(html, /<ppt-page-number[^>]*\bstart=/);
});

test("legacy asset dir without meta.json: copied deck copies referenced files, original deck keeps its dir", async () => {
  const a7 = api();
  const dir = path.join(WORK, "legacy-copy");
  mkdirSync(dir, { recursive: true });
  const oldDir = path.join(dir, "orig.ppt.assets");
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(path.join(oldDir, "used.png"), Buffer.from("used"));
  writeFileSync(path.join(oldDir, "other.png"), Buffer.from("other"));
  const html = `<!-- aiti-ppt-deck:1 --><!DOCTYPE html><html><head><title>L</title></head><body><section class="slide"><ppt-background preset="image" image="orig.ppt.assets/used.png"></ppt-background><h1>X</h1></section></body></html>`;
  writeFileSync(path.join(dir, "orig.ppt.html"), html);
  const copyPath = path.join(dir, "copy.ppt.html");
  writeFileSync(copyPath, html);
  const r = await a7.post("deck/manifest", { path: copyPath });
  assert.equal(r.status, 200);
  const copyDir = mod.deckAssetsDirname(copyPath);
  assert.ok(existsSync(path.join(dir, copyDir, "used.png")));
  assert.ok(!existsSync(path.join(dir, copyDir, "other.png")), "only referenced files copied");
  assert.ok(existsSync(path.join(oldDir, "used.png")) && existsSync(path.join(oldDir, "other.png")), "original dir intact");
  assert.equal(JSON.parse(readFileSync(path.join(dir, copyDir, "meta.json"), "utf8")).source, "copy.ppt.html");
  const copyHtml = readFileSync(copyPath, "utf8");
  assert.match(copyHtml, new RegExp(`${copyDir.replace(/[.]/g, "\\.")}/used\\.png`));
});

test.after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
