/**
 * aiti-cmd-log · client app (JSX + TS, vite lib build).
 *
 * Two faces on the ext-float-dock system:
 *   - dock face: sidebarBlockItem → DockBody section chrome (left sidebar /
 *     right panel / float, user-movable via the ⇱/⋮ zone menus), rendering the
 *     session → command list → full-output browser;
 *   - follow window: dialogs slot with a data-ext-float panel (aiti-float adds
 *     maximize + small-screen fullscreen; drag/resize/geometry persistence are
 *     host-side). Opened through the aiti-cmd-log.openFullLog client service —
 *     aiti-cmd's running rows carry the open button only when this service
 *     exists (no extension, no button). Never auto-opens.
 */
import { useState, useEffect, useLayoutEffect, useRef, useMemo, apiUrl, appendComposerText, getExtService, sessionSnapshot, subscribeSession, t as trRaw } from "./host-shim";
import {
  declareDockZones, isSidebarDockState, onPresentChange, present, presentState, readBlockDismissed,
  seedDockDefault, sidebarZoneOf, usePresent, writeBlockCollapsed,
} from "@aiti-ai/ext-shared/ext-float-dock";
import { buildLogAtText, fileLineOf, rowAtOffset, rowRange } from "./log-smart";
import { estimateActionVisible } from "./estimate-visible";
import { ANSI_COLOR_NAMES, ansiRuns, ansiRunStyle, incompleteEscapeTail, stripAnsi } from "./ansi";

export const CL_KEY = "aiti-cmd-log:panel";
export const CL_ZONE = sidebarZoneOf(CL_KEY);
const DOCK_STACK_SERVICE = "aiti-float.dockstack";

export function tr(key: string, fallback?: string): string {
  const v = trRaw(key);
  return v && v !== key ? v : fallback || key;
}

// ---------- module-level window store (the follow window's open state) ----------
/** Follow view dock key: the same view as the floating window, docked in the right panel. */
export const FL_KEY = "aiti-cmd-log:fulllog";
export const FL_ZONE = "right-panel";

interface WinState { open: boolean; cmdId: string | null; title: string; sessionId: string | null; docked: boolean }
const winState: WinState = { open: false, cmdId: null, title: "", sessionId: null, docked: false };
const winListeners = new Set<() => void>();
function winNotify(): void {
  for (const fn of winListeners) { try { fn(); } catch { /* one bad listener must not break the rest */ } }
}
// The present-state machine (aiti-float) may load after this bundle: subscribe on
// the first follow-window use, never at register time, or the callback would be
// stranded on the fallback layer that the real API later replaces.
let presentSyncBound = false;
export function bindPresentSync(): void {
  if (presentSyncBound) return;
  presentSyncBound = true;
  try {
    onPresentChange((detail) => { if (detail.key === FL_KEY) winSyncDocked(String(detail.state)); });
  } catch { presentSyncBound = false; }
}

export function winOpen(payload: { cmdId?: unknown; title?: unknown; sessionId?: unknown }): void {
  bindPresentSync();
  // A docked follow whose tab was closed by the host: go back to the float
  // instead of opening into a tab that no longer exists.
  if (winState.docked) {
    let st = "closed";
    try { st = presentState(FL_KEY); } catch { /* ignore */ }
    if (st !== `docked:${FL_ZONE}`) winState.docked = false;
  }
  winState.open = true;
  winState.cmdId = payload?.cmdId ? String(payload.cmdId) : null;
  winState.title = payload?.title ? String(payload.title) : "";
  winState.sessionId = payload?.sessionId ? String(payload.sessionId) : null;
  winNotify();
}
function winClose(): void {
  if (!winState.open) return;
  winState.open = false;
  winState.docked = false;
  winNotify();
}
/** Dock the follow view into the right panel (float titlebar button). */
export function winDock(): void {
  bindPresentSync();
  try { present(FL_KEY, `dock:${FL_ZONE}`); } catch { /* ignore */ }
  winState.open = true;
  winState.docked = true;
  winNotify();
}
/** Bring the follow view back to a floating window (docked face button). */
export function winFloat(): void {
  try { present(FL_KEY, "float"); } catch { /* ignore */ }
  winState.docked = false;
  winNotify();
}

/** Present-state sync: the host moved or closed the docked follow tab. */
export function winSyncDocked(state: string): void {
  if (state === "closed") {
    if (!winState.open && !winState.docked) return;
    winState.open = false;
    winState.docked = false;
  } else if (state === "floating") {
    if (!winState.docked) return;
    winState.docked = false;
  } else if (state === `docked:${FL_ZONE}`) {
    return;
  } else {
    return;
  }
  winNotify();
}

// ---------- duration estimate window (opened via the openTiming service) ----------
/** One shot of the estimate window: the chat card's running long command. */
export interface TimingOpenPayload {
  cmdId?: unknown;
  command?: unknown;
  cwd?: unknown;
  /** Chat session owning the run (end detection watches its index line). */
  sessionId?: unknown;
  /** Wall-clock start of the run (the host converts its performance clock). */
  startedAt?: unknown;
  /** Final duration when the command already settled. */
  durationMs?: unknown;
  settled?: unknown;
}

const timingState = {
  open: false,
  cmdId: null as string | null,
  command: "",
  cwd: null as string | null,
  sessionId: null as string | null,
  startedAt: null as number | null,
  durationMs: null as number | null,
  settled: false,
};
const timingListeners = new Set<() => void>();
function timingNotify(): void {
  for (const fn of timingListeners) { try { fn(); } catch { /* one bad listener must not break the rest */ } }
}

export function timingOpen(payload: TimingOpenPayload): void {
  timingState.open = true;
  timingState.cmdId = payload?.cmdId ? String(payload.cmdId) : null;
  timingState.command = typeof payload?.command === "string" ? payload.command : "";
  timingState.cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : null;
  timingState.sessionId = typeof payload?.sessionId === "string" && payload.sessionId ? payload.sessionId : null;
  timingState.startedAt = typeof payload?.startedAt === "number" && Number.isFinite(payload.startedAt) ? payload.startedAt : null;
  timingState.durationMs = typeof payload?.durationMs === "number" && Number.isFinite(payload.durationMs) ? payload.durationMs : null;
  timingState.settled = Boolean(payload?.settled);
  timingNotify();
}

export function timingClose(): void {
  if (!timingState.open) return;
  timingState.open = false;
  timingNotify();
}

// ---------- formatting helpers ----------
function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
function fmtTime(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Compact duration: 45s · 2m 10s · 1h 5m. */
function fmtMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  if (m) return s ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

/** Local wall clock of an epoch timestamp. */
function fmtClock(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(apiUrl(url), { cache: "no-store" });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
  return body;
}

async function postJson(url: string, payload: unknown): Promise<any> {
  const res = await fetch(apiUrl(url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
  return body;
}

// ---------- aiti-msg-smart popover adapter (log lines / selections) ----------
// The log pre is an extension surface, not a chat message, so msg-smart's own
// delegation ignores it. We feed the same popover engine through its public
// client service instead (the aiti-editor preview does the same). Absent or
// disabled msg-smart → the service is undefined and the log stays plain text.
const MSG_SMART_POPOVER = "aiti-msg-smart.popover";
interface MsgSmartPopover { open(info: Record<string, unknown>): void; close(): void; toDom(node: unknown): Node | null }
function msgSmartPopover(): MsgSmartPopover | undefined {
  const svc = getExtService<MsgSmartPopover>(MSG_SMART_POPOVER);
  return svc && typeof svc.open === "function" ? svc : undefined;
}
function nonCollapsedSelection(): boolean {
  try {
    const sel = window.getSelection();
    return !!(sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().trim());
  } catch { return false; }
}
/** Caret range under a point (Chrome's caretRangeFromPoint, Firefox's caretPositionFromPoint). */
function caretRangeAt(doc: Document, x: number, y: number): Range | null {
  try {
    const anyDoc = doc as any;
    if (typeof anyDoc.caretRangeFromPoint === "function") return anyDoc.caretRangeFromPoint(x, y);
    const pos = typeof anyDoc.caretPositionFromPoint === "function" ? anyDoc.caretPositionFromPoint(x, y) : null;
    if (!pos) return null;
    const r = doc.createRange();
    r.setStart(pos.offsetNode, pos.offset);
    r.collapse(true);
    return r;
  } catch { return null; }
}
function lineMetrics(el: HTMLElement): { lineH: number; padTop: number } {
  const cs = getComputedStyle(el);
  const fs = parseFloat(cs.fontSize) || 12;
  return { lineH: Math.max(1, parseFloat(cs.lineHeight) || Math.round(fs * 1.5)), padTop: parseFloat(cs.paddingTop) || 0 };
}
/**
 * Row and character offset under a point: caret-based, so wrapped lines keep
 * logical rows right; pixel row as a fallback when the caret API fails.
 */
function clickedLineInfo(pre: HTMLElement, clientX: number, clientY: number): { row: number; offset: number } {
  const range = caretRangeAt(document, clientX, clientY);
  if (range && range.startContainer) {
    const node = range.startContainer;
    if (node === pre || pre.contains(node)) {
      const offset = charOffsetWithin(pre, node, range.startOffset);
      if (offset >= 0) return { row: rowAtOffset(pre.textContent || "", offset), offset };
    }
  }
  const rect = pre.getBoundingClientRect();
  const { lineH, padTop } = lineMetrics(pre);
  return { row: Math.floor((clientY - rect.top - padTop) / lineH), offset: -1 };
}
/** Absolute character offset of (node, offset) inside root, across text nodes. */
function charOffsetWithin(root: Node, node: Node, offset: number): number {
  if (node === root) {
    let total = 0;
    const kids = root.childNodes;
    for (let i = 0; i < offset && i < kids.length; i++) total += (kids[i].textContent || "").length;
    return total;
  }
  if (node.nodeType !== 3) return -1;
  let total = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === node) return total + offset;
    total += (n.textContent || "").length;
  }
  return -1;
}
/** Absolute character offset of a range boundary inside an element. */
function charOffsetInElement(el: HTMLElement, node: Node, offset: number): number {
  try {
    const r = document.createRange();
    r.setStart(el, 0);
    r.setEnd(node, offset);
    return r.toString().length;
  } catch { return -1; }
}
/** The selection's range when it lies inside the element (else null). */
function selectionInside(el: HTMLElement): Range | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const root = node.nodeType === 3 ? node.parentElement : (node as Element);
  if (!root || !(root === el || el.contains(root))) return null;
  if (root.closest && root.closest("[data-msg-smart-card]")) return null;
  return range;
}

/**
 * ANSI log text as styled runs. Spans keep <pre>.textContent equal to the plain
 * text (minus control sequences), so row/offset mapping, selection and the
 * smart-card adapters keep working unchanged.
 */
const ANSI_RENDER_MAX = 512 * 1024;
function AnsiText({ text }: { text: string }) {
  const runs = useMemo(() => (text.length > ANSI_RENDER_MAX ? null : ansiRuns(text)), [text]);
  if (!runs) return <>{stripAnsi(text)}</>;
  return <>{runs.map((r, i) => (r.style ? <span key={i} style={ansiRunStyle(r.style)}>{r.text}</span> : r.text))}</>;
}

// ---------- scoped stylesheet (hover states inline styles can't express) ----------
const STYLE_ID = "aiti-cmd-log-css";
// ANSI base-16 palette, matching the host terminal theme (lib/terminal-theme.ts):
// dark values on the dark app themes, light values under html:not(.dark).
const ANSI_PALETTE_DARK = ["#1d222b", "#f87171", "#4ade80", "#facc15", "#60a5fa", "#c084fc", "#22d3ee", "#e5e7eb", "#6b7280", "#fca5a5", "#86efac", "#fde047", "#93c5fd", "#d8b4fe", "#67e8f9", "#ffffff"];
const ANSI_PALETTE_LIGHT = ["#24292f", "#cf222e", "#116329", "#7d4e00", "#0969da", "#8250df", "#1b7c83", "#6e7781", "#57606a", "#a40e26", "#1a7f37", "#633c01", "#218bff", "#a475f9", "#3192aa", "#8c959f"];
const ansiVars = (values: string[]) => ANSI_COLOR_NAMES.map((name, i) => `--cmdlog-ansi-${name}:${values[i]}`).join(";");
function ensureCss(): void {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const el = document.createElement("style");
  el.id = STYLE_ID;
  el.textContent = [
    ".cmdlog-row { transition: background 120ms ease, border-color 120ms ease; }",
    ".cmdlog-row:hover { background: var(--bg-hover, rgba(128,128,128,0.12)); }",
    ".cmdlog-row.cmdlog-open { border-color: var(--accent, #4c8dd8); }",
    ".cmdlog-btn { transition: border-color 120ms ease, color 120ms ease; }",
    ".cmdlog-btn:hover { border-color: var(--accent, #4c8dd8); color: var(--accent, #4c8dd8); }",
    ".cmdlog-select:focus { outline: none; border-color: var(--accent, #4c8dd8); }",
    ".cmdlog-clear:hover { color: var(--accent, #4c8dd8); }",
    ".cmdlog-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; }",
    `:root{${ansiVars(ANSI_PALETTE_DARK)};--cmdlog-ansi-fg:#d7dce5;--cmdlog-ansi-bg:#111318}`,
    `html:not(.dark){${ansiVars(ANSI_PALETTE_LIGHT)};--cmdlog-ansi-fg:#24292f;--cmdlog-ansi-bg:#fbfbfc}`,
  ].join("\n");
  document.head.appendChild(el);
}

// ---------- shared style tokens ----------
const S: Record<string, any> = {
  row: { display: "flex", alignItems: "center", gap: 6, minHeight: 24 },
  headLabel: { fontSize: 11, fontWeight: 600, color: "var(--text-muted, inherit)", textTransform: "uppercase", letterSpacing: "0.4px", flexShrink: 0 },
  select: { flex: 1, minWidth: 0, background: "var(--bg-input, transparent)", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 4, padding: "3px 6px", fontSize: 12, fontFamily: "var(--font-mono, monospace)" },
  list: { flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 },
  acWrap: { position: "relative", flex: 1, minWidth: 0 },
  acInput: { width: "100%", boxSizing: "border-box", background: "var(--bg-input, transparent)", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 4, padding: "3px 6px", fontSize: 12, fontFamily: "var(--font-mono, monospace)" },
  acDrop: { position: "absolute", left: 0, right: 0, top: "calc(100% + 4px)", zIndex: 20, background: "var(--bg-panel, var(--bg, #fff))", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 8, boxShadow: "0 10px 28px rgba(0,0,0,0.25)", maxHeight: 264, overflowY: "auto", padding: 4 },
  acItem: (hl: boolean): Record<string, unknown> => ({ padding: "7px 9px", cursor: "pointer", borderRadius: 5, display: "flex", flexDirection: "column", gap: 2, background: hl ? "color-mix(in srgb, var(--accent, #4c8dd8) 14%, transparent)" : "transparent", borderLeft: "2px solid " + (hl ? "var(--accent, #4c8dd8)" : "transparent") }),
  acName: { fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  acId: { fontSize: 10.5, opacity: 0.55, fontFamily: "var(--font-mono, monospace)" },
  acEmpty: { padding: "8px 10px", fontSize: 11, opacity: 0.6 },
  clear: { position: "absolute", right: 4, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", color: "var(--text-muted, inherit)", cursor: "pointer", fontSize: 11, lineHeight: 1, padding: "0 3px" },
  item: (open: boolean): Record<string, unknown> => ({ display: "flex", flexDirection: "column", gap: 3, padding: "6px 8px", borderRadius: 6, cursor: "pointer", border: "1px solid " + (open ? "var(--accent, #4c8dd8)" : "var(--border, rgba(128,128,128,0.18))"), background: open ? "var(--bg-hover, rgba(128,128,128,0.10))" : "transparent" }),
  cmdRow: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
  cmd: { fontFamily: "var(--font-mono, monospace)", fontSize: 12, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", flex: 1, minWidth: 0 },
  meta: { display: "flex", gap: 6, alignItems: "center", opacity: 0.7, fontSize: 10.5, flexWrap: "wrap" },
  badge: { borderRadius: 3, padding: "0 4px", border: "1px solid currentColor", fontSize: 10 },
  ok: { color: "var(--green, #46a758)" } as Record<string, unknown>,
  err: { color: "var(--red, #e5484d)" } as Record<string, unknown>,
  dim: { opacity: 0.6, fontSize: 11 },
  pre: { margin: 0, fontFamily: "var(--font-mono, monospace)", fontSize: 11.5, whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: 280, overflowY: "auto", background: "var(--bg-code, rgba(128,128,128,0.08))", padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border, rgba(128,128,128,0.12))" },
  segWrap: { display: "flex", flexDirection: "column", gap: 6 },
  segHead: { display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, opacity: 0.85, margin: "0 0 2px" },
  segPath: { fontFamily: "var(--font-mono, monospace)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  tabs: { display: "flex", gap: 4, overflowX: "auto", paddingBottom: 2 },
  tab: { background: "none", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 4, padding: "1px 7px", fontSize: 11, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis" },
  tabActive: { borderColor: "var(--accent, #4c8dd8)", color: "var(--accent, #4c8dd8)", fontWeight: 600 },
  btn: { background: "none", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 4, padding: "1px 7px", fontSize: 11, cursor: "pointer", fontFamily: "inherit" },
  winMask: { position: "fixed", inset: 0, zIndex: 330, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 },
  winPanel: { width: "860px", maxWidth: "96vw", height: "82vh", maxHeight: "88vh", display: "flex", flexDirection: "column", borderRadius: 12, background: "var(--bg-panel)", border: "1px solid var(--border)", color: "var(--text)", fontFamily: "inherit", boxShadow: "0 20px 60px rgba(0,0,0,0.35)", overflow: "hidden" },
  winTitlebar: { display: "flex", alignItems: "center", gap: 8, padding: "4px 10px", borderBottom: "1px solid var(--border)", flexShrink: 0, minHeight: 30 },
  winTitle: { fontSize: 13, fontWeight: 700, flexShrink: 0 },
  winSubtitle: { fontSize: 12, color: "var(--text-muted)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono, monospace)" },
  winBody: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 6, padding: "6px 10px 10px", overflow: "hidden" },
  winHeader: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flexShrink: 0, fontSize: 12 },
  winPre: { flex: 1, minHeight: 0, margin: 0, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", background: "var(--bg-code, rgba(128,128,128,0.08))", padding: 8, borderRadius: 6, fontSize: 12, fontFamily: "var(--font-mono, monospace)" },
  logScroll: { flex: 1, minWidth: 0, overflow: "auto", background: "var(--bg-code, rgba(128,128,128,0.08))", borderRadius: 6 },
  winBlock: { margin: 0, padding: "0 8px", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12, fontFamily: "var(--font-mono, monospace)" },
  jumpWrap: { position: "absolute", right: 10, bottom: 10, display: "flex", gap: 6, alignItems: "center" },
  jumpBtn: { background: "color-mix(in srgb, var(--bg-panel, #1e1e1e) 82%, transparent)", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 999, padding: "3px 10px", fontSize: 11, cursor: "pointer", fontFamily: "inherit", backdropFilter: "blur(4px)", boxShadow: "0 2px 8px rgba(0,0,0,0.25)" },
  settingsCard: { border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 8, padding: 8, display: "flex", flexDirection: "column", gap: 6, background: "var(--bg-hover, rgba(128,128,128,0.06))" },
  captureGroup: { fontSize: 10.5, fontWeight: 700, opacity: 0.7, marginTop: 2 },
  captureList: { display: "flex", flexWrap: "wrap", gap: 4 },
  captureItem: { display: "inline-flex", alignItems: "center", gap: 3, fontSize: 11, border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 4, padding: "0 5px" },
  captureTag: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, border: "1px solid var(--accent, #4c8dd8)", color: "var(--accent, #4c8dd8)", borderRadius: 4, padding: "0 5px" },
  timingHero: { display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", fontSize: 12 },
  timingBig: { fontSize: 20, fontWeight: 800, fontVariantNumeric: "tabular-nums", lineHeight: 1.1 },
  timingGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 5 },
  statCell: { border: "1px solid var(--border, rgba(128,128,128,0.22))", borderRadius: 6, padding: "4px 7px", display: "flex", flexDirection: "column", gap: 1, background: "var(--bg-hover, rgba(128,128,128,0.06))", minWidth: 0 },
  statLabel: { fontSize: 10, opacity: 0.62, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  statValue: { fontSize: 13, fontWeight: 700, fontVariantNumeric: "tabular-nums" },
  recentRow: { display: "flex", gap: 8, alignItems: "center", fontSize: 11, padding: "2px 0", borderBottom: "1px solid var(--border, rgba(128,128,128,0.16))", minWidth: 0 },
};

/** Circular-arrow refresh icon (line style, matches the other inline icons). */
function RefreshIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  );
}

// ---------- inline output (dock panel) ----------
/** Fold window segments into one entry per file, keeping first-appearance order. */
function groupSegments(segments: any[]) {
  const out: { path: string; bytes: number; content: string; start: number; source?: string }[] = [];
  for (const s of segments) {
    const found = out.find((f) => f.path === s.path);
    if (found) {
      found.content += String(s.content ?? "");
      found.bytes = typeof s.bytes === "number" ? s.bytes : found.bytes;
    } else {
      out.push({ path: String(s.path ?? ""), bytes: Number(s.bytes ?? 0), content: String(s.content ?? ""), start: Number(s.start ?? 0), source: typeof s.source === "string" ? s.source : undefined });
    }
  }
  return out;
}

function OutputView(props: { session: string; toolCallId: string; onClose: () => void }) {
  const [data, setData] = useState<any>(null);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (offset: number) => {
    setBusy(true);
    getJson(`/api/extensions/aiti-cmd-log/output?session=${encodeURIComponent(props.session)}&toolCallId=${encodeURIComponent(props.toolCallId)}&offset=${offset || 0}`)
      .then((d) => setData((prev: any) => (prev && offset > 0
        ? { ...d, content: prev.content + d.content, segments: [...(prev.segments ?? []), ...(d.segments ?? [])] }
        : d)))
      .catch((e) => setError(String((e && e.message) || e)))
      .finally(() => setBusy(false));
  };

  useEffect(() => { setActive(0); load(0); }, [props.session, props.toolCallId]);

  const sourceLabel = data ? (data.source === "tee" ? tr("cl.full.sourceLive") : data.source === "redirect" ? "" : data.source === "preview" ? tr("cl.full.sourceMemory") : tr("cl.full.sourceIndex")) : "";
  const files = groupSegments(Array.isArray(data?.segments) ? data.segments : []);
  const current = files.length ? files[Math.min(active, files.length - 1)] : null;
  return (
    <div style={{ ...S.row, borderTop: "1px solid var(--border, rgba(128,128,128,0.2))", marginTop: 3, paddingTop: 4, flexDirection: "column", alignItems: "stretch", gap: 4, cursor: "default" }} onClick={(e: any) => e.stopPropagation()}>
      <div style={S.row}>
        <span style={{ fontWeight: 600, flex: 1, fontSize: 11 }}>{tr("cl.output", "Output")}</span>
        {data ? <span style={S.dim}>{`${sourceLabel} · ${fmtBytes(data.total)}`}</span> : null}
        <button className="cmdlog-btn" style={S.btn} onClick={() => load(0)} title={tr("cl.refresh", "Refresh")} aria-label={tr("cl.refresh", "Refresh")}>{busy ? "…" : <RefreshIcon />}</button>
        <a className="cmdlog-btn" href={apiUrl(`/api/extensions/aiti-cmd-log/download?session=${encodeURIComponent(props.session)}&toolCallId=${encodeURIComponent(props.toolCallId)}`)}
          download="" title={tr("cl.full.download", "Download")} style={{ ...S.btn, textDecoration: "none" }}>⤓</a>
        <button className="cmdlog-btn" style={S.btn} onClick={props.onClose}>✕</button>
      </div>
      {error ? <div style={S.err}>{error}</div> : null}
      {data ? (files.length
        ? <div style={S.segWrap}>
            {files.length > 1
              ? <div style={S.tabs}>
                  {files.map((f, i) => (
                    <button key={`${f.path}-${i}`} className="cmdlog-btn" title={f.path}
                      style={{ ...S.tab, ...(i === Math.min(active, files.length - 1) ? S.tabActive : {}) }}
                      onClick={() => setActive(i)}>{`#${i} ${(f.source || f.path).split(/[\\/]/).pop()}`}</button>
                  ))}
                </div>
              : null}
            {current
              ? <div>
                  <div style={S.segHead}>
                    <span style={S.badge}>#{Math.min(active, files.length - 1)}</span>
                    <span style={S.segPath} title={current.path}>{current.source || current.path}</span>
                    <span>{fmtBytes(current.bytes)}{current.start ? ` · from ${current.start}` : ""}</span>
                  </div>
                  <pre key={Math.min(active, files.length - 1)} style={S.pre}><AnsiText text={current.content || ""} /></pre>
                </div>
              : null}
          </div>
        : <pre style={S.pre}><AnsiText text={data.content || ""} /></pre>)
        : <div style={S.dim}>{tr("cl.loading", "Loading…")}</div>}
      {data && data.nextOffset != null
        ? <button className="cmdlog-btn" style={{ ...S.btn, alignSelf: "flex-start" }} disabled={busy} onClick={() => load(data.nextOffset)}>{busy ? "…" : tr("cl.loadMore", "Load more")}</button>
        : null}
    </div>
  );
}

// ---------- session picker (type-to-match autocomplete over name/id) ----------
function sessionLabel(s: { id: string; name?: string }): string {
  return s.name || s.id.slice(0, 8);
}
function SessionPicker(props: {
  sessions: { id: string; name?: string; commands?: number; lastTs?: string }[];
  value: string;
  onPick: (id: string) => void;
  onRefresh: () => void;
  onSettings: () => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [hl, setHl] = useState(0);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const selected = props.sessions.find((s) => s.id === props.value);
  const q = query.trim().toLowerCase();
  const matches = q
    ? props.sessions.filter((s) => (s.name || "").toLowerCase().includes(q) || s.id.toLowerCase().includes(q))
    : props.sessions;
  const label = query || (selected ? sessionLabel(selected) : "");

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const pick = (id: string) => {
    setQuery("");
    setOpen(false);
    props.onPick(id);
  };
  const commitHl = () => {
    const s = matches[hl];
    if (s) pick(s.id);
    else setOpen(false);
  };

  return (
    <div style={S.row}>
      <span style={S.headLabel}>{tr("cl.session", "Session")}</span>
      <div ref={boxRef} style={S.acWrap}>
        <input
          ref={inputRef}
          className="cmdlog-select"
          style={{ ...S.acInput, paddingRight: query ? 22 : 6 }}
          value={label}
          placeholder={tr("cl.sessionPlaceholder", "Search sessions (name / id)…")}
          onChange={(e: any) => { setQuery(e.target.value); setOpen(true); setHl(0); }}
          onFocus={() => { setQuery(""); setOpen(true); setHl(0); }}
          onKeyDown={(e: any) => {
            if (e.key === "Enter") { e.preventDefault(); commitHl(); }
            else if (e.key === "Escape") { setOpen(false); (e.target as HTMLInputElement).blur(); }
            else if (e.key === "ArrowDown") { e.preventDefault(); setHl((h: number) => Math.min(h + 1, matches.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setHl((h: number) => Math.max(h - 1, 0)); }
          }}
        />
        <button
          className="cmdlog-clear"
          style={S.clear as any}
          title={tr("cl.sessionClear", "Clear")}
          aria-label={tr("cl.sessionClear", "Clear")}
          onClick={(e: any) => {
            e.preventDefault();
            setQuery("");
            setHl(0);
            setOpen(true);
            inputRef.current?.focus();
            }}
          >✕</button>
        {open ? (
          <div style={S.acDrop}>
            {matches.length === 0 ? <div style={S.acEmpty}>{tr("cl.sessionNoMatch", "No matching sessions")}</div> : matches.map((s, i) => (
              <div key={s.id} style={S.acItem(i === hl)} onMouseEnter={() => setHl(i)} onClick={() => pick(s.id)}>
                <div style={S.acName as any}>{sessionLabel(s)}</div>
                <div style={S.acId as any}>{`${s.id.slice(0, 8)}${typeof s.commands === "number" ? ` · ${s.commands}` : ""} · ${fmtTime(s.lastTs)}`}</div>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <button className="cmdlog-btn" style={S.btn} onClick={props.onRefresh} title={tr("cl.refresh", "Refresh")} aria-label={tr("cl.refresh", "Refresh")}><RefreshIcon /></button>
      <button className="cmdlog-btn" style={S.btn} onClick={props.onSettings} title={tr("cl.captureSettings", "Capture settings")} aria-label={tr("cl.captureSettings", "Capture settings")}>⚙</button>
    </div>
  );
}

// ---------- capture-command settings ----------
const CAPTURE_API = "/api/extensions/aiti-cmd-log/capture-commands";
const TIMING_API = "/api/extensions/aiti-cmd-log/timing/config";
const COMMAND_RE = /^[A-Za-z0-9._+-]+$/;

/** Inline settings card: manage the pi-cmd-log capture whitelist. */
function CaptureSettings(props: { onClose: () => void }) {
  const [cfg, setCfg] = useState<any>(null);
  const [extra, setExtra] = useState<string[]>([]);
  const [disabled, setDisabled] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [timingCfg, setTimingCfg] = useState<any>(null);
  const [longSec, setLongSec] = useState("");
  const [recentKeep, setRecentKeep] = useState("");
  const [timingSaved, setTimingSaved] = useState(false);

  useEffect(() => {
    getJson(CAPTURE_API)
      .then((d) => { setCfg(d); setExtra(d.extra || []); setDisabled(d.disabled || []); })
      .catch((e) => setError(String((e && e.message) || e)));
    getJson(TIMING_API)
      .then((d) => {
        setTimingCfg(d);
        setLongSec(String(Math.max(0, Math.round((Number(d.longMs) || 0) / 1000))));
        setRecentKeep(String(Math.max(0, Math.round(Number(d.recentLimit) || 0))));
      })
      .catch((e) => setError(String((e && e.message) || e)));
  }, []);

  const toggle = (name: string, on: boolean) =>
    setDisabled((prev) => (on ? prev.filter((x) => x !== name) : [...prev, name]));
  const add = () => {
    const name = input.trim();
    if (!name) return;
    if (!COMMAND_RE.test(name)) { setError(tr("cl.captureInvalid", "Invalid command name")); return; }
    setExtra((prev) => (prev.includes(name) ? prev : [...prev, name]));
    setDisabled((prev) => prev.filter((x) => x !== name));
    setInput("");
    setError(null);
  };
  const save = () => {
    setBusy(true);
    fetch(apiUrl(CAPTURE_API), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ extraCommands: extra, disabledCommands: disabled }),
    })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
        props.onClose();
      })
      .catch((e) => setError(String((e && e.message) || e)))
      .finally(() => setBusy(false));
  };
  const saveTiming = () => {
    const sec = Number(longSec);
    const keep = Number(recentKeep);
    if (!Number.isFinite(sec) || sec < 0) { setError(tr("cl.timing.invalid", "Enter a non-negative number of seconds")); return; }
    if (!Number.isInteger(keep) || keep < 0 || keep > 100) { setError(tr("cl.timing.invalidRecent", "Enter 0-100 recent records")); return; }
    setTimingSaved(false);
    postJson(TIMING_API, { longMs: Math.round(sec * 1000), recentLimit: keep })
      .then((d) => {
        setTimingCfg(d);
        setTimingSaved(true);
        setError(null);
      })
      .catch((e) => setError(String((e && e.message) || e)));
  };

  const builtin: string[] = Array.isArray(cfg?.builtin) ? cfg.builtin : [];
  return (
    <div style={S.settingsCard} onClick={(e: any) => e.stopPropagation()}>
      <div style={S.row}>
        <span style={{ fontWeight: 700, fontSize: 11 }}>{tr("cl.captureSettings", "Capture settings")}</span>
        <div style={{ flex: 1 }} />
        <button className="cmdlog-btn" style={S.btn} onClick={props.onClose}>✕</button>
      </div>
      {cfg?.path ? <div style={S.dim as any} title={cfg.path}>{cfg.path}</div> : null}
      <div style={S.captureGroup}>{tr("cl.captureBuiltin", "Builtin filters")}</div>
      <div style={S.captureList}>
        {builtin.map((name) => (
          <label key={name} style={S.captureItem} title={name}>
            <input type="checkbox" checked={!disabled.includes(name)} onChange={(e: any) => toggle(name, e.target.checked)} />
            {name}
          </label>
        ))}
      </div>
      <div style={S.captureGroup}>{tr("cl.captureExtra", "Custom filters")}</div>
      <div style={S.captureList}>
        {extra.length === 0 ? <span style={S.dim}>—</span> : extra.map((name) => (
          <span key={name} style={S.captureTag}>
            {name}
            <button className="cmdlog-btn" style={{ border: "none", background: "none", color: "inherit", cursor: "pointer", padding: 0 }}
              onClick={() => setExtra((prev) => prev.filter((x) => x !== name))}>✕</button>
          </span>
        ))}
      </div>
      <div style={S.row}>
        <input value={input} placeholder={tr("cl.captureAddPlaceholder", "command name")}
          style={{ ...S.acInput, flex: 1 }} onChange={(e: any) => setInput(e.target.value)}
          onKeyDown={(e: any) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
        <button className="cmdlog-btn" style={S.btn} onClick={add}>{tr("cl.captureAdd", "Add")}</button>
      </div>
      {error ? <div style={S.err}>{error}</div> : null}
      <div style={S.row}>
        <button className="cmdlog-btn" style={S.btn} disabled={busy} onClick={save}>{busy ? "…" : tr("cl.captureSave", "Save")}</button>
        <button className="cmdlog-btn" style={S.btn} onClick={props.onClose}>{tr("cl.captureCancel", "Cancel")}</button>
      </div>
      <div style={S.dim}>{tr("cl.captureHint", "New pi sessions pick this up; running sessions keep their set.")}</div>
      <div style={{ ...S.captureGroup, marginTop: 6 }}>{tr("cl.timing.settings", "Long-command timing")}</div>
      <div style={S.row}>
        <span style={S.dim}>{tr("cl.timing.thresholdShort", "Count runs ≥")}</span>
        <input type="number" min={0} max={86400} step={1} value={longSec}
          onChange={(e: any) => { setLongSec(e.target.value); setTimingSaved(false); }}
          onKeyDown={(e: any) => { if (e.key === "Enter") { e.preventDefault(); saveTiming(); } }}
          style={{ ...S.acInput, width: 90, flex: "0 0 auto" }} />
        <span style={S.dim}>{tr("cl.timing.seconds", "seconds")}</span>
      </div>
      <div style={S.row}>
        <span style={S.dim}>{tr("cl.timing.recentShort", "Keep recent")}</span>
        <input type="number" min={0} max={100} step={1} value={recentKeep}
          onChange={(e: any) => { setRecentKeep(e.target.value); setTimingSaved(false); }}
          onKeyDown={(e: any) => { if (e.key === "Enter") { e.preventDefault(); saveTiming(); } }}
          style={{ ...S.acInput, width: 90, flex: "0 0 auto" }} />
        <span style={S.dim}>{tr("cl.timing.records", "records")}</span>
        <button className="cmdlog-btn" style={S.btn} onClick={saveTiming}>{tr("cl.timing.save", "Save")}</button>
        {timingSaved ? <span style={S.ok}>{tr("cl.timing.saved", "Saved")}</span> : null}
      </div>
      {timingCfg?.source === "env" ? <div style={S.dim}>{tr("cl.timing.envOverride", "Overridden by AITI_CMD_LOG_LONG_MS")}</div> : null}
      {timingCfg?.recentLimitSource === "env" ? <div style={S.dim}>{tr("cl.timing.recentEnvOverride", "Overridden by AITI_CMD_LOG_RECENT_LIMIT")}</div> : null}
      <div style={S.dim}>{tr("cl.timing.recentHint", "FIFO: the oldest runs drop first once the cap is reached.")}</div>
      <div style={S.dim}>{tr("cl.timing.hint", "Only runs at or above the threshold are counted; failures are aggregated separately and never enter the average.")}</div>
    </div>
  );
}

// ---------- dock panel body ----------
function Panel(props: { visible?: boolean }) {
  ensureCss();
  const [sessions, setSessions] = useState<any[] | null>(null);
  const [session, setSession] = useState("");
  const [commands, setCommands] = useState<any[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The panel follows the chat's CURRENT session: on mount, when the chat
  // actually switches, and when the dock re-expands. A manual pick in the
  // picker survives running-session snapshots: those fire constantly while the
  // chat streams and must never force the panel back to the chat session.
  const chatSessionRef = useRef<string | null>(sessionSnapshot()?.sessionId || null);
  const syncCurrent = (list: any[] | null) => {
    const cur = sessionSnapshot()?.sessionId || null;
    chatSessionRef.current = cur;
    if (!cur) return;
    if (list && list.some((s: any) => s.id === cur)) setSession(cur);
  };

  // follow=true (mount / chat switch / dock re-expand) moves to the chat's
  // session; otherwise the current selection is kept (the Refresh button must
  // not yank the panel away from what the user picked).
  const loadSessions = (follow = false) => {
    getJson("/api/extensions/aiti-cmd-log/sessions")
      .then((d) => {
        const list = d.sessions || [];
        setSessions(list);
        setSession((prev: string) => {
          if (follow) {
            const cur = sessionSnapshot()?.sessionId || null;
            if (cur && list.some((s: any) => s.id === cur)) return cur;
          }
          if (prev && list.some((s: any) => s.id === prev)) return prev; // keep a valid user pick
          return (list[0] && list[0].id) || "";
        });
      })
      .catch((e) => setError(String((e && e.message) || e)));
  };
  const loadCommands = (sid: string) => {
    if (!sid) return;
    setCommands(null);
    getJson(`/api/extensions/aiti-cmd-log/commands?session=${encodeURIComponent(sid)}`)
      .then((d) => setCommands(d.commands || []))
      .catch((e) => setError(String((e && e.message) || e)));
  };

  useEffect(() => { loadSessions(true); }, []);
  useEffect(() => { setOpenId(null); loadCommands(session); }, [session]);
  // Live follow: the chat switched sessions while the panel is open.
  useEffect(() => {
    const off = subscribeSession((snap: any) => {
      const cur = snap?.sessionId || null;
      // Same chat: a snapshot (streaming, status change) - never override a pick.
      if (!cur || cur === chatSessionRef.current) return;
      chatSessionRef.current = cur;
      if (sessions && sessions.some((s: any) => s.id === cur)) setSession(cur);
      else loadSessions(true); // switch to an unrecorded session → reload (it may appear once recorded)
    });
    return () => { try { off?.(); } catch { /* ignore */ } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, sessions]);
  // Dock re-expand (visible flips): re-sync to the current session.
  useEffect(() => {
    if (props.visible) syncCurrent(sessions);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.visible]);

  // The picker stays pinned above the scroll area; only the command list scrolls.
  const picker = sessions && sessions.length
    ? <SessionPicker
        key="session"
        sessions={sessions}
        value={session}
        onPick={(id: string) => setSession(id)}
        onRefresh={() => { loadSessions(); loadCommands(session); }}
        onSettings={() => setSettingsOpen((v) => !v)}
      />
    : null;
  const rows: any[] = [];
  if (error) rows.push(<div key="err" style={S.err}>{error}</div>);
  if (commands === null && session) rows.push(<div key="loading" style={S.dim}>{tr("cl.loading", "Loading…")}</div>);
  if (commands && !commands.length) rows.push(<div key="empty" style={S.dim}>{tr("cl.empty", "No logged commands yet.")}</div>);
  for (const c of commands || []) {
    const open = openId === c.toolCallId;
    rows.push(
      <div key={c.toolCallId} className={"cmdlog-row" + (open ? " cmdlog-open" : "")} style={{ ...S.item(open), flexDirection: "column" }} onClick={() => setOpenId(open ? null : c.toolCallId)}>
        <div style={S.cmdRow}>
          <span className="cmdlog-dot" style={{ background: c.isError ? "var(--red, #e5484d)" : "var(--green, #46a758)" }} />
          <div style={S.cmd} title={c.command}>{c.command}</div>
        </div>
        <div style={S.meta as any}>
          <span style={c.isError ? S.err : S.ok}>{`exit ${c.exitCode ?? "?"}`}</span>
          {c.durationMs != null ? <span>{`${c.durationMs}ms`}</span> : null}
          {c.hasTee ? <span style={S.badge as any}>{`${tr("cl.tee", "tee")} ${fmtBytes(c.teeBytes)}`}</span> : null}
          {c.hasRedirect ? <span style={S.badge as any}>{`${tr("cl.redirect", "redirect")} ${fmtBytes(c.redirectBytes)}`}</span> : null}
          {c.truncated ? <span style={S.badge as any}>{tr("cl.truncated", "truncated")}</span> : null}
          <span>{fmtTime(c.ts)}</span>
        </div>
        {open ? <OutputView session={session} toolCallId={c.toolCallId} onClose={() => setOpenId(null)} /> : null}
      </div>,
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, height: "100%", minHeight: 0, padding: "4px 10px 8px" }}>
      {settingsOpen ? <CaptureSettings onClose={() => setSettingsOpen(false)} /> : null}
      {picker}
      <div style={{ ...S.list, gap: 4 }}>
        {rows.length ? rows : <div style={S.dim}>{tr("cl.empty", "No logged commands yet.")}</div>}
      </div>
    </div>
  );
}

/** Dock face — unified DockBody chrome; renders only while docked (left sidebar / right panel / float). */
export function CmdLogDockFace() {
  const st = usePresent(CL_KEY);
  const visible = isSidebarDockState(st);
  if (!visible) return null;
  return (
    <DockBodyHost>
      <Panel visible={visible} />
    </DockBodyHost>
  );
}

// DockBody needs the ext-float-dock import at module level; keep it here so the
// dock face only pays for it when docked (same split as sysmon's app file).
import { DockBody } from "@aiti-ai/ext-shared/ext-float-dock";
function DockBodyHost(props: { children?: unknown }) {
  return (
    <DockBody itemKey={CL_KEY} title={tr("cl.dock.title", "Command log")} icon={{ url: apiUrl("/api/extensions/aiti-cmd-log/assets/icon.svg") }}
      chrome="section" kind="dockable"
      zones={[CL_ZONE, "right-panel"]} defaultZone={CL_ZONE}>
      {props.children}
    </DockBody>
  );
}

// ---------- follow window (opened via the openFullLog service) ----------
function FullLogWindow(props: { cmdId: string; title: string; sessionId?: string | null }) {
  return (
    <div style={S.winMask}>
      <div data-ext-float="1" data-ext-float-w="860" data-ext-float-h="600" data-ext-float-full="1"
        style={S.winPanel} onClick={(e: any) => e.stopPropagation()}>
        <div style={S.winTitlebar}>
          <span style={{ width: 18, height: 18, borderRadius: 5, background: "var(--bg-hover, rgba(128,128,128,0.12))", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--accent, #4c8dd8)" }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M7 9l3 3-3 3" />
              <path d="M13 15h4" />
            </svg>
          </span>
          <span style={S.winTitle}>{tr("cl.win.title", "Full log")}</span>
          <span title={winState.title || winState.cmdId || ""} style={S.winSubtitle}>$ {winState.title || winState.cmdId}</span>
          <button className="cmdlog-btn" style={S.btn} onClick={winDock}
            title={tr("cl.win.dock", "Dock to the right panel")} aria-label={tr("cl.win.dock", "Dock to the right panel")}>⇱</button>
          <button className="cmdlog-btn" style={S.btn} onClick={winClose} aria-label="Close">✕</button>
        </div>
        <div style={S.winBody}>
          <FollowView cmdId={props.cmdId} sessionId={props.sessionId} command={props.title} />
        </div>
      </div>
    </div>
  );
}

/** Host-mounted dialogs slot: renders nothing until the service opens the window. */
export function FullLogWindowSlot() {
  const [, force] = useState(0);
  useEffect(() => {
    bindPresentSync();
    const fn = () => force((n: number) => n + 1);
    winListeners.add(fn);
    return () => { winListeners.delete(fn); };
  }, []);
  if (!winState.open || winState.docked || !winState.cmdId) return null;
  return <FullLogWindow key={winState.cmdId} cmdId={winState.cmdId} title={winState.title} sessionId={winState.sessionId} />;
}

/**
 * Right-panel face of the follow view (rightFileDock item "fulllog"): the same
 * FollowView the floating window shows, rendered only while the dock state is
 * docked:right-panel. The host TabBar tab owns close/move; the row's ↗ brings
 * the view back to a floating window.
 */
export function FullLogDockFace() {
  const st = usePresent(FL_KEY);
  const [, force] = useState(0);
  useEffect(() => {
    bindPresentSync();
    const fn = () => force((n: number) => n + 1);
    winListeners.add(fn);
    return () => { winListeners.delete(fn); };
  }, []);
  if (st !== `docked:${FL_ZONE}` || !winState.open || !winState.cmdId) return null;
  return (
    <DockBody itemKey={FL_KEY} zone={FL_ZONE} title={tr("cl.win.title", "Full log")} chrome="tab" zones={[FL_ZONE]} defaultZone={FL_ZONE}>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, padding: "4px 8px 8px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, paddingBottom: 4 }}>
          <span title={winState.title || winState.cmdId || ""} style={S.winSubtitle}>$ {winState.title || winState.cmdId}</span>
          <button className="cmdlog-btn" style={S.btn} onClick={winFloat}
            title={tr("cl.win.float", "Float as a window")} aria-label={tr("cl.win.float", "Float as a window")}>↗</button>
        </div>
        <FollowView key={winState.cmdId} cmdId={winState.cmdId} sessionId={winState.sessionId} command={winState.title} />
      </div>
    </DockBody>
  );
}

// ---------- duration estimate window (opened via the openTiming service) ----------
/** 1s tick of a running duration (a local clock, not server polling). */
function useElapsedMs(startedAt?: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return startedAt === undefined ? 0 : Math.max(0, now - startedAt);
}

/**
 * toolCallActions slot item for bash calls: Log (full-output follow window),
 * download, and the estimate action once the run has lasted 5 seconds.
 * The host only supplies the facts; every action and its gate lives here.
 */
export function BashLogActions(props: {
  toolCallId?: string; toolName?: string; input?: unknown; sessionId?: string; cwd?: string;
  running?: boolean; startedAt?: number; durationMs?: number; hasResult?: boolean; notRun?: boolean;
}) {
  const command = props.toolName === "bash" && props.input && typeof (props.input as { command?: unknown }).command === "string"
    ? (props.input as { command: string }).command
    : "";
  // Hooks must run unconditionally: the command text streams in after the first
  // render, so an early return before the tick hook would change the hook count.
  const startedAt = props.running ? props.startedAt : undefined;
  const elapsedMs = useElapsedMs(startedAt);
  if (!command || !props.toolCallId || props.notRun) return null;
  const showEstimate = estimateActionVisible({ running: Boolean(props.running), startedAt, elapsedMs });
  // Running: aiti-cmd's live log (what has been written so far, incomplete by
  // nature). Settled: this extension's archive of the final output.
  const liveQs = new URLSearchParams();
  if (props.sessionId) liveQs.set("session", props.sessionId);
  liveQs.set("cmd", command.slice(0, CMD_MATCH_CHARS));
  const downloadHref = props.running
    ? apiUrl(`/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.toolCallId)}/full-log/download?${liveQs.toString()}`)
    : props.sessionId
      ? apiUrl(`/api/extensions/aiti-cmd-log/download?session=${encodeURIComponent(props.sessionId)}&toolCallId=${encodeURIComponent(props.toolCallId)}&cmd=${encodeURIComponent(command.slice(0, CMD_MATCH_CHARS))}`)
      : null;
  const btnStyle = { ...S.btn, display: "inline-flex", alignItems: "center", gap: 4 };
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, minWidth: 0 }}>
      <button type="button" className="cmdlog-btn" onClick={() => winOpen({ cmdId: props.toolCallId, title: command, sessionId: props.sessionId })}
        title={tr("cl.log.open", "Open the full output")} style={btnStyle}>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3" /><path d="M13 15h4" /></svg>
        {tr("cl.log.button", "Log")}
      </button>
      {downloadHref ? (
        <a href={downloadHref} download="" title={tr("cl.full.download", "Download the full log")} style={{ ...btnStyle, textDecoration: "none" }}>⤓</a>
      ) : null}
      {showEstimate ? (
        <button type="button" className="cmdlog-btn"
          onClick={() => timingOpen({ cmdId: props.toolCallId, command, cwd: props.cwd, sessionId: props.sessionId, startedAt, settled: false })}
          title={tr("cl.timing.actionTip", "Run history and expected finish time")} style={btnStyle}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
          {tr("cl.timing.action", "Est")}
        </button>
      ) : null}
    </span>
  );
}

function StatCell(props: { label: string; value: string; tone?: "err" | "ok" }) {
  const tone = props.tone === "err" ? S.err : props.tone === "ok" ? S.ok : {};
  return (
    <div style={S.statCell}>
      <span style={S.statLabel}>{props.label}</span>
      <span style={{ ...S.statValue, ...tone }}>{props.value}</span>
    </div>
  );
}

/**
 * Long-command history for one chat command: runs at or above the threshold,
 * success/failure split, success-average + 20% estimate, expected finish.
 * Reads the stats once on open (local 1s clock afterwards, no server polling).
 */
function TimingWindow(props: { cmdId: string; command: string; cwd: string | null; sessionId: string | null; startedAt: number | null; durationMs: number | null; settled: boolean }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The command's end, learned from the follow pump (fulllog-end) or from the
  // follow response when it already finished. Freezes the clock and re-reads stats.
  const [ended, setEnded] = useState(props.settled);
  const [endedAt, setEndedAt] = useState<number | null>(props.settled ? Date.now() : null);
  const endRef = useRef(false);

  const load = () => {
    if (!props.command) return;
    setLoading(true);
    postJson("/api/extensions/aiti-cmd-log/timing", { cmd: props.command, cwd: props.cwd ?? "", toolCallId: props.cmdId })
      .then((d) => { setData(d); setError(null); })
      .catch((e) => setError(String((e && e.message) || e)))
      .finally(() => setLoading(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [props.command, props.cwd]);
  useEffect(() => {
    if (ended) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ended]);
  // End detection is event-driven: the follow pump publishes fulllog-end on
  // cmd-<id> when the command's index line lands (no polling). The same pump
  // also tells us immediately when the command is already finished.
  useEffect(() => {
    if (props.settled) return;
    const markEnded = () => {
      if (endRef.current) return;
      endRef.current = true;
      setEnded(true);
      setEndedAt(Date.now());
      load();
    };
    let off: (() => void) | null = null;
    const sub = getExtService<(cb: (f: any) => void, topics: string[]) => { off?: () => void }>("aiti-event-bus.subscribe-topics");
    if (sub) {
      const s = sub((f: any) => { if (f?.evt === "fulllog-end") markEnded(); }, [`cmd-${props.cmdId}`]);
      off = () => { try { s?.off?.(); } catch { /* ignore */ } };
    }
    void fetch(apiUrl("/api/extensions/aiti-cmd-log/follow"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: props.sessionId || "", toolCallId: props.cmdId }),
    }).then((res) => res.json()).then((body) => {
      if (body?.finished) markEnded();
    }).catch(() => { /* no end event; the clock keeps running */ });
    return () => {
      off?.();
      // Release the one follow subscription we started (a finished follow is gone).
      void fetch(apiUrl("/api/extensions/aiti-cmd-log/unfollow"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolCallId: props.cmdId }),
      }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.cmdId, props.sessionId, props.settled]);

  const exact = data?.exact ?? null;
  const global = data?.global ?? null;
  const stats = exact ?? global;
  const thresholdMs = typeof data?.longMs === "number" ? data.longMs : 20_000;
  const estimate = stats?.estimateMs ?? null;
  const clockNow = endedAt ?? now;
  // Once ended, prefer the run's exact indexed duration (the end event may
  // arrive after the fact, e.g. when the window opens past the command's end).
  const actualMs = ended ? (data?.current?.durationMs ?? props.durationMs ?? null) : null;
  const elapsed = ended
    ? (actualMs ?? (props.startedAt != null ? Math.max(0, clockNow - props.startedAt) : null))
    : props.startedAt != null ? Math.max(0, now - props.startedAt) : null;
  const expectedEnd = !ended && props.startedAt != null && estimate != null ? props.startedAt + estimate : null;
  const remaining = expectedEnd != null ? expectedEnd - now : null;

  return (
    <div style={S.winMask} onClick={timingClose}>
      <div data-ext-float="1" data-ext-float-w="640" data-ext-float-h="560" data-ext-float-full="1"
        style={{ ...S.winPanel, width: "640px", height: "auto", maxHeight: "86vh" }} onClick={(e: any) => e.stopPropagation()}>
        <div style={S.winTitlebar}>
          <span style={{ width: 18, height: 18, borderRadius: 5, background: "var(--bg-hover, rgba(128,128,128,0.12))", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--accent, #4c8dd8)" }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
            </svg>
          </span>
          <span style={S.winTitle}>{tr("cl.timing.title", "Duration estimate")}</span>
          <span title={props.cmdId} style={S.winSubtitle}>{props.cmdId}</span>
          <button className="cmdlog-btn" style={S.btn} onClick={load} title={tr("cl.timing.refresh", "Refresh")} aria-label={tr("cl.timing.refresh", "Refresh")}>
            {loading ? "…" : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="23 4 23 10 17 10" /><polyline points="1 20 1 14 7 14" />
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
              </svg>
            )}
          </button>
          <button className="cmdlog-btn" style={S.btn} onClick={timingClose} aria-label="Close">✕</button>
        </div>
        <div style={{ ...S.winBody, overflowY: "auto" }}>
          <pre style={{ ...S.pre, maxHeight: 140 }}>{props.command}</pre>
          <div style={S.row}>
            <span style={S.dim}>{tr("cl.timing.cwd", "cwd")}</span>
            <span style={{ ...S.cmd, flex: 1 }} title={props.cwd ?? ""}>{props.cwd || "—"}</span>
          </div>
          {error ? <div style={S.err}>{error}</div> : null}
          {loading && !data ? <div style={S.dim}>{tr("cl.timing.loading", "Loading…")}</div> : null}
          {elapsed != null ? (
            <div style={S.timingHero}>
              <span style={S.dim}>{tr("cl.timing.elapsed", "Elapsed")}</span>
              <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtMs(elapsed)}</span>
              {!ended ? <span style={S.dim}>{tr("cl.timing.running", "running")}</span> : <span style={S.dim}>{tr("cl.timing.settled", "Finished")}</span>}
            </div>
          ) : null}
          {stats ? (
            <>
              <div style={S.timingHero}>
                <span style={S.dim}>{tr("cl.timing.estimate", "Estimated total")}</span>
                <span style={S.timingBig}>{estimate != null ? fmtMs(estimate) : "—"}</span>
                <span style={S.dim}>
                  {estimate != null
                    ? tr("cl.timing.avgPlus", "success average {avg} + 20%, capped at {max}")
                      .replace("{avg}", fmtMs(stats.success.avgMs))
                      .replace("{max}", fmtMs(stats.success.maxMs))
                    : tr("cl.timing.noSuccess", "No successful run yet")}
                </span>
              </div>
              {!ended && expectedEnd != null && remaining != null ? (
                <div style={S.timingHero}>
                  <span style={S.dim}>{tr("cl.timing.expectedEnd", "Expected finish")}</span>
                  <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtClock(expectedEnd)}</span>
                  <span style={remaining >= 0 ? S.ok : S.err}>
                    {remaining >= 0
                      ? tr("cl.timing.remaining", "remaining {time}").replace("{time}", fmtMs(remaining))
                      : tr("cl.timing.overdue", "over estimate by {time}").replace("{time}", fmtMs(-remaining))}
                  </span>
                </div>
              ) : null}
              {ended && elapsed == null && actualMs != null ? (
                <div style={S.timingHero}>
                  <span style={S.dim}>{tr("cl.timing.settled", "Finished")}</span>
                  <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtMs(actualMs)}</span>
                </div>
              ) : null}
              <div style={S.dim}>
                {tr("cl.timing.scope", "Scope")}: {exact ? tr("cl.timing.scopeCwd", "this directory") : tr("cl.timing.scopeGlobal", "all directories (no run in this directory)")}
                {` · ≥ ${fmtMs(thresholdMs)}`}
              </div>
              <div style={S.timingGrid}>
                <StatCell label={tr("cl.timing.runs", "Runs")} value={String(stats.count)} />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.average", "Average")}`} value={stats.success.count ? fmtMs(stats.success.avgMs) : "—"} tone="ok" />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.shortest", "Shortest")}`} value={stats.success.count ? fmtMs(stats.success.minMs) : "—"} />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.longest", "Longest")}`} value={stats.success.count ? fmtMs(stats.success.maxMs) : "—"} />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.total", "Total")}`} value={stats.success.count ? fmtMs(stats.success.totalMs) : "—"} />
                <StatCell label={`${tr("cl.timing.failure", "Failure")} · ${tr("cl.timing.runs", "Runs")}`} value={String(stats.failure.count)} tone={stats.failure.count ? "err" : undefined} />
              </div>
              {stats.failure.count > 0 ? (
                <div style={{ ...S.dim, color: "var(--red, #e5484d)" }}>
                  {`${tr("cl.timing.failure", "Failure")}: ${stats.failure.count} · ${tr("cl.timing.shortest", "Shortest")} ${fmtMs(stats.failure.minMs)} · ${tr("cl.timing.longest", "Longest")} ${fmtMs(stats.failure.maxMs)} · ${tr("cl.timing.average", "Average")} ${fmtMs(stats.failure.avgMs)} · ${tr("cl.timing.total", "Total")} ${fmtMs(stats.failure.totalMs)}`}
                </div>
              ) : null}
              {exact && global && global.count !== exact.count ? (
                <div style={S.dim}>
                  {tr("cl.timing.globalRef", "All directories: {count} runs · success average {avg}")
                    .replace("{count}", String(global.count))
                    .replace("{avg}", global.success.count ? fmtMs(global.success.avgMs) : "—")}
                </div>
              ) : null}
              <div style={S.captureGroup}>{tr("cl.timing.recent", "Recent runs")}</div>
              <div>
                {stats.recent.map((r: any, i: number) => (
                  <div key={`${r.ts ?? ""}-${i}`} style={S.recentRow}>
                    <span style={{ width: 118, flexShrink: 0 }}>{fmtTime(r.ts)}</span>
                    <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, width: 70, flexShrink: 0 }}>{fmtMs(Number(r.durationMs) || 0)}</span>
                    <span style={r.failed ? S.err : S.ok}>{r.failed ? tr("cl.timing.failed", "failed") : `exit ${r.exitCode ?? 0}`}</span>
                    {r.cwd ? <span style={{ ...S.dim, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.cwd}>{r.cwd}</span> : null}
                  </div>
                ))}
              </div>
            </>
          ) : (!loading ? (
            <>
              <div style={S.dim}>{tr("cl.timing.empty", "No run at or above {sec}s recorded yet.").replace("{sec}", String(Math.round(thresholdMs / 1000)))}</div>
              <div style={S.dim}>{tr("cl.timing.emptyHint", "The threshold can be changed in the command log settings.")}</div>
            </>
          ) : null)}
          <div style={S.dim}>{tr("cl.timing.hint", "Only runs at or above the threshold are counted; failures are aggregated separately and never enter the average.")}</div>
        </div>
      </div>
    </div>
  );
}

/** Host-mounted dialogs slot: renders nothing until the service opens the window. */
export function TimingWindowSlot() {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n: number) => n + 1);
    timingListeners.add(fn);
    return () => { timingListeners.delete(fn); };
  }, []);
  if (!timingState.open || !timingState.cmdId) return null;
  return (
    <TimingWindow
      key={timingState.cmdId}
      cmdId={timingState.cmdId}
      command={timingState.command}
      cwd={timingState.cwd}
      sessionId={timingState.sessionId}
      startedAt={timingState.startedAt}
      durationMs={timingState.durationMs}
      settled={timingState.settled}
    />
  );
}

const WIN_BYTES = 16384;      // bytes per rendered log window
const WIN_OVERSCAN = 2;       // extra windows mounted on each side of the viewport
const WIN_CACHE_MAX = 120;    // loaded windows kept per file (~2MB of text)
const WIN_DEFAULT_H = 2400;   // estimated height of a never-measured window (px)
const WIN_EDGE_PAD = 8;       // breathing room above the first / below the last window
const byteLenOf = (s: string) => new TextEncoder().encode(s).length;
const baseNameOf = (p: string) => p.split(/[\\/]/).pop() || p;
const countNl = (s: string) => { let n = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++; return n; };
/** Decode the part of `data` past `skip` bytes (multibyte-safe). */
function suffixAfterBytes(data: string, skip: number): string {
  if (skip <= 0) return data;
  return new TextDecoder().decode(new TextEncoder().encode(data).subarray(skip));
}

interface WinEntry {
  text: string | null;   // loaded text (null = not loaded yet)
  start: number;         // byte start in the file
  end: number;           // byte end in the file
  h: number;             // measured height (px; 0 = never mounted)
  loading: boolean;
}
interface LogFileState { path: string; bytes: number; source?: string }

/**
 * Unified command-matching rule (keep in sync with lookup.ts and aiti-cmd's
 * full-log.ts): the command is matched on its first CMD_MATCH_CHARS characters
 * and only that prefix is sent, so a multi-KB command stays under proxy limits.
 */
const CMD_MATCH_CHARS = 500;
function appendCmd(qs: URLSearchParams, command?: string | null): void {
  if (command) qs.set("cmd", command.slice(0, CMD_MATCH_CHARS));
}

/**
 * Full-log follower, virtualized by byte windows: only the windows around the
 * viewport are mounted, the rest is spacer height (measured once seen,
 * estimated before). Scrolling mounts new windows and drops far ones; the
 * scroll position is re-anchored to the first visible window whenever heights
 * above it change, so reading never jumps.
 */
function FollowView(props: { cmdId: string; sessionId?: string | null; command?: string | null }) {
  ensureCss();
  const [meta, setMeta] = useState<any>(null);
  const [ended, setEnded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tabs, setTabs] = useState<{ path: string; bytes: number; source?: string }[]>([]);
  const [activePath, setActivePath] = useState("");
  const [range, setRange] = useState({ lo: 0, hi: -1 });
  const [, bump] = useState(0);
  const [fetchTick, setFetchTick] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const winElsRef = useRef(new Map<number, HTMLElement>());
  const scrollRafRef = useRef(0);
  const renderRafRef = useRef(0);
  const activePathRef = useRef("");
  const smartLayerRef = useRef<HTMLDivElement | null>(null);
  const metaRef = useRef<any>(null);
  metaRef.current = meta;
  const logRef = useRef({
    total: 0,
    mode: "live" as "archive" | "live",
    seq: 0,
    files: [] as LogFileState[],
    wins: new Map<string, Map<number, WinEntry>>(),
    order: [] as string[],
    sizes: new Map<string, number>(),
    range: { lo: 0, hi: -1 },
    anchor: null as { i: number; delta: number } | null,
    stickBottom: true,
    pendingTop: false,
  });
  const L = () => logRef.current;

  const applyRange = (r: { lo: number; hi: number }) => { L().range = r; setRange({ ...r }); };

  // ── file / window bookkeeping ─────────────────────────────────────────────
  const winsOf = (path: string) => {
    let m = L().wins.get(path);
    if (!m) { m = new Map(); L().wins.set(path, m); }
    return m;
  };
  const fileSize = (path: string) => L().sizes.get(path) ?? L().files.find((f) => f.path === path)?.bytes ?? 0;
  const winCount = (path: string) => Math.max(0, Math.ceil(fileSize(path) / WIN_BYTES));
  const activeFile = () => L().files.find((f) => f.path === activePathRef.current) ?? L().files[0] ?? null;
  const streamStart = (path: string) => {
    let s = 0;
    const order = L().order.length ? L().order : L().files.map((f) => f.path);
    for (const p of order) { if (p === path) return s; s += L().sizes.get(p) ?? 0; }
    return 0;
  };
  const entryOf = (path: string, i: number) => {
    const m = winsOf(path);
    let e = m.get(i);
    if (!e) {
      e = { text: null, start: i * WIN_BYTES, end: Math.min((i + 1) * WIN_BYTES, fileSize(path)), h: 0, loading: false };
      m.set(i, e);
    }
    return e;
  };
  const avgHeight = (path: string) => {
    let sum = 0, n = 0;
    for (const e of winsOf(path).values()) if (e.h > 0) { sum += e.h; n++; }
    return n ? sum / n : WIN_DEFAULT_H;
  };
  const winHeight = (path: string, i: number, est: number) => {
    const e = winsOf(path).get(i);
    return e && e.h > 0 ? e.h : est;
  };

  // ── meta from any full-log response (files, sizes, total) ─────────────────
  const sourceOf = (d: any, path: string) => {
    for (const s of Array.isArray(d?.segments) ? d.segments : []) if (String(s.path ?? "") === path && typeof s.source === "string") return s.source;
    return undefined;
  };
  const applyMeta = (d: any) => {
    if (!d) return;
    if (typeof d.total === "number") L().total = d.total;
    const paths = Array.isArray(d.paths) ? d.paths.map(String) : [];
    if (paths.length) L().order = paths;
    const offsets = d.offsets && typeof d.offsets === "object" ? d.offsets : {};
    for (const [p, n] of Object.entries(offsets)) if (typeof n === "number") L().sizes.set(p, n as number);
    // Archive / preview responses may carry no offsets map: the window's
    // segments still name their file and its full size.
    for (const s of Array.isArray(d.segments) ? d.segments : []) {
      const p = String(s.path ?? "");
      if (!p) continue;
      if (!L().order.includes(p)) L().order.push(p);
      if (!(p in offsets) && typeof s.bytes === "number") L().sizes.set(p, s.bytes);
    }
    if (!L().order.length) L().order = [...L().sizes.keys()];
    const next: LogFileState[] = [];
    for (const p of L().order) {
      const prev = L().files.find((f) => f.path === p);
      next.push({ path: p, bytes: L().sizes.get(p) ?? prev?.bytes ?? 0, source: prev?.source ?? sourceOf(d, p) });
    }
    L().files = next;
    setTabs(next.map((f) => ({ path: f.path, bytes: f.bytes, source: f.source })));
    setMeta((prev: any) => ({ ...(prev || {}), source: d.source ?? prev?.source, total: d.total, status: d.status, entry: d.entry ?? prev?.entry }));
  };

  /**
   * The source layout can change under the view: when a running command ends,
   * its live target moves to a persisted copy (redirect file → outputs/redirect-*
   * .log, pi temp capture → saved copy), so the next window response names a
   * different path. Re-point the active file and refetch its windows instead of
   * leaving the old path selected with nothing to render.
   */
  const rebaseActive = (prevPath: string, prevIndex = -1) => {
    const Lx = L();
    if (!Lx.files.length) return;
    if (Lx.files.some((f) => f.path === activePathRef.current)) return;
    const next = Lx.files.find((f) => f.source === activePathRef.current)
      ?? Lx.files.find((f) => f.source === prevPath)
      ?? Lx.files[Math.min(Math.max(prevIndex, 0), Lx.files.length - 1)]
      ?? Lx.files[0];
    if (!next) return;
    // Keep naming the file by the path the command wrote when the new layout
    // lost that mapping (the live API carries no redirect source).
    if (!next.source && next.path !== prevPath) {
      next.source = prevPath;
      setTabs(Lx.files.map((f) => ({ path: f.path, bytes: f.bytes, source: f.source })));
    }
    activePathRef.current = next.path;
    setActivePath(next.path);
    winElsRef.current.clear();
    const n = winCount(next.path);
    const r = Lx.range;
    if (Lx.stickBottom) {
      applyRange({ lo: Math.max(0, n - 1 - WIN_OVERSCAN), hi: Math.max(-1, n - 1) });
    } else {
      const lo = Math.max(0, Math.min(r.lo, Math.max(0, n - 1)));
      const hi = Math.max(lo, Math.min(r.hi < 0 ? n - 1 : r.hi, n - 1));
      applyRange({ lo, hi });
    }
    setFetchTick((t) => t + 1);
  };

  // ── window sources ───────────────────────────────────────────────────────
  function getJsonUrl(url: string): Promise<any> {
    return fetch(apiUrl(url), { cache: "no-store" }).then(async (res) => {
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
      return body;
    });
  }
  // This extension's archive API: reads the cmd-logs index directly, so it
  // serves finished commands of ANY age (chat-footer use case).
  const getArchive = (offset: number, maxChars: number) => {
    const qs = new URLSearchParams({ session: props.sessionId || "", toolCallId: props.cmdId, offset: String(offset), maxChars: String(maxChars) });
    appendCmd(qs, props.command);
    return getJsonUrl(`/api/extensions/aiti-cmd-log/output?${qs.toString()}`);
  };
  // aiti-cmd's live/full-log API: running commands + memory fallback. Its
  // on-disk resolution is session-independent (live registry by toolCallId,
  // cross-session index scan), so this also serves commands that ran in a
  // subagent child pi under another session id.
  const getLive = (offset: number, maxChars: number) => {
    const qs = new URLSearchParams({ offset: String(offset), maxChars: String(maxChars) });
    if (props.sessionId) qs.set("session", props.sessionId);
    appendCmd(qs, props.command);
    return getJsonUrl(`/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.cmdId)}/full-log?${qs.toString()}`);
  };
  /** Download link of the current mode (same parameters as the window reads). */
  const downloadHref = (archive: boolean): string => {
    if (archive && props.sessionId) {
      const qs = new URLSearchParams({ session: props.sessionId, toolCallId: props.cmdId });
      appendCmd(qs, props.command);
      return `/api/extensions/aiti-cmd-log/download?${qs.toString()}`;
    }
    const qs = new URLSearchParams();
    if (props.sessionId) qs.set("session", props.sessionId);
    appendCmd(qs, props.command);
    const suffix = qs.toString();
    return `/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.cmdId)}/full-log/download${suffix ? `?${suffix}` : ""}`;
  };

  // ── window fetch (per file, by file-local byte offset) ────────────────────
  const fetchWin = (path: string, i: number) => {
    if (i < 0 || i >= winCount(path)) return;
    const e = entryOf(path, i);
    if (e.loading || e.text != null) return;
    e.loading = true;
    const off = streamStart(path) + i * WIN_BYTES;
    const req = L().mode === "archive" ? getArchive(off, WIN_BYTES) : getLive(off, WIN_BYTES);
    req.then((d) => {
      const prevIndex = L().order.indexOf(path);
      applyMeta(d);
      // The source migrated while we were following it (live → archive copy):
      // this response belongs to the new layout, so rebase and refetch there.
      if (!L().files.some((f) => f.path === path)) { rebaseActive(path, prevIndex); return; }
      const segs = (Array.isArray(d.segments) ? d.segments : []).filter((s: any) => String(s.path ?? "") === path);
      const text = segs.map((s: any) => String(s.content ?? "")).join("");
      const start = segs.length ? Number(segs[0].start ?? i * WIN_BYTES) : i * WIN_BYTES;
      const wi = Math.floor(start / WIN_BYTES);
      const w = entryOf(path, wi);
      w.text = text;
      w.start = start;
      w.end = start + byteLenOf(text);
      if (wi !== i) {
        const other = winsOf(path).get(i);
        if (other && other !== w) { other.text = null; other.h = 0; }
      }
    })
      .catch(() => { e.text = ""; e.end = e.start; }) // beyond EOF / not found: an empty block
      .finally(() => { e.loading = false; bump((x) => x + 1); });
  };

  // ── keep a bounded cache: drop loaded windows farthest from the viewport ──
  const evict = (path: string) => {
    const m = winsOf(path);
    if (m.size <= WIN_CACHE_MAX) return;
    const { lo, hi } = L().range;
    const mid = (lo + hi) / 2;
    const outside = [...m.entries()].filter(([i, e]) => (i < lo || i > hi) && !e.loading);
    outside.sort((a, b) => Math.abs(b[0] - mid) - Math.abs(a[0] - mid));
    for (const [i] of outside) {
      if (m.size <= WIN_CACHE_MAX) break;
      m.delete(i);
    }
  };

  // ── viewport → mounted range ──────────────────────────────────────────────
  const syncRange = () => {
    const el = scrollRef.current;
    const f = activeFile();
    if (!el || !f) return;
    const n = winCount(f.path);
    if (n <= 0) return;
    const est = avgHeight(f.path);
    const top = el.scrollTop;
    const vh = el.clientHeight;
    let acc = 0;
    let first = 0;
    while (first < n - 1 && acc + winHeight(f.path, first, est) <= top) { acc += winHeight(f.path, first, est); first++; }
    let last = first;
    let bottom = acc + winHeight(f.path, first, est);
    while (last < n - 1 && bottom < top + vh) { last++; bottom += winHeight(f.path, last, est); }
    const lo = Math.max(0, first - WIN_OVERSCAN);
    const hi = Math.min(n - 1, last + WIN_OVERSCAN);
    const cur = L().range;
    if (lo !== cur.lo || hi !== cur.hi) {
      L().anchor = { i: first, delta: top - acc };
      applyRange({ lo, hi });
    }
  };
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    L().stickBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (!scrollRafRef.current) scrollRafRef.current = requestAnimationFrame(() => { scrollRafRef.current = 0; syncRange(); });
  };
  const scheduleRender = () => {
    if (renderRafRef.current) return;
    renderRafRef.current = requestAnimationFrame(() => { renderRafRef.current = 0; bump((x) => x + 1); });
  };

  // ── initial load: probe live/archive, then mount the tail ─────────────────
  const probeWindow = async (): Promise<any> => {
    let live: any = null;
    try { live = { ...(await getLive(0, 2)), mode: "live" }; } catch { /* no live source */ }
    if (live && live.status === "running") return live;
    if (props.sessionId) {
      try { return { ...(await getArchive(0, 2)), mode: "archive" }; } catch { /* fall back to live */ }
    }
    if (live) return live;
    throw new Error("unknown pi-command");
  };
  const loadTail = () => {
    const Lx = L();
    const seq = ++Lx.seq;
    probeWindow().then((d) => {
      if (seq !== Lx.seq) return;
      setError(null);
      Lx.mode = d.mode;
      applyMeta(d);
      if (d.mode === "archive" || d.status === "done") setEnded(true);
      const last = Lx.files[Lx.files.length - 1];
      if (!last) return;
      activePathRef.current = last.path;
      setActivePath(last.path);
      const n = winCount(last.path);
      Lx.stickBottom = true;
      applyRange({ lo: Math.max(0, n - 1 - WIN_OVERSCAN), hi: Math.max(-1, n - 1) });
    }).catch((e) => {
      if (seq !== Lx.seq) return;
      setError(/unknown pi-command|not found|entry not found/i.test(String((e && e.message) || e)) ? tr("cl.full.apiMissing") : String((e && e.message) || e));
    });
  };

  // ── jump to the head / tail of the whole log ──────────────────────────────
  const jumpFirst = () => {
    const f = L().files[0];
    if (!f) return;
    activePathRef.current = f.path;
    setActivePath(f.path);
    winElsRef.current.clear();
    L().stickBottom = false;
    L().pendingTop = true;
    applyRange({ lo: 0, hi: WIN_OVERSCAN });
    bump((x) => x + 1);
  };
  const jumpLast = () => {
    const files = L().files;
    const f = files[files.length - 1];
    if (!f) return;
    activePathRef.current = f.path;
    setActivePath(f.path);
    winElsRef.current.clear();
    const n = winCount(f.path);
    L().stickBottom = true;
    applyRange({ lo: Math.max(0, n - 1 - WIN_OVERSCAN), hi: Math.max(-1, n - 1) });
    bump((x) => x + 1);
  };
  const pickTab = (i: number) => {
    const f = L().files[i];
    if (!f) return;
    if (f.path === activePathRef.current) { const el = scrollRef.current; if (el) el.scrollTop = 0; return; }
    activePathRef.current = f.path;
    setActivePath(f.path);
    winElsRef.current.clear();
    L().stickBottom = false;
    L().pendingTop = true;
    applyRange({ lo: 0, hi: WIN_OVERSCAN });
    bump((x) => x + 1);
    try { msgSmartPopover()?.close(); } catch { /* ignore */ }
  };
  /** Drop the cached tail windows so the next mount refetches the final bytes. */
  const markTailDirty = () => {
    const Lx = L();
    for (const f of Lx.files) {
      const m = winsOf(f.path);
      const n = winCount(f.path);
      for (const [i, w] of [...m]) if (i >= n - 2 && w.text != null && !w.loading) m.delete(i);
    }
    setFetchTick((t) => t + 1);
  };

  // ── post-render: measure windows, keep the reading position, stick to tail ─
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const f = activeFile();
    const prevTop = el.scrollTop;
    let measured = false;
    let shift = 0;
    if (f) {
      const m = winsOf(f.path);
      const est = avgHeight(f.path);
      const ids = [...winElsRef.current.keys()].sort((a, b) => a - b);
      let prefix = 0;
      for (let j = 0; j < (ids[0] ?? 0); j++) prefix += winHeight(f.path, j, est);
      for (const i of ids) {
        const node = winElsRef.current.get(i);
        const e = m.get(i);
        if (!node || !e) continue;
        const h = node.offsetHeight;
        if (h > 0 && Math.abs(e.h - h) >= 1) {
          const oldH = e.h > 0 ? e.h : est;
          if (prefix < prevTop) shift += h - oldH; // window starts above the viewport
          e.h = h;
          measured = true;
        }
        prefix += e.h > 0 ? e.h : est;
      }
    }
    if (L().pendingTop) {
      L().pendingTop = false;
      el.scrollTop = 0;
    } else if (L().stickBottom) {
      // Following wins over anchoring: a drag to the very bottom resumes follow.
      el.scrollTop = el.scrollHeight;
    } else if (L().anchor) {
      const a = L().anchor!;
      L().anchor = null;
      if (f) {
        const est = avgHeight(f.path);
        let acc = 0;
        for (let j = 0; j < a.i; j++) acc += winHeight(f.path, j, est);
        el.scrollTop = Math.max(0, acc + a.delta);
      }
    } else if (shift) {
      el.scrollTop = prevTop + shift;
    }
    if (measured) bump((x) => x + 1);
  });

  // ── fetch the mounted windows ────────────────────────────────────────────
  useEffect(() => {
    const f = activeFile();
    if (!f) return;
    for (let i = range.lo; i <= range.hi; i++) fetchWin(f.path, i);
    evict(f.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, activePath, fetchTick]);

  // ── follow the live log: append increments, track sizes ──────────────────
  useEffect(() => {
    loadTail();
    // Ask this extension's own server to pump increments: it runs in the
    // instance serving this page, so following needs only the shared files
    // (detached agent sessions and cross-instance pages included).
    void fetch(apiUrl("/api/extensions/aiti-cmd-log/follow"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: props.sessionId || "", toolCallId: props.cmdId }),
    }).catch(() => {});
    const topic = `cmd-${props.cmdId}`;
    const sub = getExtService<(cb: (f: any) => void, topics: string[]) => { off?: () => void; ready?: Promise<void> }>("aiti-event-bus.subscribe-topics");
    let off: (() => void) | null = null;
    if (sub) {
      const s = sub((f: any) => {
        const Lx = L();
        if (f.evt === "fulllog-end") {
          setEnded(true);
          markTailDirty();
          return;
        }
        if (Lx.mode === "archive") return; // finished entry — static content
        if (f.evt === "fulllog") {
          const path = String(f.path ?? "");
          const offset = typeof f.offset === "number" ? f.offset : 0;
          const data = String(f.data ?? "");
          if (!path || !data) return;
          // bytes = raw bytes the server read (exact even for invalid UTF-8);
          // older publishers only send data, so fall back to its encoded size.
          const dataBytes = typeof f.bytes === "number" ? f.bytes : byteLenOf(data);
          Lx.sizes.set(path, Math.max(Lx.sizes.get(path) ?? 0, offset + dataBytes));
          if (!Lx.order.includes(path)) Lx.order.push(path);
          // A live file can appear after the probe saw none on disk: register
          // it so its window mounts and fetches instead of staying invisible.
          if (!Lx.files.some((f) => f.path === path)) {
            Lx.files.push({ path, bytes: Lx.sizes.get(path) ?? 0 });
            setTabs(Lx.files.map((f) => ({ path: f.path, bytes: f.bytes, source: f.source })));
            if (!activePathRef.current) {
              activePathRef.current = path;
              setActivePath(path);
              const n = winCount(path);
              Lx.stickBottom = true;
              applyRange({ lo: Math.max(0, n - 1 - WIN_OVERSCAN), hi: Math.max(-1, n - 1) });
            }
          }
          const wi = Math.floor(offset / WIN_BYTES);
          const m = winsOf(path);
          const e = m.get(wi);
          let dropped = false;
          if (e && e.text != null) {
            const end = e.start + byteLenOf(e.text);
            if (offset > end) {
              m.delete(wi); // gap since the cached text: refetch this window
              dropped = true;
            } else if (offset + dataBytes > end) {
              // Cursor and frame offsets are BYTES; skip the already-shown prefix
              // in byte space so multibyte output is not cut mid-character.
              e.text += suffixAfterBytes(data, Math.max(0, end - offset));
              e.end = offset + dataBytes;
            }
          }
          // Windows past the carried one may have been partial tails: refetch.
          for (const [i, w] of [...m]) if (i > wi && w.text != null && !w.loading) { m.delete(i); dropped = true; }
          if (dropped) setFetchTick((t) => t + 1);
          if (Lx.stickBottom) {
            const n = winCount(path);
            if (n - 1 > Lx.range.hi) {
              const span = Lx.range.hi - Lx.range.lo;
              applyRange({ lo: Math.max(0, n - 1 - Math.max(span, WIN_OVERSCAN)), hi: n - 1 });
            }
          }
          scheduleRender();
        } else if (f.evt === "exit") {
          setEnded(true);
          markTailDirty();
        }
      }, [topic]);
      off = () => { try { s.off?.(); } catch { /* already gone */ } };
    }
    return () => {
      if (off) off();
      void fetch(apiUrl("/api/extensions/aiti-cmd-log/unfollow"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolCallId: props.cmdId }),
      }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.cmdId]);

  // ── width changes invalidate measured heights ────────────────────────────
  useEffect(() => {
    const onResize = () => {
      for (const f of L().files) for (const e of winsOf(f.path).values()) e.h = 0;
      syncRange();
      bump((x) => x + 1);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Unmount: cancel pending frame work.
  useEffect(() => () => {
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
    if (renderRafRef.current) cancelAnimationFrame(renderRafRef.current);
  }, []);

  // ── msg-smart popover + @ mention ────────────────────────────────────────
  const currentLogPath = () => activeFile()?.path || "";
  const logCwd = () => {
    const c = metaRef.current?.entry?.cwd;
    if (typeof c === "string" && c) return c;
    return typeof window !== "undefined" ? (window as any).__piWebCwd || undefined : undefined;
  };
  const closeSmart = () => {
    const layer = smartLayerRef.current;
    if (layer) { layer.remove(); smartLayerRef.current = null; }
  };
  const smartSetInline = (node: unknown) => {
    let layer = smartLayerRef.current;
    if (!layer || !layer.isConnected) {
      layer = document.createElement("div");
      // Mount inside the follow window when it is one: aiti-float raises that panel
      // far above any fixed z-index a body-level card could use, so only a card in
      // its stacking context stays visible on top of it.
      (scrollRef.current?.closest("[data-ext-float]") || document.body).appendChild(layer);
      smartLayerRef.current = layer;
    }
    layer.innerHTML = "";
    const api = msgSmartPopover();
    const dom = api && typeof api.toDom === "function" ? api.toDom(node) : null;
    if (dom) layer.appendChild(dom);
  };
  const cachedLines = (el: HTMLElement): string[] => (el.textContent || "").split("\n");
  const winOfNode = (node: Node): HTMLElement | null => {
    const el = node.nodeType === 3 ? node.parentElement : (node as Element);
    const win = el?.closest?.("[data-win]");
    return win instanceof HTMLElement ? win : null;
  };
  /** 1-based file line of window row 0, only when every earlier window is loaded. */
  const lineBaseOf = (wi: number): number | null => {
    const f = activeFile();
    if (!f) return null;
    if (wi === 0) return (winsOf(f.path).get(0)?.start ?? 0) === 0 ? 0 : null;
    let base = 0;
    for (let j = 0; j < wi; j++) {
      const w = winsOf(f.path).get(j);
      if (!w || w.text == null || w.start !== j * WIN_BYTES) return null;
      base += countNl(w.text);
    }
    return base;
  };
  const onWinClick = (e: any, wi: number) => {
    const node = e.currentTarget as HTMLElement;
    if (nonCollapsedSelection()) return;
    const api = msgSmartPopover();
    if (!api) return;
    const { row, offset } = clickedLineInfo(node, e.clientX, e.clientY);
    if (row < 0) return;
    const lineText = (cachedLines(node)[row] || "").trim();
    if (!lineText) return;
    if (offset >= 0) (node as any).__aitiClickedOffset = offset;
    else delete (node as any).__aitiClickedOffset;
    const base = lineBaseOf(wi);
    api.open({
      text: lineText,
      cwd: logCwd(),
      element: node,
      rowIndex: row,
      paragraphId: `cmdlog:${props.cmdId}:${currentLogPath()}:${base != null ? base + row : `${wi}:${row}`}`,
      float: true,
      click: { x: e.clientX, y: e.clientY },
      setInline: smartSetInline,
      close: closeSmart,
    });
  };
  const rowAtPoint = (node: HTMLElement, y: number): number => {
    const r = node.getBoundingClientRect();
    const info = clickedLineInfo(node, r.left + 4, Math.min(Math.max(y, r.top + 2), r.bottom - 2));
    return info.row;
  };
  /** Rows under the viewport, in file line space when the bases are known. */
  const visibleRows = (): { start: number; end: number } | null => {
    const host = scrollRef.current;
    if (!host) return null;
    const box = host.getBoundingClientRect();
    if (!box.height) return null;
    const entries = [...winElsRef.current.entries()].sort((a, b) => a[0] - b[0]);
    let start: { wi: number; row: number } | null = null;
    let end: { wi: number; row: number } | null = null;
    for (const [wi, node] of entries) {
      const r = node.getBoundingClientRect();
      if (r.bottom <= box.top + 2) continue;
      if (r.top >= box.bottom - 2) break;
      if (!start) start = { wi, row: rowAtPoint(node, Math.max(box.top + 2, r.top + 2)) };
      end = { wi, row: rowAtPoint(node, Math.min(box.bottom - 2, r.bottom - 2)) };
    }
    if (!start || !end) return null;
    const b1 = lineBaseOf(start.wi);
    const b2 = lineBaseOf(end.wi);
    if (b1 == null || b2 == null) return null;
    return rowRange(b1 + start.row, b2 + end.row);
  };
  /** Rows under the selection, else the visible window (for the @ mention's line range). */
  const rowsForMention = (): { start: number; end: number } | null => {
    const host = scrollRef.current;
    const sel = host ? selectionInside(host) : null;
    if (host && sel) {
      const sw = winOfNode(sel.startContainer);
      const ew = winOfNode(sel.endContainer);
      if (sw && ew) {
        const swi = Number(sw.dataset.win);
        const ewi = Number(ew.dataset.win);
        const so = charOffsetWithin(sw, sel.startContainer, sel.startOffset);
        const eo = charOffsetWithin(ew, sel.endContainer, sel.endOffset);
        const sb = lineBaseOf(swi);
        const eb = lineBaseOf(ewi);
        if (so >= 0 && eo >= 0 && sb != null && eb != null) {
          return rowRange(sb + rowAtOffset(sw.textContent || "", so), eb + rowAtOffset(ew.textContent || "", eo));
        }
      }
    }
    return visibleRows();
  };
  const mentionLog = () => {
    const path = currentLogPath();
    if (!path) return;
    const rows = rowsForMention();
    const text = buildLogAtText(path, rows ? rows.start + 1 : null, rows ? rows.end + 1 : null);
    if (!text) return;
    if (appendComposerText(text)) return;
    // Old host without ctx.appendText: write through the composer service.
    const svc = getExtService<{ get?: (n: string) => unknown }>("pi-web.composer");
    const setInputValue = svc?.get?.("setInputValue") as ((value: string) => void) | undefined;
    if (typeof setInputValue !== "function") return;
    const ta = (svc?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined)?.current;
    const prev = ta ? ta.value : "";
    setInputValue(prev.trim() ? `${prev.trimEnd()}\n${text}` : text);
    const focus = svc?.get?.("focusComposer") as (() => void) | undefined;
    if (focus) focus();
  };

  // ── selection inside the log → msg-smart's selection card ────────────────
  useEffect(() => {
    const onPointerUp = (e: PointerEvent) => {
      const host = scrollRef.current;
      if (!host) return;
      const range = selectionInside(host);
      if (!range) return;
      const api = msgSmartPopover();
      if (!api) return;
      const text = (window.getSelection()?.toString() || "").replace(/\u00a0/g, " ").trim();
      if (!text) return;
      api.open({
        isSelection: true, text, range, element: host, doc: document, win: window,
        cwd: logCwd(), layerHost: host.closest("[data-ext-float]") || undefined,
        click: { x: e.clientX, y: e.clientY },
      });
    };
    document.addEventListener("pointerup", onPointerUp, true);
    return () => document.removeEventListener("pointerup", onPointerUp, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Unmount: drop the card layer with the window.
  useEffect(() => () => {
    if (!smartLayerRef.current) return;
    try { msgSmartPopover()?.close(); } catch { /* ignore */ }
    closeSmart();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── render ───────────────────────────────────────────────────────────────
  const file = activeFile();
  const n = file ? winCount(file.path) : 0;
  const est = file ? avgHeight(file.path) : WIN_DEFAULT_H;
  let topH = WIN_EDGE_PAD;
  for (let j = 0; j < range.lo && file; j++) topH += winHeight(file.path, j, est);
  let bottomH = WIN_EDGE_PAD;
  for (let j = range.hi + 1; file && j < n; j++) bottomH += winHeight(file.path, j, est);
  const mounted: number[] = [];
  for (let i = Math.max(0, range.lo); i <= Math.min(n - 1, range.hi); i++) mounted.push(i);
  const activeTab = tabs.find((t) => t.path === activePath) ?? tabs.find((t) => t.path === (file?.path ?? "")) ?? tabs[0];
  const sourceLabel = meta
    ? meta.source === "redirect" ? "" // the file path below says what it is
      : meta.source === "tee" || meta.source === "live" ? tr("cl.full.sourceLive")
        : meta.source === "pi-temp" || meta.source === "index" ? tr("cl.full.sourceIndex")
          : tr("cl.full.sourceMemory")
    : "";
  return (
    <>
      <div style={S.winHeader as any}>
        {meta && sourceLabel ? <span style={S.dim}>{sourceLabel}</span> : null}
        {meta ? <span style={S.dim}>{fmtBytes(meta.total || 0)}</span> : null}
        {ended
          ? <span style={{ color: "var(--text-muted)" }}>{tr("cl.full.ended")}</span>
          : meta?.source === "memory"
            ? <span style={{ color: "var(--text-muted)" }}>{tr("cl.full.noFollow", "no disk log to follow")}</span>
            : <span style={{ color: "var(--green, #46a758)" }}>{tr("cl.full.following")}</span>}
        <div style={{ flex: 1 }} />
        {activeTab?.path
          // Keep the log's text selection alive through the button press: the default
          // mousedown would collapse it before onClick reads the selected rows.
          ? <button className="cmdlog-btn" style={S.btn} onClick={mentionLog}
              onMouseDown={(e: any) => e.preventDefault()}
              title={tr("cl.full.atTip", "Mention the log file in the composer")}
              aria-label={tr("cl.full.at", "@ to session")}>@</button>
          : null}
        <a className="cmdlog-btn" download=""
          href={apiUrl(downloadHref(L().mode === "archive"))}
          title={tr("cl.full.download")} style={{ ...S.btn, textDecoration: "none" }}>⤓</a>
      </div>
      {error ? <div style={S.err}>{error}</div> : null}
      {tabs.length > 1
        ? <div style={S.tabs}>
            {tabs.map((t, i) => (
              <button key={`${t.path}-${i}`} className="cmdlog-btn" title={t.path}
                style={{ ...S.tab, ...(t.path === activePath ? S.tabActive : {}) }}
                onClick={() => pickTab(i)}>{`#${i} ${baseNameOf(t.path) || "output"}`}</button>
            ))}
          </div>
        : null}
      {activeTab?.path ? (
        <div style={S.segHead as any}>
          <span style={S.segPath} title={activeTab.path}>{activeTab.source || activeTab.path}</span>
          <span style={S.dim}>{fmtBytes(activeTab.bytes)}</span>
        </div>
      ) : null}
      <div style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
        <div ref={scrollRef} onScroll={onScroll} style={S.logScroll}>
          <div style={{ height: topH }} />
          {mounted.map((i) => {
            const w = winsOf(file!.path).get(i);
            const text = w?.text;
            if (text == null) return <div key={i} style={{ height: winHeight(file!.path, i, est) }} />;
            // An escape cut by the previous window's end continues here: prepend it
            // so the sequence renders instead of leaking its parameters as text.
            const prevText = i > 0 ? winsOf(file!.path).get(i - 1)?.text : null;
            const shown = (prevText ? incompleteEscapeTail(prevText) : "") + text;
            return <pre key={i} data-win={i}
                ref={(node: HTMLElement | null) => { if (node) winElsRef.current.set(i, node); else winElsRef.current.delete(i); }}
                onClick={(e: any) => onWinClick(e, i)}
                style={S.winBlock}><AnsiText text={shown} /></pre>;
          })}
          <div style={{ height: bottomH }} />
        </div>
        <div style={S.jumpWrap}>
          <button className="cmdlog-btn" style={S.jumpBtn} onClick={jumpFirst}
            title={tr("cl.full.firstTip")}>{tr("cl.full.first")}</button>
          <button className="cmdlog-btn" style={S.jumpBtn} onClick={jumpLast}
            title={tr("cl.full.lastTip")}>{tr("cl.full.last")}</button>
        </div>
      </div>
    </>
  );
}

// ---------- open/toggle (shared by the toolbar button + composer entry) ----------

/** Explicit open: docks the panel expanded (clears collapse/dismissed records). */
export function openDock(): void {
  try {
    writeBlockCollapsed(CL_KEY, false);
    present(CL_KEY, `dock:${CL_ZONE}`);
  } catch { /* ignore */ }
}

/** Toggle: docked/float → close; closed → open expanded. Visible feedback always. */
export function toggleDock(): void {
  try {
    const st = presentState(CL_KEY);
    if (isSidebarDockState(st) || st.startsWith("float")) present(CL_KEY, "close");
    else openDock();
  } catch { /* ignore */ }
}

/** Composer tools row entry: small icon button toggling the dock panel. */
export function ComposerEntry() {
  ensureCss();
  const st = usePresent(CL_KEY);
  const active = st !== "closed";
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      title={tr("cl.toolbar.title", "Command log")}
      aria-label={tr("cl.toolbar.label", "Command log")}
      onClick={toggleDock}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 28, padding: 0, borderRadius: 9, cursor: "pointer", border: "1px solid " + (active ? "var(--accent, #4c8dd8)" : "transparent"), background: active ? "color-mix(in srgb, var(--accent, #4c8dd8) 14%, transparent)" : hover ? "var(--bg-hover)" : "transparent", color: active ? "var(--accent, #4c8dd8)" : hover ? "var(--text)" : "var(--text-muted, inherit)", transition: "background 0.12s, color 0.12s" }}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M7 9l3 3-3 3" />
        <path d="M13 15h4" />
      </svg>
    </button>
  );
}
