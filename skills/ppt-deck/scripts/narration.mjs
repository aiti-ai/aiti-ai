#!/usr/bin/env node
/**
 * narration.mjs - the embedded narration model of a *.ppt.html deck.
 *
 * The narration lives inside the deck itself:
 *   <script type="application/json" id="aiti-ppt-narration">{ ... }</script>
 * so a project stays one portable HTML file (no sidecar, no hidden dir).
 *
 * Per slide:
 *   text        narration, supports break points: [[pause 1.5]] / [[pause 800ms]] / [[pause]]
 *   durationMs  total on-screen time for the slide (pauses included); 0/absent = fit to speech
 *   audio       optional recorded voice (relative path under <deck>.assets/)
 *   subtitle    optional subtitle text (e.g. ASR of `audio`)
 *
 * Library + small CLI:
 *   node scripts/narration.mjs deck.html [--json] [--generate] [--write]
 *   node scripts/narration.mjs deck.html --set-duration 2=12s
 */
import { readFileSync, writeFileSync } from "node:fs";
import { JSDOM } from "jsdom";

export const NARRATION_ID = "aiti-ppt-narration";
export const DEFAULT_PAUSE_MS = 1000;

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

/** Read the embedded narration object, or null. */
export function readNarration(html) {
  const m = String(html || "").match(new RegExp(`<script[^>]*id=["']${NARRATION_ID}["'][^>]*>([\\s\\S]*?)</script>`, "i"));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

/** Write/replace the embedded narration object, preserving the rest of the HTML verbatim. */
export function writeNarration(html, narration) {
  const src = String(html || "");
  const block = `<script type="application/json" id="${NARRATION_ID}">\n${JSON.stringify(narration, null, 2)}\n</script>`;
  const re = new RegExp(`<script[^>]*id=["']${NARRATION_ID}["'][^>]*>[\\s\\S]*?</script>`, "i");
  if (re.test(src)) return src.replace(re, block);
  if (/<\/body>/i.test(src)) return src.replace(/<\/body>/i, `${block}\n</body>`);
  return src + "\n" + block;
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

/** Draft narration for every slide (never written back automatically). */
export function autoNarration(html) {
  const dom = new JSDOM(String(html || ""));
  const slides = [...dom.window.document.querySelectorAll(".slide")];
  return {
    version: 1,
    voice: "",
    rate: 1,
    slides: slides.map((s) => ({ text: narrationFromSlide(s), durationMs: 0 })),
  };
}

/** Normalize a narration object: one entry per slide, numeric durations, trimmed text. */
export function normalizeNarration(narration, slideCount) {
  const src = narration && typeof narration === "object" ? narration : {};
  const slides = Array.isArray(src.slides) ? src.slides : [];
  const out = {
    version: 1,
    voice: typeof src.voice === "string" ? src.voice : "",
    rate: Number(src.rate) > 0 ? Number(src.rate) : 1,
    slides: [],
  };
  for (let i = 0; i < slideCount; i++) {
    const s = slides[i] || {};
    out.slides.push({
      text: typeof s.text === "string" ? s.text : "",
      durationMs: Number(s.durationMs) > 0 ? Math.round(Number(s.durationMs)) : 0,
      ...(s.audio ? { audio: String(s.audio) } : {}),
      ...(s.subtitle ? { subtitle: String(s.subtitle) } : {}),
    });
  }
  return out;
}

// ---------------- CLI ----------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith("-"));
  const has = (f) => argv.includes(f);
  const valueOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  if (!file) {
    console.error("usage: node scripts/narration.mjs <deck.html> [--json] [--generate] [--write] [--set-duration N=12s]");
    process.exit(2);
  }
  let html = readFileSync(file, "utf8");
  let narration = readNarration(html);
  if (!narration || has("--generate")) {
    narration = autoNarration(html);
    if (has("--write")) {
      html = writeNarration(html, narration);
      writeFileSync(file, html);
    }
  }
  const setDur = valueOf("--set-duration");
  if (setDur) {
    const m = String(setDur).match(/^(\d+)\s*=\s*(.+)$/);
    if (!m) { console.error("--set-duration expects N=12s (1-based slide number)"); process.exit(2); }
    const dom = new JSDOM(html);
    narration = normalizeNarration(narration, dom.window.document.querySelectorAll(".slide").length);
    const idx = Number(m[1]) - 1;
    if (!narration.slides[idx]) { console.error(`no slide ${m[1]}`); process.exit(2); }
    narration.slides[idx].durationMs = parseDuration(m[2]);
    html = writeNarration(html, narration);
    writeFileSync(file, html);
  }
  if (has("--json")) console.log(JSON.stringify(narration, null, 2));
  else {
    const dom = new JSDOM(html);
    const slides = dom.window.document.querySelectorAll(".slide").length;
    console.log(`narration: ${narration.slides.length} slide(s) in ${file} (deck has ${slides})`);
    narration.slides.forEach((s, i) => {
      const pauses = segmentNarration(s.text).filter((x) => x.type === "pause").length;
      console.log(`  ${i + 1}. ${s.durationMs ? (s.durationMs / 1000).toFixed(1) + "s" : "auto"} - ${stripPauses(s.text).slice(0, 60)}${pauses ? ` (+${pauses} pause)` : ""}${s.audio ? " [audio]" : ""}`);
    });
  }
}
