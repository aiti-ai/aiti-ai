/**
 * aiti-ppt web editor server contracts: /deck/visual, optimistic-lock saves with
 * three-way history snapshots, page-level operations (new/duplicate/delete/hide)
 * and the patch-slide CLI helper.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.AITI_PPT_SKILL_DIR = path.resolve(HERE, "../../skills/ppt-deck");

const ext = (await import("./index.ts")).default;
const TMP = mkdtempSync(path.join(tmpdir(), "aiti-ppt-webeditor-test-"));
const WORK = path.join(TMP, "work");
mkdirSync(WORK, { recursive: true });

function ctx(parts, method = "POST") {
  return { path: parts, searchParams: new URLSearchParams(), cacheDir: path.join(WORK, "cache"), stateDir: path.join(WORK, "state"), configDir: WORK };
}
const req = (url, method = "POST", body) => new Request("http://127.0.0.1/api/extensions/aiti-ppt/" + url, {
  method,
  ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
});
const api = (parts, url, method, body) => ext.server.api(req(url, method, body), ctx(parts, method));

const DECK = path.join(WORK, "webedit.ppt.html");
const deckHtml = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>.slide{width:1920px;height:1080px;position:relative;overflow:hidden}h2{color:#123456;font-size:64px}</style>
<style id="ppt-deck-image-vars-1">:root{--ppt-img-1:url("data:image/png;base64,AAAA");--ppt-img-2:url("data:image/png;base64,BBBB");}</style>
</head><body>
<section class="slide" data-pptx-notes="第一页备注"><h2>第一页</h2><div class="ph" style="background-image:var(--ppt-img-1)"></div></section>
<section class="slide" data-pptx-hidden="1" data-pptx-notes="隐藏页"><h2>隐藏页</h2></section>
<section class="slide"><h2>第三页</h2></section>
<script type="application/json" id="aiti-ppt-narration">{"version":1,"voice":"","rate":1,"slides":[{"text":"a","durationMs":1000},{"text":"b","durationMs":1000},{"text":"c","durationMs":1000}]}</script>
</body></html>`;
writeFileSync(DECK, deckHtml, "utf8");

const visual = async (index) => {
  const res = await api(["deck", "visual"], "deck/visual", "POST", { path: DECK, index });
  return { status: res.status, body: await res.json() };
};
const slideRaw = async (index) => {
  const res = await api(["deck", "slide-raw"], "deck/slide-raw", "POST", { path: DECK, index });
  return { status: res.status, body: await res.json() };
};
const manifest = async () => {
  const res = await api(["deck", "manifest"], "deck/manifest", "POST", { path: DECK });
  return res.json();
};

test("deck/visual returns raw slide html, header css, referenced vars css and content hash", async () => {
  const md = await manifest();
  assert.equal(md.ok, true);
  assert.equal(md.slideCount, 3);
  assert.deepEqual(md.hidden, [false, true, false]);
  assert.equal(md.notes[0], "第一页备注");

  const v = await visual(0);
  assert.equal(v.status, 200);
  assert.equal(v.body.ok, true);
  assert.equal(v.body.slideCount, 3);
  assert.match(v.body.html, /<h2>第一页<\/h2>/);
  assert.match(v.body.html, /var\(--ppt-img-1\)/);
  assert.match(v.body.css, /h2\{color:#123456/);
  assert.equal(v.body.css.includes("--ppt-img-1"), false, "image var block must not be part of deck css");
  assert.match(v.body.varsCss, /--ppt-img-1:url\("data:image\/png;base64,AAAA"\)/);
  assert.equal(v.body.varsCss.includes("--ppt-img-2"), false, "unreferenced image var must not be inlined");
  assert.match(v.body.hash, /^[0-9a-f]{16}$/);

  const bad = await visual(9);
  assert.equal(bad.status, 400);
  const raw = await slideRaw(0);
  assert.equal(raw.body.hash, v.body.hash);

  const notDeck = await api(["deck", "visual"], "deck/visual", "POST", { path: path.join(WORK, "other.html"), index: 0 });
  assert.equal(notDeck.status, 400);
});

test("deck/slide optimistic lock: save ok -> revision stored; stale baseHash -> 409 with base/local/remote snapshots", async () => {
  const raw0 = await slideRaw(0);
  const baseHash = raw0.body.hash;
  const firstEdit = raw0.body.html.replace("<h2>第一页</h2>", "<h2>第一页 - 已编辑</h2>");

  const save1 = await api(["deck", "slide"], "deck/slide", "POST", { path: DECK, index: 0, html: firstEdit, baseHash });
  assert.equal(save1.status, 200);
  const saved1 = await save1.json();
  assert.equal(saved1.ok, true);
  assert.match(saved1.hash, /^[0-9a-f]{16}$/);
  assert.notEqual(saved1.hash, baseHash);

  // stale save (still sending the old baseHash) must be rejected with conflict snapshots
  const localHtml = raw0.body.html.replace("<h2>第一页</h2>", "<h2>本地改动</h2>");
  const conflictRes = await api(["deck", "slide"], "deck/slide", "POST", { path: DECK, index: 0, html: localHtml, baseHash });
  assert.equal(conflictRes.status, 409);
  const conflict = await conflictRes.json();
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, "conflict");
  assert.equal(conflict.currentHash, saved1.hash);
  assert.ok(conflict.conflictId);
  assert.ok(conflict.files.base && conflict.files.local && conflict.files.remote);
  assert.equal(readFileSync(conflict.files.local, "utf8"), localHtml);
  assert.match(readFileSync(conflict.files.remote, "utf8"), /第一页 - 已编辑/);
  assert.match(readFileSync(conflict.files.base, "utf8"), /<h2>第一页<\/h2>/);

  // disk is untouched by the rejected save
  const after = await slideRaw(0);
  assert.equal(after.body.hash, saved1.hash);

  const histRes = await api(["deck", "history"], "deck/history", "POST", { path: DECK, index: 0 });
  const hist = await histRes.json();
  assert.equal(hist.ok, true);
  assert.ok(hist.entries.length >= 2);
  assert.equal(hist.entries[0].kind, "conflict");
  assert.ok(hist.entries.some((e) => e.kind === "save" && e.hash === saved1.hash));
});

test("page operations: duplicate/new insert after index, visibility toggles data-pptx-hidden, delete keeps >= 1 page, narration stays aligned", async () => {
  // duplicate slide 0 -> inserted at index 1
  const dupRes = await api(["deck", "page", "duplicate"], "deck/page/duplicate", "POST", { path: DECK, index: 0 });
  const dup = await dupRes.json();
  assert.equal(dupRes.status, 200);
  assert.equal(dup.ok, true);
  assert.equal(dup.index, 1);
  assert.equal(dup.slideCount, 4);
  const raw1 = await slideRaw(1);
  assert.match(raw1.body.html, /第一页 - 已编辑/);
  let md = await manifest();
  assert.deepEqual(md.hidden, [false, false, true, false]);
  assert.equal(md.narration.slides.length, 4);
  assert.equal(md.narration.slides[1].text, "a");

  // new blank slide after index 0
  const newRes = await api(["deck", "page", "new"], "deck/page/new", "POST", { path: DECK, index: 0 });
  const created = await newRes.json();
  assert.equal(newRes.status, 200);
  assert.equal(created.index, 1);
  assert.equal(created.slideCount, 5);
  const newRaw = await slideRaw(1);
  assert.match(newRaw.body.html, /class="slide"/);
  assert.match(newRaw.body.html, /新的一页/);
  md = await manifest();
  assert.equal(md.narration.slides.length, 5);
  assert.equal(md.narration.slides[1].text, "");

  // visibility toggle on slide 0
  const hideRes = await api(["deck", "page", "visibility"], "deck/page/visibility", "POST", { path: DECK, index: 0, hidden: true });
  const hidden = await hideRes.json();
  assert.equal(hideRes.status, 200);
  assert.equal(hidden.hidden, true);
  assert.match((await slideRaw(0)).body.html, /^<section class="slide" data-pptx-notes="第一页备注" data-pptx-hidden="1">/);
  md = await manifest();
  assert.equal(md.hidden[0], true);
  const showRes = await api(["deck", "page", "visibility"], "deck/page/visibility", "POST", { path: DECK, index: 0, hidden: false });
  const shown = await showRes.json();
  assert.equal(shown.hidden, false);
  assert.equal((await slideRaw(0)).body.html.includes("data-pptx-hidden"), false);

  // delete until one page remains, then the last delete is rejected
  let count = 5;
  while (count > 1) {
    const delRes = await api(["deck", "page", "delete"], "deck/page/delete", "POST", { path: DECK, index: count - 1 });
    const del = await delRes.json();
    assert.equal(delRes.status, 200);
    assert.equal(del.slideCount, count - 1);
    count -= 1;
  }
  md = await manifest();
  assert.equal(md.slideCount, 1);
  assert.equal(md.narration.slides.length, 1);
  const lastDel = await api(["deck", "page", "delete"], "deck/page/delete", "POST", { path: DECK, index: 0 });
  assert.equal(lastDel.status, 400);
});

test("PUT /deck honours baseMtimeMs optimistic lock", async () => {
  const st = statSync(DECK);
  const okRes = await api(["deck"], "deck", "PUT", { path: DECK, html: readFileSync(DECK, "utf8").replace(withMarkerRegExp(), ""), baseMtimeMs: st.mtimeMs });
  assert.equal(okRes.status, 200);
  const staleRes = await api(["deck"], "deck", "PUT", { path: DECK, html: "<html><body></body></html>", baseMtimeMs: st.mtimeMs - 5000 });
  assert.equal(staleRes.status, 409);
  const stale = await staleRes.json();
  assert.equal(stale.error, "conflict");
});

function withMarkerRegExp() {
  return /^<!-- aiti-ppt-deck:[^>]*-->\s*/;
}

test("patch-slide.mjs replaces one slide atomically and reports the new hash", async () => {
  const merged = path.join(WORK, "merged.html");
  writeFileSync(merged, '<section class="slide"><h2>AI 合并结果</h2><p>ok</p></section>', "utf8");
  const out = execFileSync(process.execPath, [path.join(HERE, "tools", "patch-slide.mjs"), "--deck", DECK, "--index", "0", "--html", merged], { encoding: "utf8" });
  const info = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(info.ok, true);
  assert.equal(info.index, 0);
  assert.match(info.hash, /^[0-9a-f]{16}$/);
  const raw = await slideRaw(0);
  assert.match(raw.body.html, /AI 合并结果/);
  assert.equal(raw.body.hash, info.hash);
  const newDeck = path.join(WORK, "history-capture.ppt.html");
  writeFileSync(newDeck, deckHtml, "utf8");
  const capRes = await api(["deck", "history", "capture"], "deck/history/capture", "POST", {
    path: newDeck, index: 0,
    base: "<section class=\"slide\">base</section>",
    local: "<section class=\"slide\">local</section>",
    remote: "<section class=\"slide\">remote</section>",
  });
  const cap = await capRes.json();
  assert.equal(capRes.status, 200);
  assert.ok(existsSync(cap.files.base) && existsSync(cap.files.local) && existsSync(cap.files.remote));
});

test("history list includes previews and restore replays a revision with optimistic lock", async () => {
  const deck = path.join(WORK, "restore.ppt.html");
  writeFileSync(deck, `<!DOCTYPE html><html><head><style>.slide{width:1920px;height:1080px}</style></head><body>\n<section class="slide"><h2>版本一</h2></section>\n</body></html>`, "utf8");
  const vis0 = await (await api(["deck", "visual"], "deck/visual", "POST", { path: deck, index: 0 })).json();
  assert.equal(vis0.ok, true);
  const raw0 = await (await api(["deck", "slide-raw"], "deck/slide-raw", "POST", { path: deck, index: 0 })).json();
  const v2 = raw0.html.replace("版本一", "版本二");
  const save2 = await (await api(["deck", "slide"], "deck/slide", "POST", { path: deck, index: 0, html: v2, baseHash: raw0.hash })).json();
  assert.equal(save2.ok, true);

  const list = await (await api(["deck", "history"], "deck/history", "POST", { path: deck, index: 0 })).json();
  assert.equal(list.ok, true);
  const saveEntry = list.entries.find((e) => e.kind === "save" && e.hash === save2.hash);
  assert.ok(saveEntry);
  assert.match(String(saveEntry.preview || ""), /版本二/);
  assert.ok(Number(saveEntry.size) > 0);

  // restore an older revision (the seeded base snapshot containing the first version)
  const baseEntry = list.entries.find((e) => e.kind === "base" && /版本一/.test(String(e.preview || "")));
  assert.ok(baseEntry, "seeded base revision must be listed with preview");
  const stale = await api(["deck", "history", "restore"], "deck/history/restore", "POST", { path: deck, index: 0, id: baseEntry.id, baseHash: raw0.hash });
  assert.equal(stale.status, 409);
  const restRes = await api(["deck", "history", "restore"], "deck/history/restore", "POST", { path: deck, index: 0, id: baseEntry.id, baseHash: save2.hash });
  const rest = await restRes.json();
  assert.equal(restRes.status, 200);
  assert.equal(rest.ok, true);
  assert.equal(rest.restoredFrom, baseEntry.id);
  const rawAfter = await (await api(["deck", "slide-raw"], "deck/slide-raw", "POST", { path: deck, index: 0 })).json();
  assert.match(rawAfter.html, /版本一/);
  assert.equal(rawAfter.hash, rest.hash);
  const list2 = await (await api(["deck", "history"], "deck/history", "POST", { path: deck, index: 0 })).json();
  assert.ok(list2.entries.some((e) => e.kind === "restore" && e.hash === rest.hash));
});

test("publish skips hidden slides and keeps narration aligned", async () => {
  const deck = path.join(WORK, "publish-hidden.ppt.html");
  const out = path.join(WORK, "pub-out");
  writeFileSync(deck, `<!DOCTYPE html><html><head><style>.slide{width:1920px;height:1080px}</style></head><body>\n<section class="slide"><h1>第一页</h1></section>\n<section class="slide" data-pptx-hidden="1"><h1>隐藏页</h1></section>\n<section class="slide"><h1>第三页</h1></section>\n<script type="application/json" id="aiti-ppt-narration">{"version":1,"voice":"","rate":1,"slides":[{"text":"一","durationMs":1000},{"text":"二","durationMs":2000},{"text":"三","durationMs":3000}]}</script>\n</body></html>`, "utf8");
  const pub = path.resolve(HERE, "../../skills/ppt-deck/scripts/publish.mjs");
  const stdout = execFileSync(process.execPath, [pub, deck, "--out", out], { encoding: "utf8" });
  assert.match(stdout, /2 slide\(s\) \(1 hidden skipped\)/);
  const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.equal(manifest.slides, 2);
  assert.equal(manifest.hiddenSkipped, 1);
  assert.equal(manifest.narrationSlides, 2);
  assert.equal(manifest.totalDurationMs, 4000);
  const html = readFileSync(path.join(out, "index.html"), "utf8");
  assert.equal(html.includes("隐藏页"), false);
  assert.match(html, /第一页/);
  assert.match(html, /第三页/);
});

test("page insert/delete shift stored history folders to stay aligned with slide indices", async () => {
  const deck = path.join(WORK, "shift.ppt.html");
  const mk = (t) => `<section class="slide"><h2>${t}</h2></section>`;
  writeFileSync(deck, `<!DOCTYPE html><html><head><style>.slide{width:1920px;height:1080px}</style></head><body>\n${mk("版本A")}\n${mk("版本B")}\n${mk("版本C")}\n</body></html>`, "utf8");
  for (const i of [0, 1, 2]) await api(["deck", "visual"], "deck/visual", "POST", { path: deck, index: i });
  const rawB = await (await api(["deck", "slide-raw"], "deck/slide-raw", "POST", { path: deck, index: 1 })).json();
  const b2 = rawB.html.replace("版本B", "版本B2");
  const saved = await (await api(["deck", "slide"], "deck/slide", "POST", { path: deck, index: 1, html: b2, baseHash: rawB.hash })).json();
  assert.equal(saved.ok, true);
  const histOf = async (index) => (await (await api(["deck", "history"], "deck/history", "POST", { path: deck, index })).json()).entries;

  // duplicate slide 0 -> new slide inserted at index 1; old index 1 (B) and 2 (C) shift to 2 and 3
  const dup = await (await api(["deck", "page", "duplicate"], "deck/page/duplicate", "POST", { path: deck, index: 0 })).json();
  assert.equal(dup.ok, true);
  assert.equal(dup.index, 1);
  assert.equal((await histOf(1)).length, 0);
  const shiftedB = await histOf(2);
  assert.ok(shiftedB.some((e) => e.kind === "save" && /版本B2/.test(String(e.preview || ""))));
  assert.ok((await histOf(3)).some((e) => /版本C/.test(String(e.preview || ""))));
  // restore B's older base revision at the shifted index works (meta.index was rewritten)
  const baseB = shiftedB.find((e) => e.kind === "base" && /版本B/.test(String(e.preview || "")) && !/版本B2/.test(String(e.preview || "")));
  assert.ok(baseB, "base revision of B should exist at shifted index 2");
  const rest = await api(["deck", "history", "restore"], "deck/history/restore", "POST", { path: deck, index: 2, id: baseB.id, baseHash: saved.hash });
  const restBody = await rest.json();
  assert.equal(rest.status, 200);
  assert.equal(restBody.ok, true);
  const rawAfterRestore = await (await api(["deck", "slide-raw"], "deck/slide-raw", "POST", { path: deck, index: 2 })).json();
  assert.match(rawAfterRestore.html, /版本B/);

  // delete slide 0 -> A history dropped, B/C histories shift down again
  const del = await (await api(["deck", "page", "delete"], "deck/page/delete", "POST", { path: deck, index: 0 })).json();
  assert.equal(del.ok, true);
  assert.equal((await histOf(0)).length, 0);
  const histB1 = await histOf(1);
  assert.ok(histB1.some((e) => e.kind === "restore" && /版本B/.test(String(e.preview || ""))));
  assert.ok((await histOf(2)).some((e) => /版本C/.test(String(e.preview || ""))));
});

test.after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
