/**
 * Bespoke player — powered by Bespoke.js (MIT, vendored in ./vendor/bespoke.min.js).
 *
 * Features: three selectable themes (midnight / paper / neon), auto-hiding HUD,
 * slide overview grid (O), shortcut help (?), blank screen (B), elapsed timer,
 * narration/voice autoplay, speed cycling and accent-color customization.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BESPOKE_LIB = readFileSync(path.join(HERE, "vendor", "bespoke.min.js"), "utf8").trim();

export const id = "bespoke";
export const engine = "bespoke";
export const name = "Bespoke";
export const nameZh = "Bespoke";

export const THEMES = {
  midnight: {
    label: "Midnight",
    labelZh: "午夜影院",
    bg: "#070b14",
    fg: "#e8eef8",
    muted: "#94a3b8",
    panel: "rgba(10, 15, 26, 0.72)",
    border: "rgba(148, 163, 184, 0.24)",
    accent: "#5b9cff",
    accent2: "#c084fc",
  },
  paper: {
    label: "Paper",
    labelZh: "纸感编辑",
    bg: "#f1eee5",
    fg: "#1f241f",
    muted: "#647066",
    panel: "rgba(255, 252, 246, 0.86)",
    border: "rgba(31, 36, 31, 0.16)",
    accent: "#315f4d",
    accent2: "#c08a3e",
  },
  neon: {
    label: "Neon",
    labelZh: "霓虹赛博",
    bg: "#050816",
    fg: "#e9f8ff",
    muted: "#8ba3b8",
    panel: "rgba(8, 14, 32, 0.78)",
    border: "rgba(56, 189, 248, 0.35)",
    accent: "#38bdf8",
    accent2: "#f472b6",
  },
};

function css(theme, accent) {
  const t = theme;
  return `
:root {
  --ppt-bg: ${t.bg};
  --ppt-fg: ${t.fg};
  --ppt-muted: ${t.muted};
  --ppt-panel: ${t.panel};
  --ppt-border: ${t.border};
  --ppt-accent: ${accent || t.accent};
  --ppt-accent2: ${t.accent2};
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--ppt-bg); color: var(--ppt-fg); overflow: hidden;
  font-family: "Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC", Inter, system-ui, Arial, sans-serif; }
#ppt-stage { position: fixed; inset: 0; overflow: hidden; background: var(--ppt-bg); }
#ppt-stage .slide { position: absolute !important; left: 0; top: 0; transform-origin: top left; visibility: hidden; }
#ppt-stage .slide.ppt-active { visibility: visible; }
.ppt-progress { position: fixed; left: 0; right: 0; top: 0; height: 3px; z-index: 30; background: rgba(148, 163, 184, 0.18); pointer-events: none; }
.ppt-progress > div { height: 100%; width: 0; background: linear-gradient(90deg, var(--ppt-accent), var(--ppt-accent2)); transition: width .28s ease; }
#ppt-hud { position: fixed; inset: 0; z-index: 25; pointer-events: none; opacity: 1; transition: opacity .24s ease;
  display: flex; flex-direction: column; justify-content: space-between; padding: 16px 18px 14px; }
#ppt-hud.ppt-idle { opacity: 0; }
#ppt-hud.ppt-idle * { pointer-events: none !important; }
.ppt-hud-row { display: flex; align-items: center; gap: 8px; pointer-events: auto; }
.ppt-hud-row.top { justify-content: space-between; }
.ppt-hud-row.bottom { justify-content: center; }
.ppt-brand { display: inline-flex; align-items: center; gap: 8px; padding: 5px 11px; border-radius: 999px;
  background: var(--ppt-panel); border: 1px solid var(--ppt-border); color: var(--ppt-fg); font-size: 12px; font-weight: 600;
  max-width: 42vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; backdrop-filter: blur(10px); }
.ppt-brand-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ppt-accent); flex-shrink: 0; }
.ppt-actions { display: flex; align-items: center; gap: 4px; padding: 4px; border-radius: 999px;
  background: var(--ppt-panel); border: 1px solid var(--ppt-border); backdrop-filter: blur(10px); }
.ppt-actions button, #ppt-prev, #ppt-next { border: 0; background: transparent; color: var(--ppt-muted); cursor: pointer;
  min-width: 30px; height: 30px; padding: 0 8px; border-radius: 999px; font: 12px/1 inherit; }
.ppt-actions button:hover, #ppt-prev:hover, #ppt-next:hover { background: rgba(148, 163, 184, 0.16); color: var(--ppt-fg); }
.ppt-actions button.on { color: var(--ppt-accent); background: rgba(148, 163, 184, 0.14); }
.ppt-hud-row.bottom > * { pointer-events: auto; }
.ppt-bar-chip { display: inline-flex; align-items: center; gap: 8px; padding: 5px 10px; border-radius: 999px;
  background: var(--ppt-panel); border: 1px solid var(--ppt-border); color: var(--ppt-muted); font-size: 11.5px;
  backdrop-filter: blur(10px); touch-action: manipulation; }
#ppt-prev, #ppt-next { color: var(--ppt-fg); font-size: 16px; width: 34px; padding: 0; }
#ppt-count { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--ppt-fg); min-width: 46px; text-align: center; }
#ppt-layout { text-transform: uppercase; letter-spacing: 1px; font-size: 10px; color: var(--ppt-muted); }
#ppt-timer { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: var(--ppt-muted); min-width: 40px; text-align: center; }
.ppt-hud-spacer { width: 8px; }
.ppt-overlay { position: fixed; inset: 0; z-index: 40; background: rgba(4, 7, 14, 0.82); backdrop-filter: blur(10px);
  display: flex; align-items: center; justify-content: center; padding: 28px; color: #e8eef8; }
.ppt-overlay[hidden] { display: none; }
.ppt-overlay-inner { width: min(1080px, 100%); max-height: 100%; overflow: auto; background: rgba(10, 15, 26, 0.92);
  border: 1px solid rgba(148, 163, 184, 0.28); border-radius: 16px; padding: 20px; box-shadow: 0 24px 80px rgba(0,0,0,.45); }
.ppt-overlay-head { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
.ppt-overlay-head b { font-size: 15px; }
.ppt-overlay-head small { color: #94a3b8; font-size: 11.5px; }
.ppt-overlay-close { margin-left: auto; border: 1px solid rgba(148,163,184,.3); background: transparent; color: #cbd5e1;
  border-radius: 8px; width: 32px; height: 32px; cursor: pointer; }
.ppt-ov-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 10px; }
.ppt-ov-card { border: 1px solid rgba(148,163,184,.24); background: rgba(17, 24, 39, 0.7); color: inherit; border-radius: 10px;
  padding: 12px; text-align: left; cursor: pointer; display: flex; flex-direction: column; gap: 5px; min-height: 84px; }
.ppt-ov-card:hover { border-color: var(--ppt-accent); background: rgba(30, 41, 59, 0.8); }
.ppt-ov-card.on { border-color: var(--ppt-accent); box-shadow: 0 0 0 1px var(--ppt-accent); }
.ppt-ov-num { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: #94a3b8; }
.ppt-ov-title { font-size: 12.5px; font-weight: 600; line-height: 1.4; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.ppt-ov-layout { font-size: 10px; text-transform: uppercase; letter-spacing: 1px; color: var(--ppt-accent); }
.ppt-keys { display: grid; grid-template-columns: 1fr auto; gap: 8px 18px; font-size: 13px; color: #cbd5e1; }
.ppt-keys kbd { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; background: #111827;
  border: 1px solid #334155; border-radius: 5px; padding: 2px 7px; color: #e2e8f0; }
.ppt-blank { position: fixed; inset: 0; z-index: 45; background: #000; }
.ppt-blank[hidden] { display: none; }
body.ppt-hud-off #ppt-hud { display: none; }
@media (max-width: 640px) {
  #ppt-hud { padding: 10px 10px 10px; }
  .ppt-brand { max-width: 40vw; font-size: 11px; padding: 4px 8px; }
  .ppt-actions { gap: 2px; padding: 3px; }
  .ppt-actions button { min-width: 27px; height: 27px; padding: 0 5px; }
  #ppt-layout { display: none; }
  .ppt-hud-row.bottom { gap: 4px; }
  .ppt-overlay { padding: 12px; }
}
`;
}

function js(config, hasVoice) {
  return `
${BESPOKE_LIB}
(function () {
  var cfg = ${JSON.stringify(config)};
  try {
    var cfgEl = document.getElementById('aiti-player-config');
    if (cfgEl) cfg = Object.assign({}, cfg, JSON.parse(cfgEl.textContent || '{}'));
  } catch (e) {}
  var docEl = document.documentElement;
  if (cfg.accent) docEl.style.setProperty('--ppt-accent', String(cfg.accent));
  var zh = String(docEl.lang || '').toLowerCase().slice(0, 2) === 'zh';
  var L = zh ? {
    brand: document.title || '演示',
    overview: '幻灯片概览', overviewHint: '点击跳转 · O 打开 · Esc 关闭',
    help: '快捷键', helpHint: '按 O 打开概览，B 黑屏，Esc 关闭',
    prev: '上一页 (←)', next: '下一页 (→)', autoOn: '自动播放中 (A)', autoOff: '自动播放 (A)',
    voiceOn: '语音：开 (V)', voiceOff: '语音：关 (V)', full: '全屏 (F)',
    speed: '速度', timer: '已用时间', layout: '', blank: '黑屏中 · 按 B 或 Esc 恢复',
    helpItems: [['← → / 空格', '上一页 / 下一页'], ['A', '自动播放 / 暂停'], ['V', '语音开 / 关'], ['S', '切换播放速度'], ['F', '全屏'], ['O', '幻灯片概览'], ['B', '黑屏'], ['?', '显示快捷键'], ['Esc', '关闭浮层 / 黑屏']],
  } : {
    brand: document.title || 'Presentation',
    overview: 'Slide overview', overviewHint: 'Click to jump · O to open · Esc to close',
    help: 'Keyboard shortcuts', helpHint: 'O overview, B blank screen, Esc close',
    prev: 'Previous slide (←)', next: 'Next slide (→)', autoOn: 'Auto playing (A)', autoOff: 'Auto play (A)',
    voiceOn: 'Voice: on (V)', voiceOff: 'Voice: off (V)', full: 'Fullscreen (F)',
    speed: 'Speed', timer: 'Elapsed', layout: '', blank: 'Blank screen · press B or Esc',
    helpItems: [['← → / Space', 'Previous / next slide'], ['A', 'Auto play / pause'], ['V', 'Voice on / off'], ['S', 'Cycle playback speed'], ['F', 'Fullscreen'], ['O', 'Slide overview'], ['B', 'Blank screen'], ['?', 'Show shortcuts'], ['Esc', 'Close overlays / blank']],
  };
  var stage = document.getElementById('ppt-stage');
  var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
  if (!slides.length) return;
  var narrEls = slides.map(function (s) { return s.querySelector('ppt-narration'); });
  var notes = narrEls.map(function (el) {
    if (!el) return {};
    return {
      text: String(el.textContent || '').trim(),
      durationMs: Number(el.getAttribute('duration')) || 0,
      subtitle: el.getAttribute('subtitle') || ''
    };
  });
  var recordings = narrEls.map(function (el) { return el ? String(el.getAttribute('src') || '').trim() : ''; });
  var recDurations = narrEls.map(function (el) { return el ? (Number(el.getAttribute('audio-duration')) || 0) : 0; });
  var siteHasVoice = notes.some(function (n) { return n && String(n.text || '').trim(); }) || recordings.some(Boolean);
  var voiceOn = siteHasVoice && cfg.voice !== false;
  var speed = 1;
  var SPEEDS = [0.75, 1, 1.25, 1.5, 2];
  try { var savedSpeed = Number(localStorage.getItem('aiti-ppt-player-speed')); if (SPEEDS.indexOf(savedSpeed) >= 0) speed = savedSpeed; } catch (e) {}
  var auto = !!cfg.autoplay;
  var autoMs = Number(cfg.autoplayMs) > 0 ? Number(cfg.autoplayMs) : 5000;
  var loop = cfg.loop === true;
  var token = 0, audio = null, audioResolve = null;
  var baseRate = 1;
  var current = 0, overlaysOpen = 0;
  var startedAt = Date.now();
  var idleTimer = null;
  var hud = document.getElementById('ppt-hud');
  var counter = document.getElementById('ppt-count');
  var progress = document.getElementById('ppt-progress-fill');
  var layoutEl = document.getElementById('ppt-layout');
  var btnAuto = document.getElementById('ppt-auto');
  var btnVoice = document.getElementById('ppt-voice');
  var btnSpeed = document.getElementById('ppt-speed-btn');
  var btnFull = document.getElementById('ppt-full');
  var overviewEl = document.getElementById('ppt-overview');
  var helpEl = document.getElementById('ppt-help');
  var blankEl = document.getElementById('ppt-blank');
  var timerEl = document.getElementById('ppt-timer');
  if (!hud || !counter || !stage) return;

  document.getElementById('ppt-title') && (document.getElementById('ppt-title').textContent = L.brand);
  if (cfg.showTimer === false && timerEl) timerEl.style.display = 'none';
  function el(id, text) { var n = document.getElementById(id); if (n) n.textContent = text; }
  function setTitles() {
    btnAuto.title = auto ? L.autoOn : L.autoOff;
    btnAuto.setAttribute('aria-label', btnAuto.title);
    if (btnVoice) {
      btnVoice.style.display = siteHasVoice ? '' : 'none';
      btnVoice.classList.toggle('on', voiceOn);
      btnVoice.title = voiceOn ? L.voiceOn : L.voiceOff;
      btnVoice.setAttribute('aria-label', btnVoice.title);
    }
    btnSpeed && (btnSpeed.title = L.speed + ': ' + speed + '×');
    var prev = document.getElementById('ppt-prev'), next = document.getElementById('ppt-next');
    if (prev) { prev.title = L.prev; prev.setAttribute('aria-label', L.prev); }
    if (next) { next.title = L.next; next.setAttribute('aria-label', L.next); }
    if (btnFull) { btnFull.title = L.full; btnFull.setAttribute('aria-label', L.full); }
    var ovBtn = document.getElementById('ppt-overview-btn'), helpBtn = document.getElementById('ppt-help-btn');
    if (ovBtn) { ovBtn.title = L.overview; ovBtn.setAttribute('aria-label', L.overview); }
    if (helpBtn) { helpBtn.title = L.help; helpBtn.setAttribute('aria-label', L.help); }
  }
  function syncAuto() {
    btnAuto.classList.toggle('on', auto);
    btnAuto.textContent = auto ? '⏸' : '▶';
    setTitles();
  }
  function syncSpeed() {
    if (btnSpeed) btnSpeed.textContent = speed + '×';
    setTitles();
  }
  function syncVoice() {
    if (!btnVoice) return;
    btnVoice.classList.toggle('on', voiceOn);
    btnVoice.textContent = voiceOn ? '🔊' : '🔇';
    setTitles();
  }
  function baseSize(node) {
    var prev = node.style.transform;
    node.style.transform = 'none';
    var r = node.getBoundingClientRect();
    node.style.transform = prev;
    return { w: r.width || 1920, h: r.height || 1080 };
  }
  function layout() {
    var active = slides[current];
    if (!active) return;
    var b = baseSize(active);
    var W = stage.clientWidth || window.innerWidth, H = stage.clientHeight || window.innerHeight;
    var s = Math.min(W / b.w, H / b.h);
    var left = Math.max(0, Math.round((W - b.w * s) / 2));
    var top = Math.max(0, Math.round((H - b.h * s) / 2));
    slides.forEach(function (n, i) {
      if (i === current) {
        n.style.transform = 'scale(' + s + ')';
        n.style.left = left + 'px';
        n.style.top = top + 'px';
      } else {
        n.style.transform = '';
        n.style.left = '';
        n.style.top = '';
      }
    });
  }
  function showChrome() {
    if (!hud) return;
    hud.classList.remove('ppt-idle');
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (cfg.hudAutoHide === false) return;
    idleTimer = setTimeout(function () {
      if (!overlaysOpen && !document.fullscreenElement) hud.classList.add('ppt-idle');
      else if (!overlaysOpen) hud.classList.add('ppt-idle');
    }, auto ? 3600 : 2800);
  }
  function overlayOpen(el) {
    if (!el) return;
    el.hidden = false;
    overlaysOpen++;
    hud.classList.remove('ppt-idle');
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }
  function overlayClose(el) {
    if (!el || el.hidden) return;
    el.hidden = true;
    overlaysOpen = Math.max(0, overlaysOpen - 1);
    showChrome();
  }
  function closeOverlays() {
    [overviewEl, helpEl].forEach(function (el) { if (el && !el.hidden) { el.hidden = true; overlaysOpen = Math.max(0, overlaysOpen - 1); } });
    if (blankEl && !blankEl.hidden) blankEl.hidden = true;
    showChrome();
  }
  function buildOverview() {
    var grid = document.getElementById('ppt-ov-grid');
    if (!grid) return;
    grid.textContent = '';
    slides.forEach(function (slide, i) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ppt-ov-card';
      btn.setAttribute('data-index', String(i));
      var num = document.createElement('span');
      num.className = 'ppt-ov-num';
      num.textContent = ('0' + (i + 1)).slice(-2);
      var title = document.createElement('span');
      title.className = 'ppt-ov-title';
      var heading = slide.querySelector('h1, h2, h3');
      title.textContent = (heading && heading.textContent || slide.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 48) || ('Slide ' + (i + 1));
      var lay = document.createElement('span');
      lay.className = 'ppt-ov-layout';
      lay.textContent = slide.getAttribute('data-layout') || '';
      btn.append(num, title, lay);
      btn.addEventListener('click', function () { closeOverlays(); go(Number(btn.getAttribute('data-index')), true); });
      grid.appendChild(btn);
    });
  }
  function syncOverview() {
    var cards = document.querySelectorAll('.ppt-ov-card');
    for (var i = 0; i < cards.length; i++) cards[i].classList.toggle('on', i === current);
  }
  function toggleOverview() {
    if (!overviewEl) return;
    if (!overviewEl.hidden) { overlayClose(overviewEl); return; }
    closeOverlays();
    syncOverview();
    overlayOpen(overviewEl);
  }
  function toggleHelp() {
    if (!helpEl) return;
    if (!helpEl.hidden) { overlayClose(helpEl); return; }
    closeOverlays();
    overlayOpen(helpEl);
  }
  function toggleBlank() {
    if (!blankEl) return;
    if (blankEl.hidden) { blankEl.hidden = false; } else { blankEl.hidden = true; }
    showChrome();
  }
  function updateTimer() {
    if (!timerEl) return;
    var sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    var m = Math.floor(sec / 60), s = sec % 60;
    timerEl.textContent = (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  setInterval(function () { if (cfg.showTimer !== false) updateTimer(); }, 1000);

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
    if (recDurations[i] > 0) return recDurations[i] + 900;
    var parsed = pauseParse(n && n.text ? n.text : '');
    if (!parsed.clean.trim() && !parsed.pause && slides[i]) parsed = pauseParse(String(slides[i].textContent || '').replace(/\\s+/g, ' ').trim());
    var chars = String(parsed.clean || '').replace(/\\s+/g, '').length;
    if (!chars && !parsed.pause) return autoMs;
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
    if (i >= slides.length) {
      if (loop) { i = 0; } else { setAuto(false); return; }
    }
    go(i, false);
    var n = notes[i] || {};
    var t0 = performance.now();
    var hasText = String(n.text || '').trim();
    var rec = recordings[i] || '';
    var wantVoice = voiceOn && siteHasVoice && !!(rec || hasText);
    var spoke = false, blocked = false;
    if (wantVoice) {
      if (rec) {
        var ar = await playAudio(rec, tk);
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
    else if (wantVoice && spoke) wait = 900 / speed;
    else wait = estimateMs(n, i) / speed - (performance.now() - t0);
    if (wait > 0 && !(await sleep(wait, tk))) return;
    if (tk !== token) return;
    if (i + 1 < slides.length || loop) run(i + 1, tk); else setAuto(false);
  }
  function setAuto(v) {
    auto = !!v;
    syncAuto();
    token++;
    stopAudio();
    if (auto) run(current, token);
  }
  function restartPage() {
    if (!auto) return;
    token++;
    stopAudio();
    run(current, token);
  }
  var deck = window.bespoke.from({ parent: stage, slides: '.slide' }, [function (d) {
    d.on('activate', function (ev) {
      current = ev.index;
      slides.forEach(function (n, i) {
        n.classList.toggle('ppt-active', i === current);
      });
      if (slides[current]) {
        var layoutName = slides[current].getAttribute('data-layout') || '';
        if (layoutEl) layoutEl.textContent = layoutName;
      }
      if (counter) counter.textContent = (current + 1) + ' / ' + slides.length;
      if (progress) progress.style.width = ((current + 1) / slides.length * 100) + '%';
      if (overviewEl && !overviewEl.hidden) syncOverview();
      layout();
      try { history.replaceState(null, '', location.pathname + location.search + '#slide-' + (current + 1)); } catch (e) {}
      showChrome();
    });
  }]);
  function go(index, manual) {
    var n = Math.max(0, Math.min(slides.length - 1, Number(index) || 0));
    if (manual) setAuto(false);
    if (n !== deck.slide()) deck.slide(n);
  }
  function next() { go(current + 1, true); }
  function prev() { go(current - 1, true); }

  // overview / help content
  var ovInner = overviewEl && overviewEl.querySelector('.ppt-overlay-inner');
  if (ovInner) {
    var ovTitle = ovInner.querySelector('[data-role="title"]');
    var ovHint = ovInner.querySelector('[data-role="hint"]');
    if (ovTitle) ovTitle.textContent = L.overview;
    if (ovHint) ovHint.textContent = L.overviewHint;
  }
  var helpInner = helpEl && helpEl.querySelector('.ppt-overlay-inner');
  if (helpInner) {
    var helpTitle = helpInner.querySelector('[data-role="title"]');
    var helpHint = helpInner.querySelector('[data-role="hint"]');
    if (helpTitle) helpTitle.textContent = L.help;
    if (helpHint) helpHint.textContent = L.helpHint;
    var keys = helpInner.querySelector('.ppt-keys');
    if (keys) {
      keys.textContent = '';
      L.helpItems.forEach(function (pair) {
        var span = document.createElement('span'); span.textContent = pair[1];
        var kbd = document.createElement('kbd'); kbd.textContent = pair[0];
        keys.appendChild(span); keys.appendChild(kbd);
      });
    }
  }
  buildOverview();
  setTitles(); syncAuto(); syncSpeed(); syncVoice(); updateTimer();

  var startIdx = 0;
  try { var m = /^#(?:slide-)?(\\d+)$/.exec(location.hash || ''); if (m) startIdx = Math.max(0, Math.min(slides.length - 1, Number(m[1]) - 1)); } catch (e) {}
  if (startIdx > 0) deck.slide(startIdx);

  document.getElementById('ppt-prev')?.addEventListener('click', prev);
  document.getElementById('ppt-next')?.addEventListener('click', next);
  document.getElementById('ppt-overview-btn')?.addEventListener('click', toggleOverview);
  document.getElementById('ppt-help-btn')?.addEventListener('click', toggleHelp);
  btnAuto.addEventListener('click', function () { setAuto(!auto); });
  if (btnVoice) btnVoice.addEventListener('click', function () {
    if (!siteHasVoice) return;
    voiceOn = !voiceOn; syncVoice(); restartPage();
  });
  if (btnSpeed) btnSpeed.addEventListener('click', cycleSpeed);
  function cycleSpeed() {
    var i = SPEEDS.indexOf(speed);
    speed = SPEEDS[(i + 1) % SPEEDS.length] || 1;
    try { localStorage.setItem('aiti-ppt-player-speed', String(speed)); } catch (e) {}
    syncSpeed();
    if (audio) { try { audio.playbackRate = speed; audio.preservesPitch = true; } catch (e) {} }
  }
  btnFull.addEventListener('click', function () {
    if (document.fullscreenElement) { if (document.exitFullscreen) document.exitFullscreen().catch(function () {}); }
    else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(function () {});
  });
  if (overviewEl) {
    overviewEl.addEventListener('click', function (e) { if (e.target === overviewEl) overlayClose(overviewEl); });
    var oc = overviewEl.querySelector('.ppt-overlay-close'); if (oc) oc.addEventListener('click', function () { overlayClose(overviewEl); });
  }
  if (helpEl) {
    helpEl.addEventListener('click', function (e) { if (e.target === helpEl) overlayClose(helpEl); });
    var hc = helpEl.querySelector('.ppt-overlay-close'); if (hc) hc.addEventListener('click', function () { overlayClose(helpEl); });
  }
  if (blankEl) blankEl.addEventListener('click', function () { blankEl.hidden = true; showChrome(); });
  document.addEventListener('fullscreenchange', function () { setTimeout(layout, 0); showChrome(); });
  window.addEventListener('resize', layout);
  window.addEventListener('mousemove', showChrome, { passive: true });
  window.addEventListener('pointerdown', showChrome, { passive: true });
  window.addEventListener('keydown', function (e) {
    showChrome();
    if (e.defaultPrevented) return;
    var k = e.key;
    if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' || k === ' ') { e.preventDefault(); next(); }
    else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') { e.preventDefault(); prev(); }
    else if (k === 'Home') { e.preventDefault(); go(0, true); }
    else if (k === 'End') { e.preventDefault(); go(slides.length - 1, true); }
    else if (k === 'a' || k === 'A') { e.preventDefault(); setAuto(!auto); }
    else if (k === 'f' || k === 'F') { e.preventDefault(); btnFull.click(); }
    else if (k === 'v' || k === 'V') { e.preventDefault(); if (siteHasVoice) { voiceOn = !voiceOn; syncVoice(); restartPage(); } }
    else if (k === 's' || k === 'S') { e.preventDefault(); cycleSpeed(); }
    else if (k === 'o' || k === 'O') { e.preventDefault(); toggleOverview(); }
    else if (k === 'b' || k === 'B') { e.preventDefault(); toggleBlank(); }
    else if (k === '?' || k === 'h' || k === 'H') { e.preventDefault(); toggleHelp(); }
    else if (k === 'Escape') { closeOverlays(); }
  });
  var lastWheel = 0;
  window.addEventListener('wheel', function (e) {
    var dy = e.deltaY || e.deltaX; if (!dy || Math.abs(dy) < 24) return;
    var now = Date.now(); if (now - lastWheel < 450) return; lastWheel = now;
    if (dy > 0) next(); else prev();
  }, { passive: true });
  var tx = 0, ty = 0;
  window.addEventListener('touchstart', function (e) { var t = e.touches[0]; tx = t.clientX; ty = t.clientY; showChrome(); }, { passive: true });
  window.addEventListener('touchend', function (e) {
    var t = e.changedTouches[0], dx = t.clientX - tx, dy = t.clientY - ty;
    if (Math.abs(dx) > 46 && Math.abs(dx) > Math.abs(dy)) { if (dx < 0) next(); else prev(); }
  }, { passive: true });
  if (siteHasVoice && cfg.autoplay) setAuto(true);
  showChrome();
  window.__aitiPlayer = { engine: 'bespoke', deck: deck, go: go, next: next, prev: prev };
})();
`;
}

export function render({ slidesHtml, slideCount = 0, theme = "midnight", accent = "", config = {}, hasVoice = false } = {}) {
  const def = THEMES[theme] || THEMES.midnight;
  const accentUsed = accent || config.accent || def.accent;
  const resolved = {
    player: config.player || `bespoke-${theme}`,
    engine: "bespoke",
    theme,
    accent: accentUsed,
    autoplay: config.autoplay === true,
    autoplayMs: Number(config.autoplayMs) > 0 ? Number(config.autoplayMs) : 5000,
    hudAutoHide: config.hudAutoHide !== false,
    showTimer: config.showTimer !== false,
    loop: config.loop === true,
    voice: config.voice !== false,
    ...config,
  };
  resolved.theme = theme;
  resolved.accent = accentUsed;
  const markup = `<div id="ppt-stage">
${slidesHtml}
</div>
<div class="ppt-progress"><div id="ppt-progress-fill"></div></div>
<div id="ppt-hud">
  <div class="ppt-hud-row top">
    <span class="ppt-brand"><span class="ppt-brand-dot"></span><span id="ppt-title"></span></span>
    <div class="ppt-actions">
      <button id="ppt-speed-btn" type="button" title="Speed">1×</button>
      <button id="ppt-voice" type="button" title="Voice">🔊</button>
      <button id="ppt-auto" type="button" title="Auto play">▶</button>
      <button id="ppt-overview-btn" type="button" title="Overview">▦</button>
      <button id="ppt-help-btn" type="button" title="Help">?</button>
      <button id="ppt-full" type="button" title="Fullscreen">⛶</button>
    </div>
  </div>
  <div class="ppt-hud-row bottom">
    <div class="ppt-bar-chip">
      <button id="ppt-prev" type="button">‹</button>
      <span id="ppt-count">1 / ${slideCount || ""}</span>
      <span id="ppt-layout"></span>
    </div>
    <span class="ppt-hud-spacer"></span>
    <div class="ppt-bar-chip"><span id="ppt-timer">00:00</span></div>
    <div class="ppt-bar-chip">
      <button id="ppt-next" type="button">›</button>
    </div>
  </div>
</div>
<div id="ppt-overview" class="ppt-overlay" hidden>
  <div class="ppt-overlay-inner">
    <div class="ppt-overlay-head"><b data-role="title"></b><small data-role="hint"></small><button class="ppt-overlay-close" type="button" aria-label="Close">✕</button></div>
    <div id="ppt-ov-grid" class="ppt-ov-grid"></div>
  </div>
</div>
<div id="ppt-help" class="ppt-overlay" hidden>
  <div class="ppt-overlay-inner">
    <div class="ppt-overlay-head"><b data-role="title"></b><small data-role="hint"></small><button class="ppt-overlay-close" type="button" aria-label="Close">✕</button></div>
    <div class="ppt-keys"></div>
  </div>
</div>
<div id="ppt-blank" class="ppt-blank" hidden></div>`;
  return {
    id: resolved.player,
    engine: "bespoke",
    theme,
    accent: accentUsed,
    config: resolved,
    css: css(def, accentUsed),
    js: js(resolved, hasVoice),
    markup,
  };
}
