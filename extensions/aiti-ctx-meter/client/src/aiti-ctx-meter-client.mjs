/**
 * aiti-ctx-meter client (plain mjs, ctx.h + ctx hooks, no vite build step).
 *
 * Slot consumers (docs/aiti-ctx-meter-plan.md §6):
 *   - compactLead    desktop ring (left of the compact button)
 *   - modelInfoLead  small-screen ring (expanded composer row + InfoSheet model row)
 *
 * Red lines: no polling (percent arrives through host state events via extra);
 *            no emoji in the toolbar (the indicator is an inline SVG).
 */

// ── ctx capture (components only render after register injects these) ──
let h = null;
let ctxT = null;

// ── pure helpers (pinned by aiti-ctx-meter.test.mjs) ──

/** Radius of a size×size ring with the given stroke width (never negative). */
export function ringRadius(size, stroke) {
  return Math.max(0, (size - stroke) / 2);
}

/** Arc length of a ring (the strokeDasharray value). */
export function ringCircumference(radius) {
  return 2 * Math.PI * radius;
}

/** percent (0-100) → strokeDashoffset: 0 = full ring, circumference = empty. Non-numbers read as empty. */
export function ringDashOffset(percent, radius) {
  const circumference = ringCircumference(radius);
  if (typeof percent !== "number" || !Number.isFinite(percent)) return circumference;
  const p = Math.max(0, Math.min(100, percent));
  return circumference * (1 - p / 100);
}

/** Percent readout next to the ring: integer from 10%, one decimal below so a low usage stays readable. */
export function ringPercentLabel(percent) {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return "--";
  const p = Math.max(0, Math.min(100, percent));
  if (p === 0) return "0";
  if (p < 9.95) return p.toFixed(1);
  return String(Math.round(p));
}

/** Token count, compact: 999, 14.8k, 985k, 1M, 1.5M (same shape as the host's stats numbers). */
export function formatCompactTokens(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  const one = (v) => (v >= 100 ? String(Math.round(v)) : Number.isInteger(v) ? String(v) : v.toFixed(1));
  if (n >= 1e6) return one(n / 1e6) + "M";
  if (n >= 1e3) return one(n / 1e3) + "k";
  return String(Math.round(n));
}

/** Used/window (percent) readout, e.g. "14.8k/1M (1.5%)"; degrades to whatever the host reported. */
export function contextSummaryText(context) {
  if (!context) return "";
  const percent = typeof context.percent === "number" && Number.isFinite(context.percent)
    ? context.percent.toFixed(1) + "%"
    : "?%";
  const window = context.contextWindow > 0 ? formatCompactTokens(context.contextWindow) : "";
  const tokens = typeof context.tokens === "number" && context.tokens >= 0 ? formatCompactTokens(context.tokens) : "";
  if (tokens && window) return `${tokens}/${window} (${percent})`;
  if (window) return `${percent} / ${window}`;
  return percent;
}

/** Tokens left in the window; null when the host did not report both numbers. */
export function remainingTokens(context) {
  if (!context) return null;
  const { tokens, contextWindow } = context;
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return null;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  return Math.max(0, Math.round(contextWindow - tokens));
}

function tOr(tr, key, fallback) {
  const v = tr ? tr(key) : "";
  return v || fallback;
}

/** aria-label / fallback title: summary plus the compaction state. */
export function meterLabelText(context, compact, tr) {
  if (!context) return tOr(tr, "meter.none", "No context data yet (idle or external backend)");
  const parts = [contextSummaryText(context)];
  if (compact && compact.isCompacting) parts.push(tOr(tr, "meter.compacting", "Compacting…"));
  else if (compact && compact.compactQueued) parts.push(tOr(tr, "meter.queued", "Compaction queued"));
  return parts.join(" · ");
}

/** Keep the integer label on desktop; the small-screen slot drops it to save width (title keeps it). */
export function shouldShowPercentLabel(isMobile) {
  return !isMobile;
}

// ── breathing animation (critical tier; off under prefers-reduced-motion, matching the host) ──
const BREATHE_CSS =
  "@keyframes aiti-ctx-meter-breathe{from{opacity:1}to{opacity:.45}}" +
  "@media (prefers-reduced-motion:reduce){[data-aiti-ctx-breathe]{animation:none!important}}";
let styleInjected = false;
function ensureBreatheStyle() {
  if (styleInjected || typeof document === "undefined") return;
  styleInjected = true;
  const el = document.createElement("style");
  el.textContent = BREATHE_CSS;
  document.head.appendChild(el);
}

// ctx.t misses return the key text → tr() maps that to "" so the caller's fallback wins
function makeTr() {
  if (typeof ctxT !== "function") return () => "";
  return (k) => {
    const v = ctxT(k);
    return typeof v === "string" && v !== k ? v : "";
  };
}

const FALLBACK_URGENCY = { level: "calm", color: "var(--text-muted)", bg: "none", border: "var(--border)" };

// ── ring glyph (track at 25% opacity + progress arc, rotated so 0% starts at 12 o'clock) ──
// Stroke tracks the host icon family: composer-row icons are lucide-style 24-unit
// glyphs drawn at 15px (2 units → 1.25px effective), so the ring matches that weight
// instead of reading heavier than its neighbours.
const RING_STROKE = 2;
const ringStrokeFor = (size) => (size * RING_STROKE) / 24;

function RingGlyph({ percent, color, size }) {
  const stroke = ringStrokeFor(size);
  const radius = ringRadius(size, stroke);
  const circumference = ringCircumference(radius);
  const center = size / 2;
  const hasArc = typeof percent === "number" && Number.isFinite(percent) && percent > 0;
  return h("svg", {
    width: size,
    height: size,
    viewBox: `0 0 ${size} ${size}`,
    "aria-hidden": "true",
    style: { flexShrink: 0, transform: "rotate(-90deg)" },
  },
    h("circle", {
      cx: center, cy: center, r: radius,
      fill: "none", stroke: "currentColor", strokeWidth: stroke, opacity: 0.25,
    }),
    hasArc ? h("circle", {
      cx: center, cy: center, r: radius,
      fill: "none", stroke: color, strokeWidth: stroke,
      strokeLinecap: "round",
      strokeDasharray: circumference,
      strokeDashoffset: ringDashOffset(percent, radius),
      style: { transition: "stroke-dashoffset 0.3s ease" },
    }) : null,
  );
}

// ── hover card (portal: the composer clips its own overflow) ──
const TOOLTIP_WIDTH = 248;
const TOOLTIP_GAP = 8;
/** Below this viewport y there is no room above the button, so the card flips under it. */
const TOOLTIP_FLIP_Y = 140;

function tooltipPosition(rect) {
  const vw = (typeof document !== "undefined" && document.documentElement.clientWidth) || 0;
  const left = Math.max(TOOLTIP_GAP, Math.min(rect.right - TOOLTIP_WIDTH, vw - TOOLTIP_WIDTH - TOOLTIP_GAP));
  const above = rect.top > TOOLTIP_FLIP_Y;
  return { left, top: above ? rect.top - TOOLTIP_GAP : rect.bottom + TOOLTIP_GAP, above };
}

function MeterTooltip({ pos, context, compact, clickable, tr }) {
  if (!pos) return null;
  const summary = contextSummaryText(context);
  const remaining = remainingTokens(context);
  const rowStyle = { display: "flex", justifyContent: "space-between", gap: 12, marginTop: 4, color: "var(--text-muted)" };
  const card = h("div", {
    role: "tooltip",
    style: {
      position: "fixed",
      left: pos.left,
      top: pos.top,
      transform: pos.above ? "translateY(-100%)" : undefined,
      width: TOOLTIP_WIDTH,
      boxSizing: "border-box",
      padding: "10px 12px",
      background: "var(--bg, #fff)",
      color: "var(--text)",
      border: "1px solid var(--border)",
      borderRadius: 10,
      boxShadow: "0 8px 24px rgba(0,0,0,0.16)",
      fontSize: 12,
      lineHeight: 1.5,
      whiteSpace: "normal",
      zIndex: 2147483000,
      pointerEvents: "none",
    },
  },
    h("div", { style: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 } },
      h("span", { style: { fontWeight: 600 } }, tOr(tr, "meter.title", "Context")),
      summary ? h("span", { style: { color: "var(--text-muted)", fontVariantNumeric: "tabular-nums" } }, summary) : null,
    ),
    !context ? h("div", { style: { marginTop: 4, color: "var(--text-muted)" } }, tOr(tr, "meter.none", "No context data yet (idle or external backend)")) : null,
    remaining !== null ? h("div", { style: rowStyle },
      h("span", null, tOr(tr, "meter.remaining", "Remaining")),
      h("span", { style: { fontVariantNumeric: "tabular-nums" } }, formatCompactTokens(remaining)),
    ) : null,
    compact && (compact.isCompacting || compact.compactQueued) ? h("div", {
      style: { marginTop: 4, color: compact.isCompacting ? "var(--danger)" : "var(--warning)" },
    }, compact.isCompacting
      ? tOr(tr, "meter.compacting", "Compacting…")
      : tOr(tr, "meter.queued", "Compaction queued")) : null,
    clickable ? h("div", {
      style: { marginTop: 6, color: "var(--text-dim)", fontSize: 11 },
    }, tOr(tr, "meter.openStats", "Click for session stats")) : null,
  );
  const portal = meterExtCtx && meterExtCtx.createPortal;
  return portal && typeof document !== "undefined" ? portal(card, document.body) : card;
}

// ── ring button (compactLead / modelInfoLead share it) ──
/** Extension ctx captured at register time (services, hooks, portal). */
let meterExtCtx = null;

function resolveOpenSessionInfo(rp) {
  if (typeof rp?.openSessionInfo === "function") return rp.openSessionInfo;
  try {
    const getSvc = meterExtCtx?.getExtService;
    const svc = getSvc ? getSvc("pi-web.composer") : null;
    const fn = svc?.get ? svc.get("openSessionInfo") : null;
    if (typeof fn === "function") return fn;
  } catch { /* service absent or not ready — the ring just stays non-clickable */ }
  return undefined;
}

function MeterBar(props) {
  ensureBreatheStyle();
  const { context, compact, isMobile } = props || {};
  const openSessionInfo = resolveOpenSessionInfo(props);
  const has = !!context;
  const percent = has ? context.percent : null;
  const urg = (has && context.urgency) || FALLBACK_URGENCY;
  const breathe = has && urg.level === "critical" && !(compact && compact.isCompacting) && !(compact && compact.compactQueued);
  const clickable = has && typeof openSessionInfo === "function";
  const tr = makeTr();
  const label = meterLabelText(context, compact, tr);
  const showLabel = shouldShowPercentLabel(isMobile);
  const [tipPos, setTipPos] = meterExtCtx.useState(null);

  const showTip = (el) => {
    if (!el || typeof el.getBoundingClientRect !== "function") return;
    setTipPos(tooltipPosition(el.getBoundingClientRect()));
  };
  const hideTip = () => setTipPos(null);

  return h("button", {
    type: "button",
    "aria-label": label,
    "data-aiti-ctx-breathe": breathe ? "1" : undefined,
    "data-aiti-ctx-meter": "1",
    onClick: clickable ? () => { hideTip(); openSessionInfo(); } : undefined,
    onMouseEnter: (e) => {
      if (clickable) e.currentTarget.style.background = "var(--bg-hover, rgba(128,128,128,0.12))";
      showTip(e.currentTarget);
    },
    onMouseLeave: (e) => {
      e.currentTarget.style.background = "none";
      hideTip();
    },
    onFocus: (e) => showTip(e.currentTarget),
    onBlur: hideTip,
    style: {
      display: "inline-flex",
      alignItems: "center",
      gap: showLabel ? 4 : 0,
      height: 28,
      minWidth: 28,
      justifyContent: "center",
      padding: isMobile ? "0 3px" : "0 5px",
      background: "none",
      border: "none",
      borderRadius: 9,
      cursor: clickable ? "pointer" : "default",
      color: urg.color,
      fontSize: 12,
      whiteSpace: "nowrap",
      animation: breathe ? "aiti-ctx-meter-breathe 1.2s ease-in-out infinite alternate" : undefined,
      touchAction: "manipulation",
    },
  },
    h(RingGlyph, { percent, color: urg.color, size: isMobile ? 14 : 15 }),
    showLabel ? h("span", { style: { whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" } }, ringPercentLabel(percent)) : null,
    h(MeterTooltip, { pos: tipPos, context, compact, clickable, tr }),
  );
}

export default function register(ctx) {
  h = ctx.h;
  ctxT = ctx.t;
  meterExtCtx = ctx; // MeterBar reads hooks / services / portal from it

  const disposes = [];
  const safeRegister = (slot, items) => {
    try {
      const d = ctx.registerItems(slot, items);
      if (typeof d === "function") disposes.push(d);
    } catch (e) {
      // Older host without the slot (e.g. modelInfoLead) → degrade to hidden instead of a white screen
      console.warn(`[aiti-ctx-meter] registerItems(${slot}) failed:`, (e && e.message) || e);
    }
  };
  // Desktop ring: left of the compact button (compactLead)
  safeRegister("compactLead", [{ id: "ctx-meter", render: MeterBar }]);
  // Small-screen ring: expanded composer row + InfoSheet model row (modelInfoLead renders in both)
  safeRegister("modelInfoLead", [{ id: "ctx-meter", render: MeterBar }]);
  return () => {
    for (const d of disposes) {
      try { d(); } catch { /* ignore */ }
    }
  };
}
