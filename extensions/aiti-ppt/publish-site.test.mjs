/**
 * aiti-ppt publish API + generated site player: voice synthesis on/off, asset reuse,
 * TTS fallback, speed selector and voice toggle markup.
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
const TMP = mkdtempSync(path.join(tmpdir(), "aiti-ppt-publish-test-"));
const WORK = path.join(TMP, "workspace");
mkdirSync(WORK, { recursive: true });

const deckHtml = (title, body) => `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>.slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #fff; }</style>
</head>
<body>
<section class="slide"><h1>${title}</h1><p>${body}</p></section>
<section class="slide"><h2>Second slide</h2><p>Closing remarks for the audience.</p></section>
</body>
</html>
`;

function apiCtx(tts, pathParts = ["publish"]) {
  return {
    path: pathParts,
    searchParams: new URLSearchParams(),
    cacheDir: WORK,
    stateDir: WORK,
    configDir: WORK,
    services: { get: (id) => (id === "aiti-ai-speek.tts" ? tts : undefined) },
  };
}

function fakeTts() {
  const calls = [];
  return {
    calls,
    service: {
      async synthesizeEdge({ text, voice, rate }) {
        calls.push({ text, voice, rate });
        return { ok: true, key: `k${calls.length}` };
      },
      async readCached(key) {
        return { buffer: Buffer.from(`FAKE-MP3-${key}`), ext: ".mp3", contentType: "audio/mpeg" };
      },
    },
  };
}

const post = (body) => new Request("http://127.0.0.1/api/extensions/aiti-ppt/publish", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const readSiteNarrations = (html) => {
  const out = [];
  for (const m of html.matchAll(/<ppt-narration\b([^>]*)>([\s\S]*?)<\/ppt-narration>/gi)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    out.push({ attrs, text: m[2] });
  }
  return out;
};

test("POST /publish (voice on): synthesizes narration audio, reuses it, and keeps the deck untouched", async () => {
  const deckPath = path.join(WORK, "voice-deck.ppt.html");
  writeFileSync(deckPath, deckHtml("Voice Deck", "This slide text becomes narration."));
  const deckBefore = readFileSync(deckPath, "utf8");
  const { calls, service } = fakeTts();

  const r = await ext.server.api(post({
    deckPath, target: "local", voice: true,
    tts: { engine: "edge", voice: "zh-CN-XiaoxiaoNeural", rate: "+10%" },
  }), apiCtx(service));
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.ok, true);
  assert.equal(d.voice.generated, 2);
  assert.equal(d.voice.reused, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].voice, "zh-CN-XiaoxiaoNeural");
  assert.equal(calls[0].rate, "+10%");

  const outDir = path.join(WORK, "publish-voice-deck");
  const html = readFileSync(path.join(outDir, "index.html"), "utf8");
  const narr = readSiteNarrations(html);
  assert.equal(narr.length, 2);
  for (const n of narr) {
    assert.equal(n.attrs.source, "tts");
    assert.match(n.attrs.src, /^voice-deck-[0-9a-f]{8}\.ppt\.assets\/tts-[0-9a-f]{16}\.mp3$/);
    assert.ok(existsSync(path.join(outDir, n.attrs.src)), "TTS audio asset must be copied into the site");
    assert.ok(n.text.length > 0, "materialized TTS slide keeps its narration text");
  }
  assert.equal(html.includes("aiti-ppt-narration"), false, "no embedded narration JSON block");
  assert.match(html, /querySelector\('ppt-narration'\)/, "player reads per-slide <ppt-narration> elements");
  assert.match(html, /id="ppt-speed"/);
  assert.match(html, /<option value="0\.5">0\.5×<\/option>/);
  assert.match(html, /<option value="1" selected>1×<\/option>/);
  assert.match(html, /<option value="2">2×<\/option>/);
  assert.match(html, /id="ppt-voice"/);
  const manifest = JSON.parse(readFileSync(path.join(outDir, "manifest.json"), "utf8"));
  assert.equal(manifest.source, deckPath);
  assert.equal(manifest.voiceIncluded, true);
  // The response registers a site token so the UI can open the published site in a browser tab.
  assert.match(String(d.siteToken || ""), /^[0-9a-f]{20}$/);
  const siteReq = (parts) => ext.server.api(new Request(`http://127.0.0.1/api/extensions/aiti-ppt/site/${parts.join("/")}`), apiCtx(undefined, ["site", ...parts]));
  const pageRes = await siteReq([d.siteToken, "index.html"]);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get("content-type") || "", /text\/html/);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /id="ppt-speed"/);
  const audioRes = await siteReq([d.siteToken, ...narr[0].attrs.src.split("/")]);
  assert.equal(audioRes.status, 200);
  assert.equal(audioRes.headers.get("content-type"), "audio/mpeg");
  assert.equal(Buffer.from(await audioRes.arrayBuffer()).toString("utf8"), "FAKE-MP3-k1");
  const rangeRes = await ext.server.api(new Request(`http://127.0.0.1/api/extensions/aiti-ppt/site/${d.siteToken}/index.html`, { headers: { range: "bytes=0-9" } }), apiCtx(undefined, ["site", d.siteToken, "index.html"]));
  assert.equal(rangeRes.status, 206);
  assert.match(rangeRes.headers.get("content-range") || "", /^bytes 0-9\/\d+$/);
  const travRes = await siteReq([d.siteToken, "..", "..", "etc", "passwd"]);
  assert.equal(travRes.status, 403);
  const unknownRes = await siteReq(["ffffffffffffffffffff", "index.html"]);
  assert.equal(unknownRes.status, 404);
  // The source deck is never rewritten with generated audio or materialized TTS elements.
  assert.equal(readFileSync(deckPath, "utf8"), deckBefore);
  // Temporary deck copies are cleaned up.
  assert.deepEqual(readdirSync(WORK).filter((n) => n.endsWith(".site.ppt.html")), []);

  const r2 = await ext.server.api(post({
    deckPath, target: "local", voice: true,
    tts: { engine: "edge", voice: "zh-CN-XiaoxiaoNeural", rate: "+10%" },
  }), apiCtx(service));
  const d2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(d2.ok, true);
  assert.equal(d2.voice.generated, 0);
  assert.equal(d2.voice.reused, 2);
  assert.equal(calls.length, 2, "second publish reuses cached audio without calling TTS again");
});

test("POST /publish (voice off): builds a silent site without audio assets", async () => {
  const deckPath = path.join(WORK, "silent-deck.ppt.html");
  writeFileSync(deckPath, deckHtml("Silent Deck", "No voice should be embedded here."));
  const { calls, service } = fakeTts();

  const r = await ext.server.api(post({ deckPath, target: "local", voice: false }), apiCtx(service));
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.ok, true);
  assert.equal(d.voice, undefined);
  assert.equal(calls.length, 0);

  const outDir = path.join(WORK, "publish-silent-deck");
  const html = readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.equal(readSiteNarrations(html).length, 0, "silent site strips narration elements");
  assert.equal(html.includes("aiti-ppt-narration"), false);
  assert.deepEqual(readdirSync(outDir).sort(), ["index.html", "manifest.json"]);
  const manifest = JSON.parse(readFileSync(path.join(outDir, "manifest.json"), "utf8"));
  assert.equal(manifest.voiceIncluded, false);
  assert.match(html, /id="ppt-speed"/);
});

test("POST /publish (voice on, TTS unavailable): still publishes and reports a warning", async () => {
  const deckPath = path.join(WORK, "fallback-deck.ppt.html");
  writeFileSync(deckPath, deckHtml("Fallback Deck", "Browser speech should remain the fallback."));

  const r = await ext.server.api(post({ deckPath, target: "local", voice: true }), apiCtx(undefined));
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.ok, true);
  assert.ok(Array.isArray(d.warnings) && d.warnings.some((w) => /TTS/.test(w)));
  const outDir = path.join(WORK, "publish-fallback-deck");
  const html = readFileSync(path.join(outDir, "index.html"), "utf8");
  const narr = readSiteNarrations(html);
  assert.equal(narr.length, 2);
  for (const n of narr) {
    assert.equal(n.attrs.source, "tts");
    assert.equal(n.attrs.src, undefined, "no TTS file when TTS service is unavailable");
    assert.ok(n.text.length > 0, "text remains so the player falls back to browser speech");
  }
  assert.equal(html.includes("aiti-ppt-narration"), false);
  assert.match(html, /id="ppt-voice"/);
});

test("POST /publish prefers user recordings over TTS and copies the recorded asset", async () => {
  const deckPath = path.join(WORK, "recorded-deck.ppt.html");
  const assetsName = (await import("../../skills/ppt-deck/scripts/ppt-elements.mjs")).deckAssetsDirname(deckPath);
  const assetsDir = path.join(WORK, assetsName);
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(path.join(assetsDir, "meta.json"), JSON.stringify({ version: 1, source: path.basename(deckPath) }));
  const clip = Buffer.from("RECORDED-CLIP");
  writeFileSync(path.join(assetsDir, "narration-0123456789abcdef.webm"), clip);
  writeFileSync(deckPath, `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8" /><title>Recorded</title><style>.slide{width:1920px;height:1080px}</style></head><body>
<section class="slide"><h1>Recorded slide</h1><ppt-narration source="record" src="${assetsName}/narration-0123456789abcdef.webm" audio-duration="1500" mime="audio/webm">my own voice</ppt-narration></section>
<section class="slide"><h1>Second slide</h1><ppt-narration source="tts">tts script</ppt-narration></section>
</body></html>`);
  const { calls, service } = fakeTts();
  const r = await ext.server.api(post({ deckPath, target: "local", voice: true, tts: { engine: "edge", voice: "zh-CN-XiaoxiaoNeural" } }), apiCtx(service));
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.voice.reused, 1, "recorded slide reuses the user clip");
  assert.equal(d.voice.generated, 1, "only the TTS slide is synthesized");
  assert.equal(calls.length, 1);
  const outDir = path.join(WORK, "publish-recorded-deck");
  const html = readFileSync(path.join(outDir, "index.html"), "utf8");
  const narr = readSiteNarrations(html);
  assert.equal(narr.length, 2);
  assert.equal(narr[0].attrs.source, "record");
  assert.equal(narr[0].attrs.src, `${assetsName}/narration-0123456789abcdef.webm`);
  assert.equal(narr[0].text, "my own voice");
  assert.deepEqual(readFileSync(path.join(outDir, narr[0].attrs.src)), clip);
  assert.equal(narr[1].attrs.source, "tts");
  assert.match(narr[1].attrs.src, new RegExp(`^${assetsName.replace(/[.]/g, "\\.")}/tts-[0-9a-f]{16}\\.mp3$`));
});

test("POST /publish honors a custom outDir and rejects invalid outDirs across export APIs", async () => {
  const deckPath = path.join(WORK, "outdir-deck.ppt.html");
  writeFileSync(deckPath, deckHtml("OutDir Deck", "Custom output folder."));
  const customRoot = path.join(WORK, "chosen-out");
  mkdirSync(customRoot, { recursive: true });

  const r = await ext.server.api(post({ deckPath, target: "local", voice: false, outDir: customRoot }), apiCtx(undefined));
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.ok, true);
  assert.equal(d.dir, path.join(customRoot, "publish-outdir-deck"));
  assert.ok(existsSync(path.join(d.dir, "index.html")));
  const manifest = JSON.parse(readFileSync(path.join(d.dir, "manifest.json"), "utf8"));
  assert.equal(manifest.source, deckPath);
  assert.equal(manifest.voiceIncluded, false);

  const missing = path.join(WORK, "missing-dir");
  const rel = "relative/path";
  for (const [parts, url, payload] of [
    [["publish"], "/publish", { deckPath, target: "local", voice: false }],
    [["export"], "/export", { deckPath }],
    [["video"], "/video", { deckPath }],
    [["export-batch"], "/export-batch", { deckPaths: [deckPath] }],
  ]) {
    for (const outDir of [missing, rel]) {
      const req = new Request(`http://127.0.0.1/api/extensions/aiti-ppt${url}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...payload, outDir }),
      });
      const res = await ext.server.api(req, apiCtx(undefined, parts));
      assert.equal(res.status, 400, `${url} rejects ${outDir}`);
      const body = await res.json();
      assert.equal(body.ok, false);
    }
  }
});

test("POST /publish selects a player library entry and accent color", async () => {
  const deckPath = path.join(WORK, "player-deck.ppt.html");
  writeFileSync(deckPath, deckHtml("Player Deck", "Choose the Bespoke player."));

  const r = await ext.server.api(post({
    deckPath, target: "local", voice: false,
    player: "bespoke-paper", playerAccent: "#b23a2e",
    playerConfig: { autoplayMs: 4200, showTimer: true },
  }), apiCtx(undefined));
  const d = await r.json();
  assert.equal(r.status, 200);
  assert.equal(d.ok, true);

  const outDir = path.join(WORK, "publish-player-deck");
  const html = readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.match(html, /data-player="bespoke-paper"/);
  assert.match(html, /data-player-engine="bespoke"/);
  assert.match(html, /data-player-theme="paper"/);
  assert.match(html, /--ppt-accent: #b23a2e/);
  assert.match(html, /Bespoke\.js v1\.0\.0/);
  assert.match(html, /id="ppt-overview"/);
  assert.match(html, /id="ppt-help"/);
  assert.match(html, /"autoplayMs":4200/);
  const manifest = JSON.parse(readFileSync(path.join(outDir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.player, { id: "bespoke-paper", engine: "bespoke", theme: "paper", accent: "#b23a2e" });

  const classic = await ext.server.api(post({ deckPath, target: "local", voice: false }), apiCtx(undefined));
  assert.equal(classic.status, 200);
  const classicHtml = readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.match(classicHtml, /data-player="classic"/);
  assert.match(classicHtml, /id="ppt-speed"/);
  assert.match(classicHtml, /id="ppt-voice"/);
});

test("POST /tts with deckPath caches a content-addressed clip in the deck asset dir", async () => {
  const deckPath = path.join(WORK, "tts-cache.ppt.html");
  writeFileSync(deckPath, deckHtml("TTS Cache", "Cache me."));
  const { calls, service } = fakeTts();
  const makeReq = () => new Request("http://127.0.0.1/api/extensions/aiti-ppt/tts", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "缓存测试", engine: "edge", voice: "zh-CN-XiaoxiaoNeural", deckPath }),
  });
  const ctx = { ...apiCtx(service), path: ["tts"] };
  const r1 = await ext.server.api(makeReq(), ctx);
  assert.equal(r1.status, 200);
  const rel = r1.headers.get("x-tts-rel") || "";
  assert.match(rel, /^tts-cache-[0-9a-f]{8}\.ppt\.assets\/tts-[0-9a-f]{16}\.mp3$/);
  assert.ok(existsSync(path.join(WORK, rel)), "cached TTS clip written into the deck asset dir");
  assert.equal(Buffer.from(await r1.arrayBuffer()).toString("utf8"), "FAKE-MP3-k1");
  const r2 = await ext.server.api(makeReq(), ctx);
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-tts-rel"), rel);
  assert.equal(r2.headers.get("x-tts-reused"), "1");
  assert.equal(calls.length, 1, "second call reuses the cached clip");
});

test("POST /tts still serves synthesized audio (shared helper)", async () => {
  const { service } = fakeTts();
  const req = new Request("http://127.0.0.1/api/extensions/aiti-ppt/tts", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello", engine: "edge" }),
  });
  const ctx = { ...apiCtx(service), path: ["tts"] };
  const r = await ext.server.api(req, ctx);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-tts-engine"), "edge");
  assert.equal(Buffer.from(await r.arrayBuffer()).toString("utf8"), "FAKE-MP3-k1");

  const bad = await ext.server.api(new Request("http://127.0.0.1/api/extensions/aiti-ppt/tts", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "" }),
  }), ctx);
  assert.equal(bad.status, 400);
});

test.after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
