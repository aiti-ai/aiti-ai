#!/usr/bin/env node
/**
 * publish.mjs - turn a *.ppt.html deck into a standalone interactive presentation site.
 *
 * Output (default <deck-dir>/publish-<stem>):
 *   index.html      slides + styles inlined, narration embedded, small player (no server)
 *   assets/...      local images/audio referenced by the deck (same relative paths)
 *   manifest.json   title / slide count / duration / source
 *
 * The player shows one slide at a time, never renders the narration text, and supports
 * keyboard / wheel / touch navigation plus autoplay (narration audio > browser TTS),
 * a voice on/off toggle, 0.5x-2x playback speed, break-point pauses and per-slide
 * durations. Slides without narration get a readable, content-based default dwell.
 *
 * Publishing targets:
 *   --target local             build only (default)
 *   --target github-pages      build + print the exact git commands
 *       --push --repo <url>    actually create the branch and push (explicit consent)
 *   --target edgeone           build + print the deploy command
 *       --deploy               actually run `edgeone makers deploy <dir>`
 *
 * Usage:
 *   node scripts/publish.mjs deck.html [--out DIR] [--title T] [--keep-scripts] [--no-voice]
 *        [--target local|github-pages|edgeone] [--push --repo URL] [--branch gh-pages] [--deploy]
 *   --no-voice builds a silent site (no narration audio copied, player speech disabled)
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { readNarration } from "./narration.mjs";
import { parseArgs } from "./lib.mjs";

const PLAYER_CSS = `
  html, body { margin: 0; padding: 0; height: 100%; background: #0b0d12; color: #e5e7eb;
    font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; overflow: hidden; }
  #ppt-stage { position: fixed; inset: 0; overflow: hidden; }
  #ppt-stage .slide { visibility: hidden; position: absolute !important; left: 0; top: 0; transform-origin: top left; }
  #ppt-stage .slide.on { visibility: visible; }
  #ppt-bar { position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%); display: flex; align-items: center; gap: 8px;
    padding: 6px 10px; border-radius: 999px; background: rgba(17,20,27,.86); border: 1px solid #2c3543;
    box-shadow: 0 8px 30px rgba(0,0,0,.4); z-index: 10; backdrop-filter: blur(6px); }
  #ppt-bar button { border: none; background: transparent; color: #cbd5e1; cursor: pointer; font-size: 14px;
    line-height: 1; padding: 5px 7px; border-radius: 6px; }
  #ppt-bar button:hover { background: #232c3a; color: #fff; }
  #ppt-bar button.on { color: #60a5fa; }
  #ppt-bar select { border: 1px solid #2c3543; border-radius: 6px; background: transparent; color: #cbd5e1;
    font-size: 12px; line-height: 1; padding: 4px 5px; cursor: pointer; outline: none; }
  #ppt-bar select:hover { background: #232c3a; color: #fff; }
  #ppt-bar select option { background: #11141b; color: #e5e7eb; }
  #ppt-count { font-size: 11.5px; color: #94a3b8; min-width: 46px; text-align: center; font-variant-numeric: tabular-nums; }
  #ppt-progress { width: 140px; height: 4px; border-radius: 2px; background: #2c3543; overflow: hidden; }
  #ppt-progress > div { height: 100%; width: 0; background: #4f8cff; transition: width .2s ease; }
  @media (max-width: 640px) { #ppt-bar { gap: 4px; padding: 5px 7px; } #ppt-progress { width: 54px; } #ppt-bar select { padding: 3px 2px; } }
`;

const PLAYER_JS = `
(function () {
  var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
  var narration = {};
  try { narration = JSON.parse(document.getElementById('aiti-ppt-narration').textContent || '{}'); } catch (e) {}
  var notes = narration.slides || [];
  var idx = 0, auto = false, token = 0, audio = null, audioResolve = null;
  var stage = document.getElementById('ppt-stage');
  var counter = document.getElementById('ppt-count');
  var progress = document.querySelector('#ppt-progress > div');
  var btnAuto = document.getElementById('ppt-auto');
  var btnVoice = document.getElementById('ppt-voice');
  var selSpeed = document.getElementById('ppt-speed');
  var SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
  var SPEED_KEY = 'aiti-ppt-player-speed';
  var TAIL_MS = 900;
  var EMPTY_SLIDE_MS = 6000;
  var baseRate = Number(narration.rate) > 0 ? Number(narration.rate) : 1;
  var siteHasVoice = narration.siteVoice !== false && notes.some(function (n) { return n && (n.audio || String(n.text || '').trim()); });
  var voiceOn = siteHasVoice;
  var speed = 1;
  try { var savedSpeed = Number(localStorage.getItem(SPEED_KEY)); if (SPEEDS.indexOf(savedSpeed) >= 0) speed = savedSpeed; } catch (e) {}
  function syncVoiceBtn() {
    if (!btnVoice) return;
    btnVoice.style.display = siteHasVoice ? '' : 'none';
    btnVoice.classList.toggle('on', voiceOn);
    btnVoice.textContent = voiceOn ? '🔊' : '🔇';
    btnVoice.title = voiceOn ? '语音：开（点击静音）' : '语音：关（点击开启）';
  }
  if (selSpeed) selSpeed.value = String(speed);
  syncVoiceBtn();

  function baseSize(el) {
    var prev = el.style.transform; el.style.transform = 'none';
    var r = el.getBoundingClientRect(); el.style.transform = prev;
    return { w: r.width || 1920, h: r.height || 1080 };
  }
  function layout() {
    var el = slides[idx]; if (!el) return;
    var b = baseSize(el);
    var W = stage.clientWidth, H = stage.clientHeight;
    var s = Math.min(W / b.w, H / b.h);
    var left = Math.max(0, Math.round((W - b.w * s) / 2));
    var top = Math.max(0, Math.round((H - b.h * s) / 2));
    slides.forEach(function (n, i) {
      n.classList.toggle('on', i === idx);
      if (i === idx) { n.style.transform = 'scale(' + s + ')'; n.style.left = left + 'px'; n.style.top = top + 'px'; }
      else { n.style.transform = ''; n.style.left = ''; n.style.top = ''; }
    });
    counter.textContent = (idx + 1) + ' / ' + slides.length;
    progress.style.width = slides.length ? ((idx + 1) / slides.length * 100) + '%' : '0%';
  }
  function show(i) { idx = Math.max(0, Math.min(slides.length - 1, i)); layout(); }
  function stopAudio() {
    if (audio) { try { audio.pause(); } catch (e) {} audio = null; }
    if (audioResolve) { var r = audioResolve; audioResolve = null; r({ ok: false, blocked: false }); }
    try { speechSynthesis.cancel(); } catch (e) {}
  }
  function sleep(ms, tk) { return new Promise(function (res) { setTimeout(res, Math.max(0, ms)); }).then(function () { return tk === token; }); }
  function segment(text) {
    var re = /\\[\\[\\s*pause(?:\\s*[:=]?\\s*(\\d+(?:\\.\\d+)?)\\s*(ms|s)?)?\\s*\\]\\]/gi, out = [], last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push({ text: text.slice(last, m.index) });
      var ms = 1000;
      if (m[1] != null) { var v = Number(m[1]), u = (m[2] || (v < 100 ? 's' : 'ms')).toLowerCase(); ms = u === 's' ? v * 1000 : v; }
      out.push({ pause: ms }); last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ text: text.slice(last) });
    return out;
  }
  function pauseParse(text) {
    var total = 0;
    var clean = String(text || '').replace(/\\[\\[\\s*pause(?:\\s*[:=]?\\s*(\\d+(?:\\.\\d+)?)\\s*(ms|s)?)?\\s*\\]\\]/gi, function (_m, v, u) {
      var ms = 1000;
      if (v != null) { var n = Number(v), unit = (u || (n < 100 ? 's' : 'ms')).toLowerCase(); ms = unit === 's' ? n * 1000 : n; }
      total += ms;
      return '';
    });
    return { clean: clean, pause: total };
  }
  function estimateMs(n, i) {
    var explicit = Number(n && n.durationMs) || 0;
    if (explicit > 0) return explicit;
    var parsed = pauseParse(n && n.text ? n.text : '');
    if (!parsed.clean.trim() && !parsed.pause && slides[i]) parsed = pauseParse(String(slides[i].textContent || '').replace(/\\s+/g, ' ').trim());
    var chars = String(parsed.clean || '').replace(/\\s+/g, '').length;
    if (!chars && !parsed.pause) return EMPTY_SLIDE_MS;
    return Math.max(4500, Math.min(18000, Math.round(chars * 190 + parsed.pause + 2200)));
  }
  async function speak(text, tk) {
    var segs = segment(text);
    for (var i = 0; i < segs.length; i++) {
      if (tk !== token) return { ok: false, blocked: false };
      var seg = segs[i];
      if (seg.pause) { if (!(await sleep(seg.pause / speed, tk))) return { ok: false, blocked: false }; continue; }
      var t = (seg.text || '').trim(); if (!t) continue;
      if ('speechSynthesis' in window) {
        var r = await new Promise(function (res) {
          var u = new SpeechSynthesisUtterance(t);
          u.rate = Math.max(0.1, Math.min(10, baseRate * speed));
          u.onend = function () { res({ ok: true, blocked: false }); };
          u.onerror = function (ev) { res({ ok: false, blocked: !!ev && ev.error === 'not-allowed' }); };
          try { speechSynthesis.speak(u); } catch (e) { res({ ok: false, blocked: false }); }
        });
        if (tk !== token) return { ok: false, blocked: false };
        if (!r.ok) return r;
      } else if (!(await sleep(Math.max(800, t.length * 220) / speed, tk))) {
        return { ok: false, blocked: false };
      }
    }
    return { ok: true, blocked: false };
  }
  function playAudio(src, tk) {
    return new Promise(function (res) {
      var a = new Audio(src);
      audio = a;
      function done(v) { if (audioResolve === res) audioResolve = null; if (audio === a) audio = null; res(v); }
      audioResolve = res;
      try { a.playbackRate = speed; a.preservesPitch = true; } catch (e) {}
      a.onended = function () { done({ ok: true, blocked: false }); };
      a.onerror = function () { done({ ok: false, blocked: false }); };
      try {
        var p = a.play();
        if (p && p.catch) p.catch(function (err) { done({ ok: false, blocked: !!(err && err.name === 'NotAllowedError') }); });
      } catch (e) { done({ ok: false, blocked: false }); }
    });
  }
  async function run(i, tk) {
    if (tk !== token) return;
    if (i >= slides.length) { if (auto) setAuto(false); return; }
    show(i);
    var n = notes[i] || {};
    var t0 = performance.now();
    var hasText = String(n.text || '').trim();
    var wantVoice = voiceOn && siteHasVoice && !!(n.audio || hasText);
    var spoke = false, blocked = false;
    if (wantVoice) {
      if (n.audio) {
        var ar = await playAudio(n.audio, tk);
        if (tk !== token) return;
        if (ar.ok) spoke = true;
        else if (hasText) {
          var sr = await speak(n.text, tk);
          if (tk !== token) return;
          spoke = sr.ok; blocked = sr.blocked;
        } else if (ar.blocked) blocked = true;
      } else if (hasText) {
        var sr2 = await speak(n.text, tk);
        if (tk !== token) return;
        spoke = sr2.ok; blocked = sr2.blocked;
      }
    }
    if (blocked) { setAuto(false); return; }
    var explicit = Number(n.durationMs) || 0;
    var wait;
    if (explicit > 0) wait = explicit / speed - (performance.now() - t0);
    else if (wantVoice && spoke) wait = TAIL_MS / speed;
    else wait = estimateMs(n, i) / speed - (performance.now() - t0);
    if (wait > 0 && !(await sleep(wait, tk))) return;
    if (tk !== token) return;
    if (i + 1 < slides.length) run(i + 1, tk); else setAuto(false);
  }
  function setAuto(v) {
    auto = !!v;
    btnAuto.classList.toggle('on', auto);
    btnAuto.textContent = auto ? '⏸' : '▶';
    token++;
    stopAudio();
    if (auto) run(idx, token);
  }
  function restartPage() {
    if (!auto) return;
    token++;
    stopAudio();
    run(idx, token);
  }
  if (btnVoice) btnVoice.addEventListener('click', function () {
    if (!siteHasVoice) return;
    voiceOn = !voiceOn;
    syncVoiceBtn();
    restartPage();
  });
  if (selSpeed) selSpeed.addEventListener('change', function () {
    var v = Number(selSpeed.value);
    if (!(v > 0)) return;
    speed = Math.max(0.25, Math.min(4, v));
    try { localStorage.setItem(SPEED_KEY, String(speed)); } catch (e) {}
    if (audio) { try { audio.playbackRate = speed; audio.preservesPitch = true; } catch (e) {} }
  });
  btnAuto.addEventListener('click', function () { setAuto(!auto); });
  document.getElementById('ppt-prev').addEventListener('click', function () { setAuto(false); show(idx - 1); });
  document.getElementById('ppt-next').addEventListener('click', function () { setAuto(false); show(idx + 1); });
  document.getElementById('ppt-full').addEventListener('click', function () {
    if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(function () {});
  });
  window.addEventListener('resize', layout);
  var lastWheel = 0;
  window.addEventListener('wheel', function (e) {
    var dy = e.deltaY || e.deltaX; if (!dy || Math.abs(dy) < 6) return;
    e.preventDefault();
    var now = Date.now(); if (now - lastWheel < 420) return; lastWheel = now;
    setAuto(false); show(idx + (dy > 0 ? 1 : -1));
  }, { passive: false });
  window.addEventListener('keydown', function (e) {
    var k = e.key;
    if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' || k === ' ') { e.preventDefault(); setAuto(false); show(idx + 1); }
    else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') { e.preventDefault(); setAuto(false); show(idx - 1); }
    else if (k === 'Home') { setAuto(false); show(0); }
    else if (k === 'End') { setAuto(false); show(slides.length - 1); }
    else if (k === 'a' || k === 'A') setAuto(!auto);
    else if (k === 'f' || k === 'F') { if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(function () {}); }
    else if (k === 'Escape') setAuto(false);
  });
  var tx = 0, ty = 0;
  window.addEventListener('touchstart', function (e) { var t = e.touches[0]; tx = t.clientX; ty = t.clientY; }, { passive: true });
  window.addEventListener('touchend', function (e) {
    var t = e.changedTouches[0], dx = t.clientX - tx, dy = t.clientY - ty;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) { setAuto(false); show(idx + (dx < 0 ? 1 : -1)); }
  }, { passive: true });
  layout();
  if (narration.autoplay) setAuto(true);
})();
`;

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function fill(template, values) {
  let out = template;
  for (const [k, v] of Object.entries(values)) out = out.split(k).join(v);
  return out;
}

/** Local files referenced by the deck (img src, css url(), narration audio), relative to its dir. */
function collectRefs(html, narration, deckDir) {
  const refs = new Set();
  const add = (u) => {
    const s = String(u || "").trim().replace(/^['"]|['"]$/g, "");
    if (!s || /^(https?:|data:|blob:|#|\/\/)/i.test(s)) return;
    if (s.startsWith("/")) return; // absolute: leave untouched
    refs.add(s.split(/[?#]/)[0]);
  };
  for (const m of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/url\(([^)]+)\)/gi)) add(m[1]);
  for (const s of narration?.slides || []) if (s.audio) add(s.audio);
  return [...refs].filter((r) => existsSync(path.resolve(deckDir, r)));
}

const args = parseArgs(process.argv.slice(2), { booleans: ["keep-scripts", "push", "deploy", "no-voice"], aliases: { o: "out" } });
const deck = args._[0];
if (!deck || !existsSync(deck)) {
  console.error("usage: node scripts/publish.mjs <deck.ppt.html> [--out DIR] [--target local|github-pages|edgeone]");
  process.exit(2);
}
const deckAbs = path.resolve(deck);
const deckDir = path.dirname(deckAbs);
const stem = path.basename(deck).replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "");
const outDir = path.resolve(args.out || path.join(deckDir, `publish-${stem}`));
const target = ["local", "github-pages", "edgeone"].includes(args.target) ? args.target : "local";
const branch = String(args.branch || "gh-pages");

const raw = readFileSync(deckAbs, "utf8");
const narration = readNarration(raw) || { version: 1, slides: [] };
const includeVoice = !args["no-voice"];
const siteNarration = {
  ...narration,
  ...(includeVoice ? {} : { siteVoice: false }),
  slides: (narration.slides || []).map((s) => {
    const out = { ...s };
    if (!includeVoice) delete out.audio;
    return out;
  }),
};
const dom = new JSDOM(raw);
const doc = dom.window.document;
const title = String(args.title || doc.title || doc.querySelector("h1")?.textContent || stem).trim();
const styles = [...doc.querySelectorAll("style:not([data-aiti-player-style])")].map((s) => s.textContent || "").join("\n");
const slides = [...doc.querySelectorAll(".slide")];
if (!slides.length) {
  console.error("no .slide elements found in " + deck);
  process.exit(1);
}
for (const s of slides) if (!args["keep-scripts"]) for (const sc of s.querySelectorAll("script")) sc.remove();
const slidesHtml = slides.map((s) => s.outerHTML).join("\n");

mkdirSync(outDir, { recursive: true });
for (const ref of collectRefs(slidesHtml + styles, siteNarration, deckDir)) {
  const src = path.resolve(deckDir, ref);
  const dst = path.resolve(outDir, ref);
  if (!dst.startsWith(outDir + path.sep) || !statSync(src).isFile()) continue;
  mkdirSync(path.dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}

const totalMs = (narration.slides || []).reduce((n, s) => n + (Number(s.durationMs) || 0), 0);
const page = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
${styles}
${PLAYER_CSS}
</style>
</head>
<body>
<div id="ppt-stage">
${slidesHtml}
</div>
<div id="ppt-bar">
  <button id="ppt-prev" title="上一页 (←)">‹</button>
  <span id="ppt-count">1 / ${slides.length}</span>
  <button id="ppt-next" title="下一页 (→ / 空格)">›</button>
  <button id="ppt-auto" title="自动演示 (A)">▶</button>
  <button id="ppt-voice" class="on" title="语音：开（点击静音）">🔊</button>
  <select id="ppt-speed" title="播放速度">
    <option value="0.5">0.5×</option>
    <option value="0.75">0.75×</option>
    <option value="1" selected>1×</option>
    <option value="1.25">1.25×</option>
    <option value="1.5">1.5×</option>
    <option value="2">2×</option>
  </select>
  <div id="ppt-progress"><div></div></div>
  <button id="ppt-full" title="全屏 (F)">⛶</button>
</div>
<script type="application/json" id="aiti-ppt-narration">${JSON.stringify(siteNarration).replace(/<\/script/gi, "<\\/script")}</script>
<script>${PLAYER_JS}</script>
</body>
</html>
`;
writeFileSync(path.join(outDir, "index.html"), page);
writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify({
  title, source: deckAbs, slides: slides.length, narrationSlides: (narration.slides || []).length,
  voiceIncluded: includeVoice, totalDurationMs: totalMs, generatedAt: new Date().toISOString(),
}, null, 2));

console.log(`published bundle: ${outDir}`);
console.log(`  index.html + ${slides.length} slide(s) + narration ${(narration.slides || []).length} page(s)`);
if (totalMs) console.log(`  planned duration: ${(totalMs / 1000).toFixed(1)}s`);

if (target === "github-pages") {
  const repo = String(args.repo || "<git-remote-url>");
  const cmds = [
    `cd ${outDir}`,
    "git init -b " + branch,
    "git add -A && git commit -m 'publish: PPT deck'",
    `git remote add origin ${repo}`,
    `git push -f origin ${branch}`,
  ];
  if (args.push) {
    execFileSync("git", ["init", "-b", branch], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["add", "-A"], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["-c", "user.name=aiti-ppt", "-c", "user.email=aiti-ppt@localhost", "commit", "-m", "publish: PPT deck"], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["remote", "add", "origin", repo], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["push", "-f", "origin", branch], { cwd: outDir, stdio: "inherit" });
    console.log(`pushed to ${repo} (${branch})`);
  } else {
    console.log("GitHub Pages (nothing pushed). Run with --push --repo <url> or manually:");
    for (const c of cmds) console.log("  " + c);
  }
} else if (target === "edgeone") {
  if (args.deploy) execFileSync("edgeone", ["makers", "deploy", outDir], { stdio: "inherit" });
  else console.log(`EdgeOne (nothing deployed). Run: edgeone makers deploy ${outDir}`);
}
