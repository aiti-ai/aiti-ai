#!/usr/bin/env node
/**
 * narration.mjs - helpers for the per-slide <ppt-narration> elements of a *.ppt.html deck.
 *
 * Narration data lives ONLY in each `.slide`'s custom element (no embedded JSON block):
 *
 *   <ppt-narration source="tts|record|upload"
 *     duration="12000" audio-duration="12400"
 *     src="deck-1a2b3c4d.ppt.assets/narration-<hash>.webm"
 *     mime="audio/webm" recorded="2026-12-30T08:15:30Z"
 *     subtitle="ASR text">解说词文本，支持 [[pause 1.5]] 断句点</ppt-narration> cjk-ok
 *
 * Attributes:
 *   source          tts (default) | record | upload
 *   duration        on-screen duration for the slide in ms (0/absent = fit to speech)
 *   audio-duration  recorded/attached clip length in ms
 *   src             audio clip relative to the deck; recorded/uploaded clips live in
 *                   <stem>-<hash8>.ppt.assets/; published TTS clips are materialized on the copy
 *   mime            audio MIME (record/upload)
 *   recorded        ISO timestamp of recording/attachment
 *   subtitle        optional subtitle text (e.g. ASR result)
 *   inner text      narration script (plain text)
 *
 * Library + small CLI:
 *   node scripts/narration.mjs deck.html [--json] [--set-duration 2=12s]
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { applyNarrationUpdates, readNarrationElements } from "./ppt-elements.mjs";

export const DEFAULT_PAUSE_MS = 1000;
export { readNarrationElements };

/**
 * Split narration text into text/pause segments.
 * A pause value below 100 is seconds (1.5 = 1500ms), 100+ is milliseconds (800 = 800ms);
 * an explicit unit always wins.
 */
export function segmentNarration(text) {
  const src = String(text || "");
  const re = /\[\[\s*pause(?:\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s)?)?\s*\]\]/gi;
  const out = [];
  let last = 0;
  for (const m of src.matchAll(re)) {
    const before = src.slice(last, m.index);
    if (before) out.push({ type: "text", text: before });
    let ms = DEFAULT_PAUSE_MS;
    if (m[1] != null) {
      const value = Number(m[1]);
      const unit = (m[2] || (value < 100 ? "s" : "ms")).toLowerCase();
      ms = unit === "s" ? value * 1000 : value;
    }
    out.push({ type: "pause", ms: Math.round(ms) });
    last = m.index + m[0].length;
  }
  const tail = src.slice(last);
  if (tail) out.push({ type: "text", text: tail });
  return out;
}

/** Narration with pause markers removed (TTS / subtitles). */
export function stripPauses(text) {
  return segmentNarration(text).filter((s) => s.type === "text").map((s) => s.text).join("").trim();
}

/** "12", "12s", "800ms", "00:12" -> milliseconds (0 when unparseable/empty). */
export function parseDuration(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.round(value));
  const s = String(value ?? "").trim().toLowerCase();
  if (!s) return 0;
  const clock = s.match(/^(\d+):(\d{2})(?::(\d{2}))?$/);
  if (clock) return ((Number(clock[1]) * 60 + Number(clock[2])) * 60 + Number(clock[3] || 0)) * 1000;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/);
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = m[2] || (n < 100 ? "s" : "ms");
  return Math.round(unit === "m" ? n * 60000 : unit === "s" ? n * 1000 : n);
}

/** Total pause time of a narration string. */
export function pauseMs(text) {
  return segmentNarration(text).filter((s) => s.type === "pause").reduce((n, s) => n + s.ms, 0);
}

/** Plain narration draft from a slide's visible text; tables are summarized per row instead of read cell by cell. */
export function narrationFromSlide(slideEl) {
  const clean = (v) => String(v || "").replace(/\s+/g, " ").trim();
  const parts = [];
  const push = (v) => {
    const t = clean(v).replace(/[。．.!！?？；;]+$/, "");
    if (t && !parts.includes(t)) parts.push(t);
  };
  // Visible text in document order (outermost blocks only, so nested p/li don't repeat).
  const blocks = [...slideEl.querySelectorAll("h1, h2, h3, p, li, blockquote, figcaption, dt, dd")]
    .filter((el) => !el.closest("table"))
    .filter((el) => !el.closest("ppt-narration"))
    .filter((el) => {
      let p = el.parentElement;
      while (p && p !== slideEl) {
        if (/^(H1|H2|H3|P|LI|BLOCKQUOTE|FIGCAPTION|DT|DD)$/.test(p.tagName)) return false;
        p = p.parentElement;
      }
      return true;
    });
  for (const el of blocks) push(el.textContent);
  // Tables: turn each row into a compact clause; keep the header labels as the row's field names.
  for (const table of slideEl.querySelectorAll("table")) {
    const rows = [...table.querySelectorAll("tr")]
      .map((tr) => [...tr.children].filter((c) => /^(TD|TH)$/i.test(c.tagName)).map((c) => clean(c.textContent)))
      .filter((r) => r.some(Boolean));
    if (!rows.length) continue;
    const firstRow = table.querySelector("tr");
    let headers = [];
    if (firstRow && firstRow.querySelectorAll("th").length >= 2) headers = rows.shift() || [];
    const phrases = rows.map((r) => {
      if (!r.length) return "";
      if (headers.length >= 2 && r.length >= 2) {
        const pairs = [];
        for (let i = 1; i < r.length; i++) {
          const v = r[i];
          if (!v) continue;
          const h = headers[i] || "";
          pairs.push(h ? `${h}：${v}` : v);
        }
        return r[0] ? `${r[0]}${pairs.length ? `（${pairs.join("，")}）` : ""}` : pairs.join("，");
      }
      return r.filter(Boolean).join("，");
    }).filter(Boolean);
    if (phrases.length) push(phrases.join("；"));
  }
  const text = (parts.length ? parts.join("。") + "。" : clean(slideEl.textContent)).slice(0, 600);
  return text;
}

/** Draft narration text per slide from visible slide content (never written back automatically). */
export function autoNarrationSlides(html) {
  const dom = new JSDOM(String(html || ""));
  const slides = [...dom.window.document.querySelectorAll(".slide")];
  return slides.map((s) => ({ text: narrationFromSlide(s), durationMs: 0 }));
}

// ---------------- CLI ----------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith("-"));
  const has = (f) => argv.includes(f);
  const valueOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  if (!file) {
    console.error("usage: node scripts/narration.mjs <deck.html> [--json] [--set-duration N=12s]");
    process.exit(2);
  }
  let html = readFileSync(file, "utf8");
  const setDur = valueOf("--set-duration");
  if (setDur) {
    const m = String(setDur).match(/^(\d+)\s*=\s*(.+)$/);
    if (!m) { console.error("--set-duration expects N=12s (1-based slide number)"); process.exit(2); }
    const slides = readNarrationElements(html);
    const idx = Number(m[1]) - 1;
    if (idx < 0 || idx >= slides.length) { console.error(`no slide ${m[1]}`); process.exit(2); }
    const ms = parseDuration(m[2]);
    const res = applyNarrationUpdates(html, [{ index: idx, duration: ms }], { filePath: file });
    html = String(res.html);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, html, "utf8");
    renameSync(tmp, file);
  }
  const narrations = readNarrationElements(html);
  const slides = new JSDOM(html).window.document.querySelectorAll(".slide").length;
  let autoSlides = [];
  try { autoSlides = autoNarrationSlides(html); } catch { /* ignore */ }
  const rows = narrations.map((n, i) => ({
    index: i + 1,
    source: n?.source || "tts",
    ...(n?.src ? { src: n.src } : {}),
    durationMs: n?.duration || 0,
    ...(n?.audioDuration ? { audioDurationMs: n.audioDuration } : {}),
    ...(n?.subtitle ? { subtitle: n.subtitle } : {}),
    text: n?.text || autoSlides[i]?.text || "",
    explicit: !!n,
  }));
  if (has("--json")) console.log(JSON.stringify({ slideCount: slides, slides: rows }, null, 2));
  else {
    console.log(`narration: ${rows.length} entry(ies) in ${file} (deck has ${slides} slides, element-based)`);
    rows.forEach((r) => {
      const pauses = segmentNarration(r.text).filter((x) => x.type === "pause").length;
      console.log(`  ${r.index}. ${r.durationMs ? (r.durationMs / 1000).toFixed(1) + "s" : "auto"} · ${r.source}${r.src ? ` (${r.src})` : ""} - ${stripPauses(r.text).slice(0, 60)}${pauses ? ` (+${pauses} pause)` : ""}`);
    });
  }
}
