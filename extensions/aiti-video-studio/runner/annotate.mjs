/**
 * annotate.mjs - numbered element annotation layer shared by browser replay and
 * desktop burn-in.
 *
 * Pure helpers (normalize / layout / markup) plus the page-side injector. The runner
 * resolves target boxes in Node, plans the layout here, then injects the final HTML;
 * the desktop overlay pass renders the same markup to a transparent PNG.
 *
 * Coordinates are viewport-relative (browser) or capture-region-relative (desktop).
 * The browser injector offsets the container by the current scroll position so the
 * marks live in document coordinates and scroll with the page.
 */

export const ANNOTATE_LEVELS = Object.freeze({
  fail: "#ef4444",
  check: "#f59e0b",
  info: "#3b82f6",
  pass: "#22c55e",
});

export const ANNOTATE_ZONES = ["top-left", "top-right", "bottom-left", "bottom-right", "bottom-center", "center"];

/** Window title used by the live aiti-desktop-widget annotation surface. */
export const ANNOTATE_WINDOW_TITLE = "aiti-video-annotate";

const LEVEL_NAMES = Object.keys(ANNOTATE_LEVELS);
const MAX_MARKS = 12;
const MAX_LABEL = 120;
const MAX_SUMMARY_ITEMS = 8;
const DEFAULT_FONT_SIZE = 14;
const BADGE_SIZE = 22;
const GAP = 8;
const MARGIN = 16;

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

function asNum(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function asInt(v) {
  const n = asNum(v);
  return n === null ? null : Math.trunc(n);
}

function isHexColor(v) {
  return typeof v === "string" && /^#[0-9a-fA-F]{3,8}$/.test(v);
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hexToRgba(hex, alpha) {
  const h = String(hex || "").replace(/^#/, "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6);
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return `rgba(239,68,68,${alpha})`;
  const n = parseInt(full, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

// ── normalization / validation ──────────────────────────────────────────────

/** Structural shorthand: an array is marks-only, an object is the full config. */
function rawShape(v) {
  if (Array.isArray(v)) return { marks: v };
  if (isObj(v)) return v;
  return null;
}

/**
 * Merge a runtime annotation value (ai-decide var) under the static config.
 * Static marks win when present; every other static field overrides the runtime one.
 */
export function mergeAnnotate(fromValue, staticRaw) {
  const from = rawShape(fromValue);
  const stat = rawShape(staticRaw);
  if (!from) return stat ?? staticRaw;
  if (!stat) return from;
  const merged = { ...from, ...stat };
  const fromMarks = Array.isArray(from.marks) ? from.marks : [];
  const statMarks = Array.isArray(stat.marks) ? stat.marks : [];
  merged.marks = statMarks.length ? statMarks : fromMarks;
  return merged;
}

export function fromVarName(from) {
  const m = /^var:([A-Za-z_][A-Za-z0-9_]*)$/.exec(String(from || "").trim());
  return m ? m[1] : null;
}

/** Resolve `annotate.from` against the runner's runtime vars. */
export function resolveAnnotateConfig(raw, vars) {
  const shape = rawShape(raw);
  if (!shape || Array.isArray(raw)) return raw;
  const name = fromVarName(shape.from);
  if (!name) return raw;
  let value = vars ? vars[name] : undefined;
  // ai-decide may hand back JSON as a string when the schema forces type:string.
  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try { value = JSON.parse(value); } catch { /* keep the string: nothing to merge */ }
  }
  return value === undefined ? raw : mergeAnnotate(value, raw);
}

function emptyConfig() {
  return {
    marks: [],
    legend: { enabled: false, title: "", placement: "top-right" },
    summary: { enabled: false, title: "", placement: "top-right", items: [] },
    style: { theme: "auto", fontSize: DEFAULT_FONT_SIZE, fadeInMs: 200, maxMarks: MAX_MARKS },
    surface: "auto",
    ms: undefined,
    from: undefined,
    strict: false,
  };
}

/**
 * Interpolate the string fields the runner resolves outside of marks (legend title,
 * summary title/items). `interp` maps a template to its resolved text.
 */
export function interpolateAnnotate(raw, interp) {
  if (typeof interp !== "function") return raw;
  const shape = rawShape(raw);
  if (!shape) return raw;
  const out = { ...shape };
  if (out.legend && typeof out.legend === "object" && typeof out.legend.title === "string") {
    out.legend = { ...out.legend, title: interp(out.legend.title) };
  }
  if (out.summary && typeof out.summary === "object") {
    const sm = { ...out.summary };
    if (typeof sm.title === "string") sm.title = interp(sm.title);
    if (Array.isArray(sm.items)) {
      sm.items = sm.items.map((it) => (it && typeof it === "object" && typeof it.text === "string" ? { ...it, text: interp(it.text) } : it));
    }
    out.summary = sm;
  }
  return Array.isArray(raw) ? out.marks : out;
}

/**
 * Normalize one `annotate` value. Returns every error/warning (the scene validator
 * surfaces them) plus a best-effort config with invalid marks dropped (runtime keeps
 * recording with what is left).
 */
export function normalizeAnnotate(raw) {
  const errors = [];
  const warnings = [];
  const config = emptyConfig();
  const shape = rawShape(raw);
  if (!shape) {
    errors.push("annotate: object or array expected");
    return { ok: false, config, errors, warnings };
  }

  // style first: maxMarks bounds the mark list
  if (shape.style !== undefined) {
    if (!isObj(shape.style)) errors.push("style: object expected");
    else {
      const st = shape.style;
      if (st.theme !== undefined) {
        if (!["auto", "dark", "light"].includes(String(st.theme))) errors.push("style.theme: auto|dark|light");
        else config.style.theme = String(st.theme);
      }
      if (st.fontSize !== undefined) {
        const n = asInt(st.fontSize);
        if (n === null || n < 10 || n > 24) errors.push("style.fontSize: 10..24");
        else config.style.fontSize = n;
      }
      if (st.fadeInMs !== undefined) {
        const n = asInt(st.fadeInMs);
        if (n === null || n < 0 || n > 2000) errors.push("style.fadeInMs: 0..2000");
        else config.style.fadeInMs = n;
      }
      if (st.maxMarks !== undefined) {
        const n = asInt(st.maxMarks);
        if (n === null || n < 1 || n > 20) errors.push("style.maxMarks: 1..20");
        else config.style.maxMarks = n;
      }
      for (const k of Object.keys(st)) {
        if (!["theme", "fontSize", "fadeInMs", "maxMarks"].includes(k)) warnings.push(`style.${k}: unknown field`);
      }
    }
  }

  if (shape.ms !== undefined) {
    const n = asInt(shape.ms);
    if (n === null || n < 0 || n > 600000) errors.push("ms: 0..600000");
    else config.ms = n;
  }
  if (shape.surface !== undefined) {
    if (!["auto", "burn", "widget"].includes(String(shape.surface))) errors.push("surface: auto|burn|widget");
    else config.surface = String(shape.surface);
  }
  if (shape.from !== undefined) {
    if (typeof shape.from !== "string" || !fromVarName(shape.from)) errors.push("from: \"var:<name>\" expected");
    else config.from = shape.from.trim();
  }
  if (shape.strict !== undefined) {
    if (typeof shape.strict !== "boolean") errors.push("strict: boolean");
    else config.strict = shape.strict;
  }

  const rawMarks = shape.marks;
  if (!Array.isArray(rawMarks) || rawMarks.length === 0) {
    if (config.from) {
      if (rawMarks !== undefined) warnings.push("marks: empty array ignored (from supplies the marks)");
    } else errors.push("marks: non-empty array required");
  } else if (rawMarks.length > config.style.maxMarks) {
    errors.push(`marks: at most ${config.style.maxMarks} entries`);
  }

  const parsed = [];
  (Array.isArray(rawMarks) ? rawMarks.slice(0, config.style.maxMarks) : []).forEach((m, i) => {
    const tag = `marks[${i}]`;
    if (!isObj(m)) { errors.push(`${tag}: object expected`); return; }
    const anchors = ["selector", "rect", "at"].filter((k) => m[k] !== undefined);
    if (anchors.length !== 1) {
      errors.push(`${tag}: exactly one of selector/rect/at required`);
      return;
    }
    const mark = {
      n: null,
      selector: undefined,
      rect: undefined,
      at: undefined,
      label: "",
      level: "info",
      color: "",
      pad: 6,
      radius: 8,
      width: 2,
      dashed: false,
      fill: false,
      badgeAt: "tl",
      labelPos: "auto",
    };
    if (m.n !== undefined) {
      const n = asInt(m.n);
      if (n === null || n < 1 || n > 99) { errors.push(`${tag}.n: integer 1..99`); return; }
      mark.n = n;
    }
    if (anchors[0] === "selector") {
      if (typeof m.selector !== "string" || !m.selector.trim()) { errors.push(`${tag}.selector: non-empty string`); return; }
      if (m.selector.length > 500) { errors.push(`${tag}.selector: <=500 chars`); return; }
      mark.selector = m.selector.trim();
    } else if (anchors[0] === "rect") {
      const r = m.rect;
      if (!isObj(r)) { errors.push(`${tag}.rect: object {x,y,width,height}`); return; }
      const x = asNum(r.x), y = asNum(r.y), w = asNum(r.width), h = asNum(r.height);
      if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) {
        errors.push(`${tag}.rect: numeric x/y and positive width/height required`);
        return;
      }
      mark.rect = { x, y, width: w, height: h };
    } else {
      const at = m.at;
      if (!isObj(at)) { errors.push(`${tag}.at: object {x,y} or {px,py}`); return; }
      const px = asNum(at.px), py = asNum(at.py), nx = asNum(at.x), ny = asNum(at.y);
      const hasPx = px !== null || py !== null;
      const hasNorm = nx !== null || ny !== null;
      if (!hasPx && !hasNorm) { errors.push(`${tag}.at: {x,y} (0..1) or {px,py} (pixels)`); return; }
      if (hasPx && (px === null || py === null || px < 0 || py < 0)) { errors.push(`${tag}.at: px/py must be non-negative numbers`); return; }
      if (!hasPx && (nx === null || ny === null || nx < 0 || nx > 1 || ny < 0 || ny > 1)) {
        errors.push(`${tag}.at: x/y must be 0..1`);
        return;
      }
      if (hasPx && hasNorm) warnings.push(`${tag}.at: px/py wins over x/y`);
      mark.at = hasPx ? { px, py } : { x: nx, y: ny };
    }
    if (m.label !== undefined) {
      if (typeof m.label !== "string") errors.push(`${tag}.label: string`);
      else {
        mark.label = m.label.trim().slice(0, MAX_LABEL);
        if (m.label.trim().length > MAX_LABEL) errors.push(`${tag}.label: <=${MAX_LABEL} chars`);
      }
    }
    if (m.level !== undefined) {
      if (!LEVEL_NAMES.includes(String(m.level))) errors.push(`${tag}.level: one of ${LEVEL_NAMES.join("|")}`);
      else mark.level = String(m.level);
    }
    if (m.color !== undefined) {
      if (!isHexColor(m.color)) errors.push(`${tag}.color: hex color like "#ef4444"`);
      else mark.color = String(m.color);
    }
    mark.color = mark.color || ANNOTATE_LEVELS[mark.level] || ANNOTATE_LEVELS.info;
    if (m.pad !== undefined) {
      const n = asInt(m.pad);
      if (n === null || n < 0 || n > 80) errors.push(`${tag}.pad: 0..80`);
      else mark.pad = n;
    }
    if (m.radius !== undefined) {
      const n = asInt(m.radius);
      if (n === null || n < 0 || n > 40) errors.push(`${tag}.radius: 0..40`);
      else mark.radius = n;
    }
    if (m.width !== undefined) {
      const n = asInt(m.width);
      if (n === null || n < 1 || n > 8) errors.push(`${tag}.width: 1..8`);
      else mark.width = n;
    }
    for (const k of ["dashed", "fill"]) {
      if (m[k] !== undefined) {
        if (typeof m[k] !== "boolean") errors.push(`${tag}.${k}: boolean`);
        else mark[k] = m[k];
      }
    }
    if (m.badgeAt !== undefined) {
      if (!["tl", "tr", "bl", "br"].includes(String(m.badgeAt))) errors.push(`${tag}.badgeAt: tl|tr|bl|br`);
      else mark.badgeAt = String(m.badgeAt);
    }
    if (m.labelPos !== undefined) {
      if (!["auto", "top", "bottom", "left", "right"].includes(String(m.labelPos))) errors.push(`${tag}.labelPos: auto|top|bottom|left|right`);
      else mark.labelPos = String(m.labelPos);
    }
    for (const k of Object.keys(m)) {
      if (!["n", "selector", "rect", "at", "label", "level", "color", "pad", "radius", "width", "dashed", "fill", "badgeAt", "labelPos"].includes(k)) {
        warnings.push(`${tag}.${k}: unknown field`);
      }
    }
    parsed.push(mark);
  });

  // numbers: explicit values stay, duplicates are errors, missing values append.
  const used = new Set();
  const kept = [];
  let next = 1;
  for (const m of parsed) {
    if (m.n === null) continue;
    if (used.has(m.n)) { errors.push(`marks: duplicate n=${m.n}`); continue; }
    used.add(m.n);
    kept.push(m);
    next = Math.max(next, m.n + 1);
  }
  for (const m of parsed) {
    if (m.n !== null) continue;
    m.n = next++;
    used.add(m.n);
    kept.push(m);
  }
  kept.sort((a, b) => a.n - b.n);
  config.marks = kept;

  // legend: default on when any mark carries a label
  const hasLabels = kept.some((m) => m.label);
  if (shape.legend === false) config.legend.enabled = false;
  else if (shape.legend === true) config.legend.enabled = hasLabels;
  else if (shape.legend !== undefined) {
    if (!isObj(shape.legend)) errors.push("legend: object or boolean expected");
    else {
      const lg = shape.legend;
      if (lg.enabled !== undefined) {
        if (typeof lg.enabled !== "boolean") errors.push("legend.enabled: boolean");
        else config.legend.enabled = lg.enabled && hasLabels;
      } else config.legend.enabled = hasLabels;
      if (lg.title !== undefined) {
        if (typeof lg.title !== "string" || lg.title.length > 80) errors.push("legend.title: string <=80");
        else config.legend.title = lg.title;
      }
      if (lg.placement !== undefined) {
        if (!ANNOTATE_ZONES.includes(String(lg.placement))) errors.push(`legend.placement: one of ${ANNOTATE_ZONES.join("|")}`);
        else config.legend.placement = String(lg.placement);
      }
      for (const k of Object.keys(lg)) {
        if (!["enabled", "title", "placement"].includes(k)) warnings.push(`legend.${k}: unknown field`);
      }
    }
  } else config.legend.enabled = hasLabels;

  // summary: standalone conclusion card
  if (shape.summary !== undefined) {
    if (!isObj(shape.summary)) errors.push("summary: object expected");
    else {
      const sm = shape.summary;
      config.summary.enabled = true;
      if (sm.title !== undefined) {
        if (typeof sm.title !== "string" || sm.title.length > 80) errors.push("summary.title: string <=80");
        else config.summary.title = sm.title;
      }
      if (sm.placement !== undefined) {
        if (!ANNOTATE_ZONES.includes(String(sm.placement))) errors.push(`summary.placement: one of ${ANNOTATE_ZONES.join("|")}`);
        else config.summary.placement = String(sm.placement);
      }
      if (sm.items !== undefined) {
        if (!Array.isArray(sm.items) || sm.items.length > MAX_SUMMARY_ITEMS) errors.push(`summary.items: array of at most ${MAX_SUMMARY_ITEMS}`);
        else {
          sm.items.forEach((it, j) => {
            const tag = `summary.items[${j}]`;
            if (!isObj(it)) { errors.push(`${tag}: object`); return; }
            const text = typeof it.text === "string" ? it.text.trim() : "";
            if (!text) { errors.push(`${tag}.text: non-empty string`); return; }
            if (text.length > 200) { errors.push(`${tag}.text: <=200 chars`); return; }
            const level = it.level === undefined ? "info" : String(it.level);
            if (!LEVEL_NAMES.includes(level)) { errors.push(`${tag}.level: one of ${LEVEL_NAMES.join("|")}`); return; }
            config.summary.items.push({ level, text });
          });
        }
      }
      for (const k of Object.keys(sm)) {
        if (!["title", "placement", "items"].includes(k)) warnings.push(`summary.${k}: unknown field`);
      }
    }
  }

  for (const k of Object.keys(shape)) {
    if (!["marks", "legend", "summary", "style", "ms", "from", "surface", "strict"].includes(k)) {
      warnings.push(`${k}: unknown field`);
    }
  }

  return { ok: errors.length === 0, config, errors, warnings };
}

// ── anchors ─────────────────────────────────────────────────────────────────

/** Point marker: `{x,y}` is 0..1 normalized, `{px,py}` is pixels. */
export function atToBox(at, viewport) {
  const vw = Number(viewport?.width) || 1280;
  const vh = Number(viewport?.height) || 720;
  if (!isObj(at)) return null;
  let x = null, y = null;
  if (at.px !== undefined || at.py !== undefined) {
    x = asNum(at.px); y = asNum(at.py);
  } else {
    const nx = asNum(at.x), ny = asNum(at.y);
    if (nx !== null && ny !== null) { x = nx * vw; y = ny * vh; }
  }
  if (x === null || y === null) return null;
  return { x: x - BADGE_SIZE / 2, y: y - BADGE_SIZE / 2, width: BADGE_SIZE, height: BADGE_SIZE };
}

export function rectToBox(rect) {
  if (!isObj(rect)) return null;
  const x = asNum(rect.x), y = asNum(rect.y), width = asNum(rect.width), height = asNum(rect.height);
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

// ── layout ──────────────────────────────────────────────────────────────────

/** Rough advance width: CJK/fullwidth = 1em, ASCII varies. Conservative on purpose. */
export function estimateTextWidth(text, fontSize) {
  let units = 0;
  for (const ch of String(text || "")) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x2e80) units += 1;
    else if (/[A-Z0-9]/.test(ch)) units += 0.62;
    else if (/[a-z]/.test(ch)) units += 0.52;
    else if (ch === " ") units += 0.3;
    else units += 0.5;
  }
  return Math.ceil(units * fontSize);
}

function overlapArea(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ix * iy;
}

function cornerRect(placement, width, height, vw, vh) {
  const m = MARGIN;
  switch (placement) {
    case "top-left": return { x: m, y: m, width, height };
    case "bottom-left": return { x: m, y: vh - height - m, width, height };
    case "bottom-right": return { x: vw - width - m, y: vh - height - m, width, height };
    case "bottom-center": return { x: (vw - width) / 2, y: vh - height - m, width, height };
    case "center": return { x: (vw - width) / 2, y: (vh - height) / 2, width, height };
    default: return { x: vw - width - m, y: m, width, height };
  }
}

function placeCard({ width, height, preferred, obstacles, vw, vh }) {
  const pref = preferred || "top-right";
  const order = [pref, ...ANNOTATE_ZONES.filter((z) => z !== pref)];
  let best = null;
  let bestScore = Infinity;
  for (const placement of order) {
    const r = cornerRect(placement, width, height, vw, vh);
    const score = obstacles.reduce((sum, o) => sum + overlapArea(r, o), 0);
    if (score < bestScore) { best = { ...r, placement }; bestScore = score; }
    if (score === 0) break;
  }
  return { rect: best, clean: bestScore === 0 };
}

/**
 * Plan the annotation layer. `marks` carry a resolved `box` (viewport coords).
 * Returns positioned boxes/badges/labels plus legend/summary rects and warnings.
 */
export function planAnnotateLayout({ marks, viewport, legend, summary, style }) {
  const vw = Math.max(2, Math.round(Number(viewport?.width) || 1280));
  const vh = Math.max(2, Math.round(Number(viewport?.height) || 720));
  const fs = clamp(asInt(style?.fontSize) ?? DEFAULT_FONT_SIZE, 10, 24);
  const out = { marks: [], legend: null, summary: null, warnings: [] };
  const boxes = [];
  const labels = [];

  for (const m of Array.isArray(marks) ? marks : []) {
    const raw = m?.box;
    if (!raw) continue;
    const pad = clamp(asInt(m.pad) ?? 0, 0, 80);
    const ox = Number(raw.x) - pad;
    const oy = Number(raw.y) - pad;
    const ow = Number(raw.width) + pad * 2;
    const oh = Number(raw.height) + pad * 2;
    if (![ox, oy, ow, oh].every(Number.isFinite) || ow <= 0 || oh <= 0) {
      out.warnings.push(`mark ${m.n}: empty box`);
      continue;
    }
    if (ox + ow <= 0 || oy + oh <= 0 || ox >= vw || oy >= vh) {
      out.warnings.push(`mark ${m.n}: target is outside the viewport`);
      continue;
    }
    const x = clamp(ox, 0, vw - 1);
    const y = clamp(oy, 0, vh - 1);
    const width = clamp(ox + ow - x, 1, vw - x);
    const height = clamp(oy + oh - y, 1, vh - y);
    if (x !== ox || y !== oy || width !== ow || height !== oh) {
      out.warnings.push(`mark ${m.n}: target is partially outside the viewport (clamped)`);
    }

    const box = { x, y, width, height };
    const corner = ["tl", "tr", "bl", "br"].includes(m.badgeAt) ? m.badgeAt : "tl";
    const bx = corner === "tr" || corner === "br" ? x + width - BADGE_SIZE / 2 : x - BADGE_SIZE / 2;
    const by = corner === "bl" || corner === "br" ? y + height - BADGE_SIZE / 2 : y - BADGE_SIZE / 2;
    const badge = {
      x: clamp(bx, 0, vw - BADGE_SIZE),
      y: clamp(by, 0, vh - BADGE_SIZE),
      size: BADGE_SIZE,
    };

    let label = null;
    const text = String(m.label || "").trim();
    if (text) {
      const lw = clamp(estimateTextWidth(text, fs) + 20, 72, 320);
      const lh = Math.round(fs * 1.35 + 10);
      const candidates = [];
      const want = String(m.labelPos || "auto");
      const push = (side, lx, ly) => candidates.push({ side, x: lx, y: ly, width: lw, height: lh });
      const fits = {
        right: x + width + GAP + lw <= vw - 4 && y + height > 0,
        left: x - GAP - lw >= 4,
        bottom: y + height + GAP + lh <= vh - 4,
        top: y - GAP - lh >= 4,
      };
      const sides = want === "auto" ? ["right", "left", "bottom", "top"] : [want, ...["right", "left", "bottom", "top"].filter((s) => s !== want)];
      for (const side of sides) {
        if (!fits[side]) continue;
        if (side === "right") push(side, x + width + GAP, y + height / 2 - lh / 2);
        else if (side === "left") push(side, x - GAP - lw, y + height / 2 - lh / 2);
        else if (side === "bottom") push(side, x + width / 2 - lw / 2, y + height + GAP);
        else push(side, x + width / 2 - lw / 2, y - GAP - lh);
        break;
      }
      if (!candidates.length) push("right", x + width + GAP, y + height / 2 - lh / 2);
      const c = candidates[0];
      label = {
        x: clamp(c.x, 4, vw - lw - 4),
        y: clamp(c.y, 4, vh - lh - 4),
        width: lw,
        height: lh,
        side: c.side,
        text,
      };
    }

    const row = { ...m, box: { ...box, color: m.color }, badge, label };
    out.marks.push(row);
    boxes.push(box);
    if (label) labels.push({ x: label.x, y: label.y, width: label.width, height: label.height, n: m.n });
  }

  // overlap warnings: mark boxes, labels, and labels covering another box
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const inter = overlapArea(a, b);
      if (inter > 0.35 * Math.min(a.width * a.height, b.width * b.height)) {
        out.warnings.push(`marks ${out.marks[i].n} and ${out.marks[j].n} overlap`);
      }
    }
  }
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const a = labels[i], b = labels[j];
      if (overlapArea(a, b) > 0.2 * Math.min(a.width * a.height, b.width * b.height)) {
        out.warnings.push(`labels ${labels[i].n} and ${labels[j].n} overlap`);
      }
    }
    for (let j = 0; j < boxes.length; j++) {
      if (i === j) continue;
      if (overlapArea(labels[i], boxes[j]) > 0.3 * labels[i].width * labels[i].height) {
        out.warnings.push(`label ${labels[i].n} covers mark ${out.marks[j].n}`);
      }
    }
  }

  const obstacles = [...boxes, ...labels];

  if (legend?.enabled) {
    const items = out.marks.filter((m) => m.label);
    if (items.length) {
      const title = String(legend.title || "").trim();
      const textW = Math.max(
        ...items.map((m) => BADGE_SIZE + 7 + Math.min(280, estimateTextWidth(m.label.text, fs))),
        title ? estimateTextWidth(title, fs + 1) : 0,
      );
      const width = clamp(textW + 26, 150, 380);
      const itemH = Math.round(fs * 1.4 + 8);
      const height = 12 + (title ? Math.round((fs + 1) * 1.4) + 6 : 0) + items.length * itemH + 8;
      const { rect, clean } = placeCard({ width, height, preferred: legend.placement, obstacles, vw, vh });
      if (!clean) out.warnings.push("legend overlaps a mark; adjust placement or mark positions");
      out.legend = { ...rect, title, items };
      obstacles.push(rect);
    }
  }

  if (summary?.enabled && Array.isArray(summary.items) && summary.items.length) {
    const title = String(summary.title || "").trim();
    const textW = Math.max(
      ...summary.items.map((it) => 18 + 7 + Math.min(280, estimateTextWidth(it.text, fs))),
      title ? estimateTextWidth(title, fs + 1) : 0,
    );
    const width = clamp(textW + 26, 170, 400);
    const itemH = Math.round(fs * 1.4 + 8);
    const height = 12 + (title ? Math.round((fs + 1) * 1.4) + 6 : 0) + summary.items.length * itemH + 8;
    const preferred = summary.placement || legend?.placement || "top-right";
    const { rect, clean } = placeCard({ width, height, preferred, obstacles, vw, vh });
    if (!clean) out.warnings.push("summary overlaps a mark; adjust placement or mark positions");
    out.summary = { ...rect, title, items: summary.items };
  }

  return out;
}

// ── markup ─────────────────────────────────────────────────────────────────

const THEMES = {
  dark: {
    card: "rgba(12,15,24,.9)",
    border: "rgba(255,255,255,.16)",
    fg: "#eef2fb",
    sub: "#aab4ca",
    labelBg: "rgba(12,15,24,.92)",
    shadow: "0 10px 30px rgba(0,0,0,.5)",
  },
  light: {
    card: "rgba(255,255,255,.94)",
    border: "rgba(15,23,42,.14)",
    fg: "#0f172a",
    sub: "#475569",
    labelBg: "rgba(255,255,255,.95)",
    shadow: "0 10px 30px rgba(15,23,42,.2)",
  },
};

export function annotateTheme(style) {
  return style?.theme === "light" ? THEMES.light : THEMES.dark;
}

export function annotateCss(style) {
  const fs = clamp(asInt(style?.fontSize) ?? DEFAULT_FONT_SIZE, 10, 24);
  return `
[data-demo-annotate]{position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483639;
  font-family:system-ui,-apple-system,"Segoe UI","Noto Sans CJK SC","Microsoft YaHei",sans-serif;
  font-size:${fs}px;line-height:1.35;text-align:left}
[data-demo-annotate] .vs-ann-box{position:absolute;box-sizing:border-box;pointer-events:none}
[data-demo-annotate] .vs-ann-badge{position:absolute;box-sizing:border-box;display:flex;align-items:center;justify-content:center;
  height:${BADGE_SIZE}px;min-width:${BADGE_SIZE}px;padding:0 5px;border-radius:${BADGE_SIZE / 2}px;color:#fff;font-weight:700;
  font-size:12px;line-height:1;border:1.5px solid rgba(255,255,255,.88);box-shadow:0 1px 6px rgba(0,0,0,.5);
  text-shadow:0 1px 2px rgba(0,0,0,.35)}
[data-demo-annotate] .vs-ann-label{position:absolute;box-sizing:border-box;padding:4px 8px;border-radius:6px;
  font-size:${Math.max(10, fs - 1)}px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
[data-demo-annotate] .vs-ann-card{position:absolute;box-sizing:border-box;border-radius:10px;padding:10px 12px;
  backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
[data-demo-annotate] .vs-ann-title{font-size:${fs}px;font-weight:700;letter-spacing:.02em;margin-bottom:6px}
[data-demo-annotate] .vs-ann-item{display:flex;align-items:flex-start;gap:7px;margin-top:5px;font-size:${fs - 1}px;line-height:1.35}
[data-demo-annotate] .vs-ann-item:first-of-type{margin-top:0}
[data-demo-annotate] .vs-ann-dot{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;
  width:18px;height:18px;border-radius:9px;color:#fff;font-size:11px;font-weight:700;line-height:1}
[data-demo-annotate] .vs-ann-dot.vs-ann-square{width:10px;height:10px;border-radius:3px;margin:4px 4px 0}
[data-demo-annotate] .vs-ann-item-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
@keyframes vs-ann-in{from{opacity:0}to{opacity:1}}
[data-demo-annotate].vs-ann-enter{animation:vs-ann-in var(--vs-ann-fade,200ms) ease-out both}
`;
}

export function annotateMarkup(layout, style) {
  const theme = annotateTheme(style);
  const parts = [];
  for (const m of layout?.marks || []) {
    const color = m.color || ANNOTATE_LEVELS[m.level] || ANNOTATE_LEVELS.info;
    const boxStyle = [
      `left:${m.box.x}px`, `top:${m.box.y}px`, `width:${m.box.width}px`, `height:${m.box.height}px`,
      `border-color:${color}`, `border-width:${m.width}px`, `border-radius:${m.radius}px`,
      `border-style:${m.dashed ? "dashed" : "solid"}`,
      m.fill ? `background:${hexToRgba(color, 0.14)}` : "",
    ].filter(Boolean).join(";");
    parts.push(`<div class="vs-ann-box" style="${boxStyle}"></div>`);
    parts.push(`<div class="vs-ann-badge" style="left:${m.badge.x}px;top:${m.badge.y}px;background:${color}">${escapeHtml(m.n)}</div>`);
    if (m.label) {
      parts.push(`<div class="vs-ann-label" style="left:${m.label.x}px;top:${m.label.y}px;max-width:${m.label.width}px;background:${theme.labelBg};color:${theme.fg};border:1px solid ${hexToRgba(color, 0.55)};box-shadow:${theme.shadow}">${escapeHtml(m.label.text)}</div>`);
    }
  }
  if (layout?.legend) {
    const lg = layout.legend;
    const items = lg.items.map((m) => `<div class="vs-ann-item"><span class="vs-ann-dot" style="background:${m.color || ANNOTATE_LEVELS[m.level]}">${escapeHtml(m.n)}</span><span class="vs-ann-item-text">${escapeHtml(m.label.text)}</span></div>`).join("");
    parts.push(`<div class="vs-ann-card" style="left:${lg.x}px;top:${lg.y}px;width:${lg.width}px;height:${lg.height}px;background:${theme.card};border:1px solid ${theme.border};color:${theme.fg};box-shadow:${theme.shadow}">${lg.title ? `<div class="vs-ann-title">${escapeHtml(lg.title)}</div>` : ""}${items}</div>`);
  }
  if (layout?.summary) {
    const sm = layout.summary;
    const items = sm.items.map((it) => `<div class="vs-ann-item"><span class="vs-ann-dot vs-ann-square" style="background:${ANNOTATE_LEVELS[it.level] || ANNOTATE_LEVELS.info}"></span><span class="vs-ann-item-text">${escapeHtml(it.text)}</span></div>`).join("");
    parts.push(`<div class="vs-ann-card" style="left:${sm.x}px;top:${sm.y}px;width:${sm.width}px;height:${sm.height}px;background:${theme.card};border:1px solid ${theme.border};color:${theme.fg};box-shadow:${theme.shadow}">${sm.title ? `<div class="vs-ann-title">${escapeHtml(sm.title)}</div>` : ""}${items}</div>`);
  }
  return parts.join("");
}

/** Full transparent document for the desktop burn-in renderer. */
export function annotatePageHtml({ layout, style, width, height }) {
  const w = Math.max(2, Math.round(Number(width) || 1280));
  const h = Math.max(2, Math.round(Number(height) || 720));
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:${w}px;height:${h}px;background:transparent;overflow:hidden}
${annotateCss(style)}
</style></head><body><div data-demo-annotate>${annotateMarkup(layout, style)}</div></body></html>`;
}

// ── page-side injector ─────────────────────────────────────────────────────
// Self-contained by design: Playwright serializes the function source into the
// page, so it must not reference module-level constants.

export const ANNOTATE_FN = ({ html, css, ms, scrollX, scrollY, fadeMs }) => {
  document.querySelectorAll("[data-demo-annotate]").forEach((n) => n.remove());
  document.querySelectorAll("style[data-demo-annotate-style]").forEach((n) => n.remove());
  if (window.__demoAnnotateTimer) {
    clearTimeout(window.__demoAnnotateTimer);
    window.__demoAnnotateTimer = null;
  }
  const st = document.createElement("style");
  st.setAttribute("data-demo-annotate-style", "1");
  st.textContent = String(css || "");
  (document.head || document.documentElement).appendChild(st);
  const root = document.createElement("div");
  root.setAttribute("data-demo-annotate", "1");
  root.className = "vs-ann-enter";
  root.style.left = `${Number(scrollX) || 0}px`;
  root.style.top = `${Number(scrollY) || 0}px`;
  root.style.setProperty("--vs-ann-fade", `${Math.max(0, Number(fadeMs) || 200)}ms`);
  root.innerHTML = String(html || "");
  document.documentElement.appendChild(root);
  window.__demoAnnotateTimer = setTimeout(() => {
    root.remove();
    st.remove();
    window.__demoAnnotateTimer = null;
  }, Math.max(300, Number(ms) || 3000));
  return true;
};

/** Remove any live annotation layer (navigation/cleanup helper). */
export const CLEAR_ANNOTATE_FN = () => {
  document.querySelectorAll("[data-demo-annotate]").forEach((n) => n.remove());
  document.querySelectorAll("style[data-demo-annotate-style]").forEach((n) => n.remove());
  if (window.__demoAnnotateTimer) {
    clearTimeout(window.__demoAnnotateTimer);
    window.__demoAnnotateTimer = null;
  }
  return true;
};
