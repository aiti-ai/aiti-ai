/**
 * aiti-ppt · panel UI (JSX, built to dist/aiti-ppt.mjs by vite lib mode).
 *
 * Left: HTML source (paste / upload / load demo).
 * Right: one-slide-at-a-time preview in a script-less same-origin iframe, scaled
 *        to the panel width.
 * Bottom: export (editable / image), optional .pptx template, download link and
 *        the export summary returned by skills/ppt-deck/scripts/export.mjs.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiUrl, sendChatMessage } from "./host-shim";

const API = "/api/extensions/aiti-ppt";

const CSS = `
.ppt-mask { position: fixed; inset: 0; z-index: 2147483000; background: rgba(0,0,0,.32); display: flex; align-items: center; justify-content: center; }
.ppt-panel { width: 1100px; max-width: calc(100vw - 20px); height: min(780px, 92vh); display: flex; flex-direction: column; overflow: hidden; color-scheme: light;
  background: #ffffff; color: #1a1a1a; border: 1px solid #e0e0e0; border-radius: 12px;
  box-shadow: 0 16px 64px rgba(0,0,0,.25); font-size: 13px; line-height: 1.5; }
.ppt-embedwrap { width: 100%; height: 100%; min-height: 0; display: flex; }
.ppt-panel.embedded { width: 100%; height: 100%; max-width: none; border: none; border-radius: 0; box-shadow: none; }
.ppt-body { flex: 1; min-height: 0; display: flex; }
.ppt-work { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.ppt-lib { width: 270px; flex-shrink: 0; border-right: 1px solid #e0e0e0; background: #f8f9fb; display: flex; flex-direction: column; min-height: 0; }
.ppt-lib-top { padding: 10px; display: flex; flex-direction: column; gap: 7px; border-bottom: 1px solid #e5e7eb; }
.ppt-lib-row { display: flex; gap: 6px; align-items: center; }
.ppt-lib-row .ppt-btn { padding: 4px 9px; font-size: 11.5px; }
.ppt-lib-input { flex: 1; min-width: 0; padding: 5px 8px; border: 1px solid #d8d8d8; border-radius: 6px; font-size: 12px; background: #fff; color: #1a1a1a; outline: none; }
.ppt-lib-input:focus { border-color: #245bce; }
.ppt-lib-filters { display: flex; gap: 5px; flex-wrap: wrap; }
.ppt-lib-list { flex: 1; min-height: 0; overflow: auto; padding: 6px; }
.ppt-lib-item { padding: 7px 9px; border-radius: 7px; cursor: pointer; border: 1px solid transparent; margin-bottom: 2px; }
.ppt-lib-item:hover { background: #eef2f9; }
.ppt-lib-item.on { background: #e3ecff; border-color: #b8ccf8; }
.ppt-lib-name { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #1a1a1a; }
.ppt-lib-meta { font-size: 11px; color: #7b8494; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-lib-foot { border-top: 1px solid #e5e7eb; padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; }
.ppt-lib-chips { display: flex; gap: 5px; flex-wrap: wrap; }
.ppt-cap { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; background: #f1f3f6; color: #9aa3b2; border: 1px solid #e5e7eb; }
.ppt-cap.ok { background: #eaf7ee; color: #15803d; border-color: #c9ebd4; }
@media (max-width: 900px) {
  .ppt-body { flex-direction: column; }
  .ppt-lib { width: auto; max-height: 38vh; border-right: none; border-bottom: 1px solid #e0e0e0; }
}
.ppt-head { display: flex; align-items: center; gap: 10px; padding: 11px 16px; border-bottom: 1px solid #e0e0e0; flex-shrink: 0; background: #f7f7f7; }
.ppt-title { font-size: 14px; font-weight: 700; }
.ppt-sub { color: #888; font-size: 11.5px; }
.ppt-x { margin-left: auto; border: none; background: none; cursor: pointer; color: #888; font-size: 16px; line-height: 1; padding: 4px 6px; border-radius: 6px; }
.ppt-x:hover { background: #eee; color: #1a1a1a; }
.ppt-bar { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid #e0e0e0; flex-wrap: wrap; flex-shrink: 0; }
.ppt-btn { display: inline-flex; align-items: center; gap: 5px; padding: 5px 12px; border: 1px solid #d8d8d8; border-radius: 7px; cursor: pointer;
  background: #ffffff; color: #1a1a1a; font-size: 12.5px; font-weight: 500; white-space: nowrap; }
.ppt-btn:hover { background: #f0f0f0; }
.ppt-btn:disabled { opacity: .5; cursor: not-allowed; }
.ppt-btn.primary { background: #245bce; border-color: #245bce; color: #fff; }
.ppt-btn.primary:hover { background: #1d4ed8; }
.ppt-sel { padding: 5px 8px; border: 1px solid #d8d8d8; border-radius: 7px; background: #ffffff; color: #1a1a1a; font-size: 12.5px; }
.ppt-chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; background: #f1f3f8; border: 1px solid #e0e0e0; font-size: 11.5px; color: #666; }
.ppt-chip b { color: #1a1a1a; font-weight: 600; }
.ppt-chip button { border: none; background: none; cursor: pointer; color: inherit; padding: 0 0 0 2px; }
.ppt-main { flex: 1; min-height: 0; display: flex; gap: 0; }
.ppt-left { flex: 1 1 46%; min-width: 0; display: flex; flex-direction: column; border-right: 1px solid #e0e0e0; }
.ppt-right { flex: 1 1 54%; min-width: 0; display: flex; flex-direction: column; background: #f4f6fb; }
.ppt-ta { flex: 1; min-height: 0; width: 100%; box-sizing: border-box; resize: none; padding: 12px 14px; border: none; outline: none;
  background: #ffffff; color: #1a1a1a; font: 12px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.ppt-pvhead { display: flex; align-items: center; gap: 8px; padding: 7px 12px; border-bottom: 1px solid #e0e0e0; flex-shrink: 0; }
.ppt-pvhead .ppt-btn { padding: 2px 9px; }
.ppt-pvhead .ppt-count { font-size: 11.5px; color: #777; }
.ppt-framewrap { flex: 1; min-height: 0; overflow: auto; padding: 12px; }
.ppt-frame { display: block; width: 100%; border: 1px solid #d8d8d8; border-radius: 8px; background: #fff; }
.ppt-foot { flex-shrink: 0; border-top: 1px solid #e0e0e0; padding: 8px 14px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-height: 38px; }
.ppt-msg { font-size: 12px; }
.ppt-msg.ok { color: #16a34a; }
.ppt-msg.err { color: #dc2626; white-space: pre-wrap; word-break: break-word; max-height: 72px; overflow: auto; }
.ppt-msg.warn { color: #d97706; }
.ppt-muted { color: #888; font-size: 11.5px; }
.ppt-link { color: #245bce; font-weight: 600; text-decoration: none; }
.ppt-link:hover { text-decoration: underline; }
.ppt-spin { display: inline-block; width: 11px; height: 11px; border: 2px solid rgba(255,255,255,.4); border-top-color: #fff; border-radius: 50%; animation: ppt-spin .8s linear infinite; }
@keyframes ppt-spin { to { transform: rotate(360deg); } }
.ppt-present { position: fixed; inset: 0; z-index: 2147483600; background: #0b0d12; color: #e5e7eb; display: flex; flex-direction: column; }
.ppt-present-top { height: 44px; display: flex; align-items: center; gap: 12px; padding: 0 14px; background: #11141b; border-bottom: 1px solid #232a36; flex-shrink: 0; }
.ppt-present-count { font-size: 12px; color: #9aa4b2; font-variant-numeric: tabular-nums; }
.ppt-present-hint { font-size: 11.5px; color: #68717f; }
.ppt-present-actions { margin-left: auto; display: flex; gap: 8px; }
.ppt-present-actions .ppt-btn { background: #1a202b; color: #e5e7eb; border-color: #2c3543; }
.ppt-present-actions .ppt-btn:hover { background: #232c3a; }
.ppt-present-stage { flex: 1; min-height: 0; position: relative; }
.ppt-present-stage iframe { display: block; width: 100%; height: 100%; border: none; background: #0b0d12; }
.ppt-nav { position: absolute; top: 50%; transform: translateY(-50%); width: 42px; height: 42px; border-radius: 50%; border: 1px solid rgba(255,255,255,.18); background: rgba(15,20,28,.75); color: #fff; font-size: 22px; line-height: 1; cursor: pointer; opacity: .55; }
.ppt-nav:hover { opacity: 1; }
.ppt-nav.left { left: 14px; }
.ppt-nav.right { right: 14px; }
.ppt-notes { flex-shrink: 0; max-height: 28vh; overflow: auto; padding: 10px 16px; background: #11141b; border-top: 1px solid #232a36; font-size: 13px; line-height: 1.6; white-space: pre-wrap; color: #c9d1dc; }
.ppt-progress { height: 3px; background: #232a36; flex-shrink: 0; }
.ppt-progress > div { height: 100%; background: #4f8cff; transition: width .25s ease; }
.ppt-airow { display: flex; align-items: center; gap: 8px; padding: 9px 14px; border-bottom: 1px solid #e0e0e0; background: #f8faff; flex-wrap: wrap; }
.ppt-aiinput { flex: 1; min-width: 220px; padding: 6px 10px; border: 1px solid #d8d8d8; border-radius: 7px; font-size: 12.5px; outline: none; background: #fff; color: #1a1a1a; }
.ppt-aiinput:focus { border-color: #245bce; box-shadow: 0 0 0 2px rgba(36,91,206,.15); }
.ppt-aihint { font-size: 11.5px; color: #6b7280; }
.ppt-tabs { display: flex; gap: 4px; padding: 6px 10px 0; border-bottom: 1px solid #e0e0e0; background: #fafafa; flex-shrink: 0; }
.ppt-tab { padding: 5px 12px; border: 1px solid transparent; border-bottom: none; border-radius: 7px 7px 0 0; cursor: pointer; background: none; font-size: 12.5px; color: #666; }
.ppt-tab.on { background: #fff; border-color: #e0e0e0; color: #1a1a1a; font-weight: 600; }
.ppt-narr { flex: 1; min-height: 0; overflow: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; background: #fff; }
.ppt-narr-row { border: 1px solid #e5e7eb; border-radius: 8px; padding: 8px 10px; background: #fbfcfe; }
.ppt-narr-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; font-size: 12px; }
.ppt-narr-head input[type=number] { width: 64px; padding: 2px 6px; border: 1px solid #d8d8d8; border-radius: 5px; }
.ppt-narr-row textarea { width: 100%; box-sizing: border-box; min-height: 52px; resize: vertical; padding: 6px 8px; border: 1px solid #d8d8d8; border-radius: 6px; font: 12px/1.6 inherit; color: #1a1a1a; background: #fff; }
.ppt-narr-actions { display: flex; gap: 8px; align-items: center; padding-top: 2px; flex-wrap: wrap; }
.ppt-btn.on { background: #245bce; border-color: #245bce; color: #fff; }
.ppt-dock { flex-shrink: 0; border-top: 1px solid #e0e0e0; background: #fafbfd; display: flex; flex-direction: column; max-height: 320px; }
.ppt-dock-tabs { display: flex; gap: 4px; align-items: center; padding: 4px 10px 0; }
.ppt-dock-body { padding: 8px 12px 10px; display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap; overflow: auto; min-height: 0; }
.ppt-dock-body .ppt-aiinput { flex: 1; }
.ppt-dock .ppt-narr-head, .ppt-dock .ppt-narr-actions { width: 100%; }
.ppt-fixmask { position: fixed; inset: 0; z-index: 2147483500; background: rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center; }
.ppt-fixbox { width: min(580px, calc(100vw - 24px)); background: #fff; color: #1a1a1a; border-radius: 12px; box-shadow: 0 16px 64px rgba(0,0,0,.3); padding: 16px 18px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
.ppt-fixhead { display: flex; align-items: center; gap: 8px; }
.ppt-fixhead b { font-size: 14px; }
.ppt-fixhead .ppt-x { margin-left: auto; }
.ppt-fixopt { display: flex; align-items: center; gap: 8px; cursor: pointer; font-size: 13px; }
.ppt-fixactions { display: flex; justify-content: flex-end; gap: 8px; }
.ppt-narr-ta { flex: 1 1 100%; width: 100%; box-sizing: border-box; min-height: 70px; resize: vertical; padding: 7px 9px; border: 1px solid #d8d8d8; border-radius: 7px; font: 12px/1.6 inherit; color: #1a1a1a; background: #fff; }
@media (max-width: 860px) { .ppt-main { flex-direction: column; } .ppt-left { border-right: none; border-bottom: 1px solid #e0e0e0; flex-basis: 45%; } }
`;

const PREVIEW_CSS = `
html, body { margin: 0 !important; padding: 0 !important; background: #eef1f7 !important; overflow: hidden !important; }
.slide { visibility: hidden !important; position: absolute !important; left: 0 !important; top: 0 !important; }
.slide.__ppt_sel__ { visibility: visible !important; transform-origin: top left !important; }
`;

const PRESENT_CSS = `
html, body { margin: 0 !important; padding: 0 !important; background: #0b0d12 !important; overflow: hidden !important; }
.slide { visibility: hidden !important; position: absolute !important; left: 0 !important; top: 0 !important; }
.slide.__ppt_sel__ { visibility: visible !important; transform-origin: top left !important; }
@keyframes ppt-enter { from { opacity: 0; } to { opacity: 1; } }
.slide.__ppt_anim__ { animation: ppt-enter .32s ease; }
`;

const STYLE_ID = "aiti-ppt-styles";
function ensureStyles(): void {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const el = document.createElement("style");
  el.id = STYLE_ID;
  el.textContent = CSS;
  document.head.appendChild(el);
}

const SAMPLE = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; }
  .slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #fff; padding: 120px; }
  .cover { background: linear-gradient(135deg, #1a1a2e, #0f3460); color: #fff; display: flex; flex-direction: column; justify-content: center; }
  .cover h1 { font-size: 110px; line-height: 1.15; }
  .cover p { font-size: 42px; color: #a8b2d1; margin-top: 40px; }
  h2 { font-size: 72px; color: #0f3460; margin-bottom: 60px; }
  li { font-size: 44px; line-height: 1.8; margin-left: 60px; }
</style></head><body>
  <section class="slide cover" data-pptx-notes="open"><h1>HTML → PPTX</h1><p>AI 写演示，工具链导出</p></section>
  <section class="slide"><h2>一条流水线</h2><ul><li>写 1920x1080 的 .slide</li><li>校验溢出与越界</li><li>导出可编辑 PPTX</li></ul></section>
</body></html>`;

type Status = { skill: { dir: string; source: string } | null; versions: Record<string, string> | null };
type ExportResult = { id: string; name: string; size: number; summary: { slides?: number; textRuns?: number; pictures?: number; tables?: number; mediaBytes?: number; durationMs?: number; mode?: string } | null };

function fmtBytes(n?: number): string {
  if (!n) return "0 B";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(2) + " MB";
}

function countSlides(html: string): number {
  try {
    return new DOMParser().parseFromString(html, "text/html").querySelectorAll(".slide").length;
  } catch {
    return 0;
  }
}

// ---------- narration (embedded in the deck HTML) ----------
const NARRATION_ID = "aiti-ppt-narration";

function readNarrationBlock(html: string): any | null {
  const m = html.match(new RegExp(`<script[^>]*id=["']${NARRATION_ID}["'][^>]*>([\\s\\S]*?)</script>`, "i"));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function writeNarrationBlock(html: string, narration: any): string {
  const block = `<script type="application/json" id="${NARRATION_ID}">\n${JSON.stringify(narration, null, 2)}\n</script>`;
  const re = new RegExp(`<script[^>]*id=["']${NARRATION_ID}["'][^>]*>[\\s\\S]*?</script>`, "i");
  if (re.test(html)) return html.replace(re, block);
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${block}\n</body>`);
  return html + "\n" + block;
}

function autoNarration(html: string): any {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const slides = [...doc.querySelectorAll(".slide")];
  return {
    version: 1,
    voice: "",
    rate: 1,
    slides: slides.map((s) => ({
      text: [...s.querySelectorAll("h1,h2,h3,p,li,td")].map((e) => (e.textContent || "").replace(/\s+/g, " ").trim()).filter((t, i, a) => t && a.indexOf(t) === i).join("。").slice(0, 600),
      durationMs: 0,
    })),
  };
}

function normalizeNarration(n: any, count: number): any {
  const slides = Array.isArray(n?.slides) ? n.slides : [];
  return {
    version: 1,
    voice: typeof n?.voice === "string" ? n.voice : "",
    rate: Number(n?.rate) > 0 ? Number(n.rate) : 1,
    slides: Array.from({ length: count }, (_v, i) => {
      const s = slides[i] || {};
      return {
        text: typeof s.text === "string" ? s.text : "",
        durationMs: Number(s.durationMs) > 0 ? Math.round(Number(s.durationMs)) : 0,
        ...(s.audio ? { audio: String(s.audio) } : {}),
        ...(s.subtitle ? { subtitle: String(s.subtitle) } : {}),
      };
    }),
  };
}

/** Split text at [[pause ...]] markers (same semantics as the toolkit). */
function segmentText(text: string): Array<{ text?: string; pause?: number }> {
  const re = /\[\[\s*pause(?:\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s)?)?\s*\]\]/gi;
  const out: Array<{ text?: string; pause?: number }> = [];
  let last = 0;
  for (const m of String(text || "").matchAll(re)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    let ms = 1000;
    if (m[1] != null) { const v = Number(m[1]); const u = (m[2] || (v < 100 ? "s" : "ms")).toLowerCase(); ms = u === "s" ? v * 1000 : v; }
    out.push({ pause: Math.round(ms) });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export function PptPanel({ onClose, cwd, filePath, embedded }: { onClose?: () => void; cwd?: string; filePath?: string; embedded?: boolean }) {
  ensureStyles();
  const [html, setHtml] = useState(SAMPLE);
  const [mode, setMode] = useState<"editable" | "image">("editable");
  const [slideIndex, setSlideIndex] = useState(0);
  const [status, setStatus] = useState<Status | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState("");
  const [template, setTemplate] = useState<{ name: string; base64: string } | null>(null);
  const [aiText, setAiText] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [deckPath, setDeckPath] = useState(String(filePath || ""));
  const [dirty, setDirty] = useState(false);
  const [stale, setStale] = useState(false);
  const [dockTab, setDockTab] = useState<"" | "narration" | "ai">("");
  const [narration, setNarration] = useState<any | null>(null);
  const [narrMsg, setNarrMsg] = useState("");
  const [asrAsk, setAsrAsk] = useState<{ index: number; rel: string } | null>(null);
  const [asrBusy, setAsrBusy] = useState(false);
  const [autoPlay, setAutoPlay] = useState(false);
  const [videoBusy, setVideoBusy] = useState(false);
  const [videoMsg, setVideoMsg] = useState("");
  const [pubTarget, setPubTarget] = useState<"local" | "github-pages" | "edgeone">("local");
  const [pubBusy, setPubBusy] = useState(false);
  const [pubMsg, setPubMsg] = useState("");
  const [pubConfirm, setPubConfirm] = useState(false);
  const [fixDialog, setFixDialog] = useState<null | { kind: "import" | "export"; sourcePath?: string; sourceBase64?: string; sourceName?: string; outputPath: string; useAi?: boolean }>(null);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [wsDir, setWsDir] = useState("");
  const [decks, setDecks] = useState<any[]>([]);
  const [libSearch, setLibSearch] = useState("");
  const [libFilter, setLibFilter] = useState<"all" | "narration" | "audio">("all");
  const [caps, setCaps] = useState<any>(null);
  const [wsAdding, setWsAdding] = useState(false);
  const [wsPath, setWsPath] = useState("");
  const [libBusy, setLibBusy] = useState(false);
  const [libMsg, setLibMsg] = useState("");
  const [batchMsg, setBatchMsg] = useState("");
  const autoTokenRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const dirtyRef = useRef(false);
  const esRef = useRef<EventSource | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const [previewW, setPreviewW] = useState(0);
  const [presenting, setPresenting] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [presentNotes, setPresentNotes] = useState("");
  const presentFrameRef = useRef<HTMLIFrameElement | null>(null);
  const presentStageRef = useRef<HTMLDivElement | null>(null);
  const wheelLockRef = useRef(0);
  const slideCountRef = useRef(0);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const slideCount = useMemo(() => countSlides(html), [html]);
  const current = Math.min(slideIndex, Math.max(0, slideCount - 1));
  useEffect(() => { slideCountRef.current = slideCount; }, [slideCount]);

  useEffect(() => {
    fetch(apiUrl(API + "/status")).then((r) => r.json()).then(setStatus).catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setPreviewW(Math.max(160, el.clientWidth - 24));
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => { ro?.disconnect(); window.removeEventListener("resize", measure); };
  }, []);

  const applyPreview = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    const slides = doc.querySelectorAll(".slide");
    // Decks can be 1920x1080 (authored) or 960x540 (imported from PPTX): scale by the
    // first slide's real width, measured with transforms temporarily disabled.
    let baseW = 1920;
    const first = slides[0] as HTMLElement | undefined;
    if (first) {
      const prev = first.style.transform;
      first.style.transform = "none";
      const w = first.getBoundingClientRect().width;
      first.style.transform = prev;
      if (w > 0) baseW = w;
    }
    const scale = previewW > 0 ? previewW / baseW : 1;
    slides.forEach((node, i) => {
      const el = node as HTMLElement;
      const on = i === current;
      el.classList.toggle("__ppt_sel__", on);
      el.style.transform = on ? `scale(${scale})` : "";
    });
  }, [current, previewW]);

  useEffect(() => { applyPreview(); }, [applyPreview, html]);

  /** Keyboard navigation shared by the parent window and the presentation iframe. */
  const presentKey = useCallback((e: KeyboardEvent) => {
    const k = e.key;
    if (k === "Escape") { stopAuto(); setPresenting(false); return; }
    if (k === "ArrowRight" || k === "ArrowDown" || k === "PageDown" || k === " ") {
      e.preventDefault();
      stopAuto();
      setSlideIndex((i) => Math.min(slideCountRef.current - 1, i + 1));
      return;
    }
    if (k === "ArrowLeft" || k === "ArrowUp" || k === "PageUp") {
      e.preventDefault();
      stopAuto();
      setSlideIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (k === "Home") { stopAuto(); setSlideIndex(0); return; }
    if (k === "End") { stopAuto(); setSlideIndex(slideCountRef.current - 1); return; }
    if (k.toLowerCase() === "n") setShowNotes((v) => !v);
    if (k.toLowerCase() === "a") toggleAuto();
  }, []);

  useEffect(() => {
    if (!presenting) return;
    window.addEventListener("keydown", presentKey);
    return () => window.removeEventListener("keydown", presentKey);
  }, [presenting, presentKey]);

  useEffect(() => { if (!presenting) stopAuto(); }, [presenting]);

  /** Wheel navigation in presentation mode (debounced trackpad gestures). */
  const presentWheel = useCallback((e: WheelEvent) => {
    const dy = e.deltaY || e.deltaX;
    if (!dy || Math.abs(dy) < 6) return;
    e.preventDefault();
    const now = Date.now();
    if (now - wheelLockRef.current < 420) return;
    wheelLockRef.current = now;
    stopAuto();
    if (dy > 0) setSlideIndex((i) => Math.min(slideCountRef.current - 1, i + 1));
    else setSlideIndex((i) => Math.max(0, i - 1));
  }, []);

  useEffect(() => {
    if (!presenting) return;
    window.addEventListener("wheel", presentWheel, { passive: false });
    return () => window.removeEventListener("wheel", presentWheel);
  }, [presenting, presentWheel]);

  /** One slide at a time in the presentation iframe, scaled to fit and centered. */
  const applyPresent = useCallback(() => {
    const doc = presentFrameRef.current?.contentDocument;
    const stage = presentStageRef.current;
    if (!doc || !stage) return;
    const slides = doc.querySelectorAll(".slide");
    if (!slides.length) return;
    const availW = stage.clientWidth;
    const availH = stage.clientHeight;
    let baseW = 1920;
    let baseH = 1080;
    const first = slides[0] as HTMLElement;
    const prevTransform = first.style.transform;
    first.style.transform = "none";
    const fr = first.getBoundingClientRect();
    first.style.transform = prevTransform;
    if (fr.width > 0) { baseW = fr.width; baseH = fr.height; }
    const scale = Math.min(availW / baseW, availH / baseH);
    const left = Math.max(0, Math.round((availW - baseW * scale) / 2));
    const top = Math.max(0, Math.round((availH - baseH * scale) / 2));
    slides.forEach((node, i) => {
      const el = node as HTMLElement;
      const on = i === current;
      el.classList.toggle("__ppt_sel__", on);
      if (on) {
        el.style.transform = `scale(${scale})`;
        el.style.left = left + "px";
        el.style.top = top + "px";
        el.classList.remove("__ppt_anim__");
        void el.offsetWidth;
        el.classList.add("__ppt_anim__");
        setPresentNotes(el.getAttribute("data-pptx-notes") || "");
      } else {
        el.style.transform = "";
        el.style.left = "";
        el.style.top = "";
      }
    });
  }, [current]);

  useEffect(() => {
    if (!presenting) return;
    const stage = presentStageRef.current;
    if (!stage) return;
    const ro = new ResizeObserver(() => applyPresent());
    ro.observe(stage);
    return () => ro.disconnect();
  }, [presenting, applyPresent]);

  const readFile = (file: File, as: "text" | "data"): Promise<string> =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ""));
      r.onerror = () => reject(r.error);
      if (as === "text") r.readAsText(file);
      else r.readAsDataURL(file);
    });

  async function loadDemo() {
    setError("");
    try {
      const d = await fetch(apiUrl(API + "/demo")).then((r) => r.json());
      if (!d.ok) throw new Error(d.error || "demo unavailable");
      setHtml(d.html);
      setSlideIndex(0);
    } catch (e) {
      setError("加载示例失败：" + ((e as Error).message || e));
    }
  }

  async function importPptx(file: File) {
    setImporting(true);
    setError("");
    setResult(null);
    try {
      const dataUrl = await readFile(file, "data");
      const base64 = dataUrl.split(",")[1] || "";
      const r = await fetch(apiUrl(API + "/import"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ base64, name: file.name }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `import failed (HTTP ${r.status})`);
      setHtml(d.html);
      setSlideIndex(0);
      let createdPath = "";
      if (wsDir || cwd) {
        try { createdPath = (await createDeckFromHtml(d.html, file.name.replace(/\.pptx$/i, "") + ".ppt.html")) || ""; } catch { /* keep the editor content */ }
      }
      if (createdPath) setFixDialog({ kind: "import", sourceBase64: base64, sourceName: file.name, outputPath: createdPath, useAi: false });
    } catch (e) {
      setError("导入失败：" + ((e as Error).message || e));
    } finally {
      setImporting(false);
    }
  }

  /** Persist the deck to its project file, creating a visible *.ppt.html in CWD when needed. */
  async function persistDeck(): Promise<string | null> {
    if (deckPath) {
      const r = await fetch(apiUrl(API + "/deck"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: deckPath, html }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `save failed (HTTP ${r.status})`);
      setDirty(false);
      return deckPath;
    }
    if (!cwd) return null;
    const r = await fetch(apiUrl(API + "/deck"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html, cwd }) });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) throw new Error((d && d.error) || `create failed (HTTP ${r.status})`);
    setDeckPath(String(d.path));
    void watchDeck(String(d.path));
    return String(d.path);
  }

  /** Hand the instruction to the chat agent (same outlet as the user's input). */
  async function sendToAi() {
    const instruction = aiText.trim();
    if (!instruction) return;
    setAiBusy(true);
    setError("");
    try {
      // Save first so the agent always edits the current version.
      const target = await persistDeck();
      const context = target
        ? `文件：${target}`
        : `HTML：\n\`\`\`html\n${html.slice(0, 120000)}\n\`\`\``;
      const scope = `整份演示（共 ${slideCount} 页；如果要求里指定了页码，只改那页）`;
      const message = `[aiti-ppt] 调整演示文稿\n${context}\n范围：${scope}\n要求：${instruction}\n\n如果有文件路径，请直接编辑并保存该文件，完成后回复 done；否则请返回完整的新 HTML。`;
      sendChatMessage(message, "followUp");
      setAiText("");

    } catch (e) {
      setError("AI 发送失败：" + ((e as Error).message || e));
    } finally {
      setAiBusy(false);
    }
  }

  /** Follow the project file: the AI saves it, the panel updates (SSE over fs.watch). */
  async function watchDeck(p: string) {
    esRef.current?.close();
    try {
      // Opaque token in the SSE URL: a real filesystem path must never enter a URL.
      const tr = await fetch(apiUrl(API + "/deck/watch-token"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: p }) });
      const td = await tr.json().catch(() => null);
      if (!td || !td.ok) return;
      const es = new EventSource(apiUrl(API + "/deck/events?token=" + encodeURIComponent(td.token)));
      es.onmessage = (ev: MessageEvent) => {
        try {
          const d = JSON.parse(ev.data);
          if (!d || !d.html) return;
          // Never clobber unsaved edits or text being typed right now.
          if (document.activeElement === taRef.current || dirtyRef.current) { setStale(true); return; }
          setHtml(String(d.html));
          setStale(false);
        } catch { /* ignore malformed frame */ }
      };
      esRef.current = es;
    } catch { /* watch unavailable: the manual reload button remains */ }
  }

  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);
  useEffect(() => () => { esRef.current?.close(); esRef.current = null; }, []);

  async function loadDeck(p: string) {
    setError("");
    try {
      const r = await fetch(apiUrl(API + "/deck/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: p }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      setHtml(d.html);
      setDeckPath(d.path);
      setSlideIndex(0);
      setDirty(false);
      setStale(false);
      void watchDeck(d.path);
    } catch (e) {
      setError("打开失败：" + ((e as Error).message || e));
    }
  }

  useEffect(() => { if (filePath) loadDeck(filePath); }, [filePath]);

  // ---------- workspace / deck library ----------
  async function loadWorkspaces() {
    try {
      const r = await fetch(apiUrl(API + "/workspaces/list"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ current: cwd }) });
      const d = await r.json().catch(() => null);
      const dirs: string[] = (d && d.dirs) || (cwd ? [cwd] : []);
      setWorkspaces(dirs);
      setWsDir((cur) => cur || dirs[0] || "");
    } catch { /* no library */ }
  }

  async function refreshLibrary(dir?: string) {
    const target = dir || wsDir;
    if (!target) return;
    setLibBusy(true);
    try {
      const r = await fetch(apiUrl(API + "/library"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir: target }) });
      const d = await r.json().catch(() => null);
      if (d && d.ok) setDecks(d.decks || []);
      else setLibMsg((d && d.error) || `HTTP ${r.status}`);
    } finally {
      setLibBusy(false);
    }
  }

  async function addWorkspace() {
    const dir = wsPath.trim();
    if (!dir) return;
    const r = await fetch(apiUrl(API + "/workspaces"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir }) });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) { setLibMsg((d && d.error) || "添加失败"); return; }
    setWorkspaces(d.dirs || []);
    setWsDir(dir);
    setWsAdding(false);
    setWsPath("");
    setLibMsg("");
  }

  useEffect(() => {
    void loadWorkspaces();
    fetch(apiUrl(API + "/capabilities")).then((r) => r.json()).then(setCaps).catch(() => setCaps(null));
  }, [cwd]);

  useEffect(() => { if (wsDir) void refreshLibrary(wsDir); }, [wsDir]);

  const filteredDecks = useMemo(() => decks.filter((d) => {
    const q = libSearch.trim().toLowerCase();
    if (q && !String(d.name).toLowerCase().includes(q) && !String(d.path).toLowerCase().includes(q)) return false;
    if (libFilter === "narration" && !d.narration) return false;
    if (libFilter === "audio" && !d.audio) return false;
    return true;
  }), [decks, libSearch, libFilter]);

  /** Create a visible *.ppt.html in the workspace from raw HTML and open it. */
  async function createDeckFromHtml(content: string, name?: string) {
    const dir = wsDir || cwd;
    if (!dir) { setHtml(content); return; }
    const r = await fetch(apiUrl(API + "/deck"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html: content, cwd: dir, name }) });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
    await loadDeck(d.path);
    await refreshLibrary();
    return String(d.path);
  }

  async function exportAll() {
    const list = filteredDecks.map((d) => d.path);
    if (!list.length) return;
    setBatchMsg(`导出 ${list.length} 份…`);
    try {
      const r = await fetch(apiUrl(API + "/export-batch"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deckPaths: list }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) {
        const ok = (d && d.results ? d.results.filter((x: any) => x.ok).length : 0);
        setBatchMsg(`批量导出失败（${ok}/${list.length} 成功）`);
        return;
      }
      setBatchMsg(`批量导出完成：${list.length} 份 → 各自目录下的 .pptx`);
      await refreshLibrary();
    } catch (e) {
      setBatchMsg("批量导出失败：" + ((e as Error).message || e));
    }
  }


  async function saveNow() {
    setError("");
    try { await persistDeck(); } catch (e) { setError("保存失败：" + ((e as Error).message || e)); }
  }

  async function reloadDeck() {
    if (deckPath) await loadDeck(deckPath);
  }

  // ---------- narration editor ----------
  function openNarration() {
    setNarration((n: any) => n || normalizeNarration(readNarrationBlock(html) || autoNarration(html), slideCount));
    setDockTab("narration");
    setNarrMsg("");
  }

  function patchNarr(i: number, patch: Record<string, unknown>) {
    setNarration((n: any) => (n ? { ...n, slides: n.slides.map((s: any, j: number) => (j === i ? { ...s, ...patch } : s)) } : n));
  }

  function saveNarration() {
    if (!narration) return;
    setHtml(writeNarrationBlock(html, normalizeNarration(narration, slideCount)));
    setDirty(true);
    setNarrMsg("已写入 HTML · 点底部「保存」写回文件");
  }

  async function uploadAudio(i: number, file: File) {
    setNarrMsg("");
    try {
      const target = deckPath || (await persistDeck());
      if (!target) throw new Error("需要工作区才能保存语音文件");
      const dataUrl = await readFile(file, "data");
      const r = await fetch(apiUrl(API + "/audio"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deckPath: target, name: file.name, mime: file.type, base64: dataUrl.split(",")[1] || "" }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      patchNarr(i, { audio: d.rel });
      setAsrAsk({ index: i, rel: d.rel });
    } catch (e) {
      setNarrMsg("语音上传失败：" + ((e as Error).message || e));
    }
  }

  async function runAsr() {
    if (!asrAsk || !deckPath) return;
    setAsrBusy(true);
    try {
      const r = await fetch(apiUrl(API + "/asr"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deckPath, rel: asrAsk.rel }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const text = String(d.text || "").trim();
      const cur = narration?.slides?.[asrAsk.index] || {};
      patchNarr(asrAsk.index, { subtitle: text, ...(cur.text ? {} : { text }) });
      setNarrMsg(`ASR 完成（${d.label || d.provider || "asr"}）：${text.slice(0, 80)}`);
      setAsrAsk(null);
    } catch (e) {
      setNarrMsg("ASR 失败：" + ((e as Error).message || e));
    } finally {
      setAsrBusy(false);
    }
  }

  // ---------- auto presentation ----------
  async function fetchAudioUrl(rel: string): Promise<string | null> {
    if (!deckPath) return null;
    try {
      const r = await fetch(apiUrl(API + "/audio/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deckPath, rel }) });
      if (!r.ok) return null;
      return URL.createObjectURL(await r.blob());
    } catch {
      return null;
    }
  }

  function playUrl(url: string): Promise<void> {
    return new Promise((resolve) => {
      const a = new Audio(url);
      audioRef.current = a;
      a.onended = () => resolve();
      a.onerror = () => resolve();
      a.play().catch(() => resolve());
    });
  }

  async function speakText(text: string, token: number): Promise<void> {
    for (const seg of segmentText(text)) {
      if (token !== autoTokenRef.current) return;
      if (seg.pause) { await new Promise((r) => setTimeout(r, seg.pause)); continue; }
      const t = (seg.text || "").trim();
      if (!t) continue;
      try {
        const r = await fetch(apiUrl(API + "/tts"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: t }) });
        if (r.ok) {
          const url = URL.createObjectURL(await r.blob());
          await playUrl(url);
          URL.revokeObjectURL(url);
          continue;
        }
      } catch { /* fall through to browser TTS */ }
      if (typeof speechSynthesis !== "undefined") {
        await new Promise<void>((resolve) => {
          const u = new SpeechSynthesisUtterance(t);
          u.onend = () => resolve();
          u.onerror = () => resolve();
          speechSynthesis.speak(u);
        });
      } else {
        await new Promise((r) => setTimeout(r, Math.max(800, t.length * 180)));
      }
    }
  }

  function stopAuto() {
    autoTokenRef.current++;
    setAutoPlay(false);
    try { audioRef.current?.pause(); } catch { /* ignore */ }
    audioRef.current = null;
    try { speechSynthesis?.cancel(); } catch { /* ignore */ }
  }

  async function autoRun(i: number, token: number): Promise<void> {
    if (token !== autoTokenRef.current) return;
    if (i >= slideCount) { setAutoPlay(false); return; }
    setSlideIndex(i);
    const n = (narration?.slides || readNarrationBlock(html)?.slides || [])[i] || {};
    const t0 = Date.now();
    if (n.audio) {
      const url = await fetchAudioUrl(n.audio);
      if (url) { await playUrl(url); URL.revokeObjectURL(url); }
    } else if (n.text) {
      await speakText(n.text, token);
    }
    if (token !== autoTokenRef.current) return;
    const dur = Number(n.durationMs) || (n.text || n.audio ? 500 : 5000);
    const left = dur - (Date.now() - t0);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    if (token !== autoTokenRef.current) return;
    await autoRun(i + 1, token);
  }

  function toggleAuto() {
    if (autoPlay) { stopAuto(); return; }
    const n = narration || readNarrationBlock(html) || normalizeNarration(autoNarration(html), slideCount);
    setNarration(n);
    const token = ++autoTokenRef.current;
    setAutoPlay(true);
    void autoRun(current, token);
  }

  // ---------- video / publish ----------
  async function exportVideo() {
    setVideoBusy(true);
    setVideoMsg("");
    try {
      const target = deckPath || (await persistDeck());
      if (!target) throw new Error("需要工作区来保存项目文件");
      const r = await fetch(apiUrl(API + "/video"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deckPath: target }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      setVideoMsg("视频已生成：" + d.video);
    } catch (e) {
      setVideoMsg("视频导出失败：" + ((e as Error).message || e));
    } finally {
      setVideoBusy(false);
    }
  }

  async function publishDeck(deploy: boolean) {
    setPubBusy(true);
    setPubMsg("");
    try {
      const target = deckPath || (await persistDeck());
      if (!target) throw new Error("需要工作区来保存项目文件");
      const r = await fetch(apiUrl(API + "/publish"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deckPath: target, target: pubTarget, deploy }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      setPubMsg((deploy ? "已发布：" : "站点已生成：") + d.dir);
      setPubConfirm(false);
    } catch (e) {
      setPubMsg("发布失败：" + ((e as Error).message || e));
    } finally {
      setPubBusy(false);
    }
  }

  async function exportDeck() {
    setExporting(true);
    setError("");
    setResult(null);
    try {
      const r = await fetch(apiUrl(API + "/export"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ html, mode, deckPath: deckPath || undefined, template: template ? { name: template.name, base64: template.base64 } : undefined }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `export failed (HTTP ${r.status})`);
      setResult(d);
      if (d.savedPath && deckPath) setFixDialog({ kind: "export", sourcePath: deckPath, outputPath: String(d.savedPath), useAi: false });
    } catch (e) {
      setError((e as Error).message || String(e));
    } finally {
      setExporting(false);
    }
  }

  /** Optional post-import/export repair: @ both files to the chat agent. */
  async function runFixAi() {
    if (!fixDialog) return;
    setError("");
    try {
      let sourcePath = fixDialog.sourcePath || "";
      if (!sourcePath && fixDialog.sourceBase64) {
        const r = await fetch(apiUrl(API + "/source"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deckPath: fixDialog.outputPath, name: fixDialog.sourceName, base64: fixDialog.sourceBase64 }),
        });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
        sourcePath = String(d.path);
      }
      if (!sourcePath) throw new Error("缺少源文件路径");
      const skill = status?.skill?.dir || "";
      const refs = skill
        ? `@${skill}/SKILL.md @${skill}/references/conversion-whitelist.md`
        : "skills/ppt-deck/SKILL.md（转换白名单见 references/conversion-whitelist.md）";
      const message = fixDialog.kind === "import"
        ? `[aiti-ppt] 导入后修复\n源文件（原始 PPTX）：@${sourcePath}\n结果文件（由该 PPTX 导入生成的 HTML，可编辑）：@${fixDialog.outputPath}\n请对比两者，修复 HTML 中丢失/错位的格式（字体、行距、表格填充与边框、颜色、位置、图片）。规范与转换白名单：${refs}\n只修改 HTML，不要改 PPTX；改完保存 HTML 并回复 done。`
        : `[aiti-ppt] 导出后修复\n源文件（HTML 演示，可编辑）：@${sourcePath}\n结果文件（由该 HTML 导出的 PPTX）：@${fixDialog.outputPath}\n请对比两者，找出导出丢失/错位的格式，并修改 HTML 源文件使其导出更接近原设计。规范与转换白名单：${refs}\n只修改 HTML；改完保存并回复 done。`;
      sendChatMessage(message, "followUp");
      setFixDialog(null);
    } catch (e) {
      setError("AI 修复发送失败：" + ((e as Error).message || e));
    }
  }

  const frameHeight = previewW > 0 ? Math.round(previewW * 9 / 16) : 360;
  const ns = (narration?.slides && narration.slides[current]) || {};
  const floatProps = embedded ? {} : {
    "data-ext-float": "1",
    "data-ext-float-key": "aiti-ppt:panel",
    "data-ext-float-dock": "right-panel",
    "data-ext-float-dock-default": "right-panel",
    "data-ext-float-w": 1280,
    "data-ext-float-h": 820,
    "data-ext-float-full": "1",
  };

  return (
    <>
    <div className={embedded ? "ppt-embedwrap" : "ppt-mask"} onClick={embedded ? undefined : onClose}>
      <div
        className={embedded ? "ppt-panel embedded" : "ppt-panel"}
        {...floatProps}
        onClick={(e: any) => e.stopPropagation()}
        style={{ fontFamily: "inherit" }}
      >
        <div className="ppt-head">
          <span className="ppt-title">PPT 导出</span>
          <span className="ppt-sub">HTML ⇄ PPTX · 可编辑 / 高保真图片</span>
          {onClose ? <button className="ppt-x" aria-label="关闭" title="关闭" onClick={onClose}>✕</button> : null}
        </div>

        <div className="ppt-body">
          {embedded ? null : (
            <aside className="ppt-lib">
              <div className="ppt-lib-top">
                <input className="ppt-lib-input" placeholder="搜索演示…" value={libSearch} onChange={(e: any) => setLibSearch((e.target as HTMLInputElement).value)} />
                <div className="ppt-lib-row">
                  <select className="ppt-sel" value={wsDir} onChange={(e: any) => setWsDir((e.target as HTMLSelectElement).value)} title={wsDir}>
                    {workspaces.map((d) => <option key={d} value={d}>{d.split("/").filter(Boolean).pop() || d}</option>)}
                  </select>
                  <button className="ppt-btn" title="添加工作区" onClick={() => setWsAdding((v) => !v)}>+</button>
                </div>
                {wsAdding ? (
                  <div className="ppt-lib-row">
                    <input className="ppt-lib-input" placeholder="/绝对路径" value={wsPath} onChange={(e: any) => setWsPath((e.target as HTMLInputElement).value)} onKeyDown={(e: any) => { if (e.key === "Enter") addWorkspace(); }} />
                    <button className="ppt-btn" onClick={addWorkspace}>添加</button>
                  </div>
                ) : null}
                <div className="ppt-lib-filters">
                  <button className={"ppt-btn" + (libFilter === "all" ? " on" : "")} onClick={() => setLibFilter("all")}>全部</button>
                  <button className={"ppt-btn" + (libFilter === "narration" ? " on" : "")} onClick={() => setLibFilter("narration")}>有解说</button>
                  <button className={"ppt-btn" + (libFilter === "audio" ? " on" : "")} onClick={() => setLibFilter("audio")}>有语音</button>
                </div>
                <div className="ppt-lib-row">
                  <label className="ppt-btn">导入 HTML
                    <input type="file" accept=".html,.htm" style={{ display: "none" }} onChange={async (e: any) => {
                      const f = (e.target as HTMLInputElement).files?.[0];
                      if (!f) return;
                      try { await createDeckFromHtml(await readFile(f, "text"), f.name.replace(/\.html?$/i, "") + ".ppt.html"); }
                      catch (err) { setLibMsg("导入失败：" + ((err as Error).message || err)); }
                      e.target.value = "";
                    }} />
                  </label>
                  <label className="ppt-btn">导入 PPTX
                    <input type="file" accept=".pptx" style={{ display: "none" }} onChange={(e: any) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) importPptx(f); e.target.value = ""; }} />
                  </label>
                </div>
              </div>
              <div className="ppt-lib-list">
                {libBusy ? <div className="ppt-muted" style={{ padding: "8px 10px" }}>加载中…</div> : null}
                {filteredDecks.map((d) => (
                  <div key={d.path} className={"ppt-lib-item" + (d.path === deckPath ? " on" : "")} title={d.path} onClick={() => { void loadDeck(d.path); }}>
                    <div className="ppt-lib-name">{String(d.name).replace(/\.ppt\.html$/i, "")}</div>
                    <div className="ppt-lib-meta">{d.slides} 页 · {new Date(Number(d.mtime)).toLocaleDateString()} {d.narration ? "· 解说" : ""}{d.audio ? " · 语音" : ""}</div>
                  </div>
                ))}
                {!filteredDecks.length && !libBusy ? <div className="ppt-muted" style={{ padding: "8px 10px" }}>没有 *.ppt.html</div> : null}
              </div>
              <div className="ppt-lib-foot">
                <div className="ppt-lib-chips">
                  {caps ? ([['工具链', caps.toolkit], ['TTS', caps.tts], ['ASR', caps.asr], ['Chrome', caps.chrome], ['ffmpeg', caps.ffmpeg], ['Video', caps.videoStudio], ['EdgeOne', caps.edgeone]] as Array<[string, boolean]>).map(([k, v]) => (
                    <span key={k} className={"ppt-cap" + (v ? " ok" : "")}>{k} {v ? "✓" : "✗"}</span>
                  )) : null}
                </div>
                <div className="ppt-lib-row">
                  <button className="ppt-btn" disabled={!filteredDecks.length} onClick={exportAll}>全部导出</button>
                  <button className="ppt-btn" title="刷新" onClick={() => refreshLibrary()}>⟳</button>
                </div>
                {libMsg ? <div className="ppt-msg err">{libMsg}</div> : null}
                {batchMsg ? <div className="ppt-muted">{batchMsg}</div> : null}
              </div>
            </aside>
          )}
          <div className="ppt-work">

        <div className="ppt-bar">
          <label className="ppt-btn">
            {importing ? "导入中…" : "导入 PPTX"}
            <input type="file" accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" style={{ display: "none" }}
              disabled={importing}
              onChange={(e: any) => {
                const f = e.target.files?.[0];
                if (f) importPptx(f);
                e.target.value = "";
              }} />
          </label>
          <label className="ppt-btn">
            选择 HTML
            <input type="file" accept=".html,.htm,text/html" style={{ display: "none" }}
              onChange={async (e: any) => {
                const f = (e.target as HTMLInputElement).files?.[0];
                if (!f) return;
                setHtml(await readFile(f, "text"));
                setSlideIndex(0);
              }} />
          </label>
          <button className="ppt-btn" onClick={loadDemo}>加载示例</button>
          <select className="ppt-sel" value={mode} onChange={(e: any) => setMode((e.target as HTMLSelectElement).value as "editable" | "image")}>
            <option value="editable">可编辑 PPTX（原生文本/形状/表格）</option>
            <option value="image">高保真图片版（截图）</option>
          </select>
          <label className="ppt-btn">
            套用模板
            <input type="file" accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" style={{ display: "none" }}
              onChange={async (e: any) => {
                const f = (e.target as HTMLInputElement).files?.[0];
                if (!f) return;
                const dataUrl = await readFile(f, "data");
                setTemplate({ name: f.name, base64: dataUrl.split(",")[1] || "" });
              }} />
          </label>
          {template ? (
            <span className="ppt-chip">模板 <b>{template.name}</b><button title="移除模板" onClick={() => setTemplate(null)}>✕</button></span>
          ) : null}
          <button className="ppt-btn primary" disabled={exporting || !html.trim()} onClick={exportDeck}>
            {exporting ? <><span className="ppt-spin" /> 导出中…</> : "导出 PPTX"}
          </button>
          <button className="ppt-btn" disabled={videoBusy} onClick={exportVideo}>{videoBusy ? "导出视频中…" : "导出视频"}</button>
          <select className="ppt-sel" value={pubTarget} onChange={(e: any) => { setPubTarget((e.target as HTMLSelectElement).value as "local" | "github-pages" | "edgeone"); setPubConfirm(false); }}>
            <option value="local">仅生成站点</option>
            <option value="github-pages">GitHub Pages</option>
            <option value="edgeone">EdgeOne</option>
          </select>
          <button className="ppt-btn" disabled={pubBusy} onClick={() => { if (pubTarget === "local" || pubConfirm) publishDeck(pubTarget !== "local"); else setPubConfirm(true); }}>
            {pubBusy ? "发布中…" : pubTarget === "local" ? "生成站点" : pubConfirm ? "确认部署" : "发布"}
          </button>
        </div>

        <div className="ppt-main">
          <div className="ppt-left">
            <textarea ref={taRef} className="ppt-ta" spellCheck={false} value={html} onChange={(e: any) => { setHtml((e.target as HTMLTextAreaElement).value); setSlideIndex(0); setDirty(true); }} />
          </div>
          <div className="ppt-right">
            <div className="ppt-pvhead">
              <button className="ppt-btn" disabled={current <= 0} onClick={() => setSlideIndex(current - 1)}>‹</button>
              <span className="ppt-count">{slideCount ? `${current + 1} / ${slideCount}` : "没有 .slide"}</span>
              <button className="ppt-btn" disabled={current >= slideCount - 1} onClick={() => setSlideIndex(current + 1)}>›</button>
              <button className="ppt-btn" disabled={!slideCount} title="播放：方向键翻页，N 备注，Esc 退出" onClick={() => setPresenting(true)}>▶ 播放</button>
              <span className="ppt-muted" style={{ marginLeft: "auto" }}>16:9 预览 · 自动缩放</span>
            </div>
            <div className="ppt-framewrap" ref={wrapRef}>
              <iframe ref={iframeRef} className="ppt-frame" title="slide preview" sandbox="allow-same-origin"
                style={{ height: frameHeight }} srcDoc={html + `<style id="__ppt_preview__">${PREVIEW_CSS}</style>`} onLoad={applyPreview} />
            </div>
          </div>
        </div>

        <div className="ppt-dock">
          <div className="ppt-dock-tabs">
            <button className={"ppt-tab" + (dockTab === "narration" ? " on" : "")} onClick={() => { if (dockTab === "narration") setDockTab(""); else openNarration(); }}>解说词</button>
            <button className={"ppt-tab" + (dockTab === "ai" ? " on" : "")} onClick={() => setDockTab(dockTab === "ai" ? "" : "ai")}>AI 调整</button>
            <span className="ppt-muted" style={{ marginLeft: "auto" }}>{dockTab ? "再次点击收起" : "解说词 / AI 二选一"}</span>
          </div>
          {dockTab === "ai" ? (
            <div className="ppt-dock-body">
              <input className="ppt-aiinput" placeholder="让 AI 调整：标题改大、换成蓝色主题、精简第 3 页文案…（发给对话执行）" value={aiText}
                onChange={(e: any) => setAiText((e.target as HTMLInputElement).value)}
                onKeyDown={(e: any) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendToAi(); } }} />
              <button className="ppt-btn primary" disabled={aiBusy || !aiText.trim()} onClick={sendToAi}>{aiBusy ? "发送中…" : "发给 AI"}</button>
              <span className="ppt-aihint">AI 会收到当前演示文件；要改某页就在要求里写页码</span>
            </div>
          ) : null}
          {dockTab === "narration" ? (
            <div className="ppt-dock-body">
              {narration ? (
                <>
                  <div className="ppt-narr-head">
                    <button className="ppt-btn" disabled={current <= 0} onClick={() => setSlideIndex(current - 1)}>‹</button>
                    <b>第 {current + 1} 页 / 共 {narration.slides.length} 页</b>
                    <button className="ppt-btn" disabled={current >= narration.slides.length - 1} onClick={() => setSlideIndex(current + 1)}>›</button>
                    <label>时长 <input type="number" min={0} step={0.5} value={ns.durationMs ? ns.durationMs / 1000 : ""} placeholder="自动"
                      onChange={(e: any) => patchNarr(current, { durationMs: Math.round(Number((e.target as HTMLInputElement).value) * 1000) || 0 })} /> s</label>
                    <label className="ppt-btn">语音<input type="file" accept="audio/*" style={{ display: "none" }}
                      onChange={(e: any) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) uploadAudio(current, f); e.target.value = ""; }} /></label>
                    {ns.audio ? <span className="ppt-chip">{ns.audio}<button onClick={() => patchNarr(current, { audio: undefined })}>✕</button></span> : null}
                  </div>
                  <textarea className="ppt-narr-ta" value={ns.text || ""} placeholder="第 N 页解说词；断句点写 [[pause 1.5]]"
                    onChange={(e: any) => patchNarr(current, { text: (e.target as HTMLTextAreaElement).value })} />
                  {ns.subtitle ? <div className="ppt-muted">字幕：{ns.subtitle}</div> : null}
                  {asrAsk && asrAsk.index === current ? (
                    <div className="ppt-narr-actions">
                      <span className="ppt-muted">是否用 ASR 识别这段语音的文字？</span>
                      <button className="ppt-btn primary" disabled={asrBusy} onClick={runAsr}>{asrBusy ? "识别中…" : "识别为字幕"}</button>
                      <button className="ppt-btn" onClick={() => setAsrAsk(null)}>跳过</button>
                    </div>
                  ) : null}
                  <div className="ppt-narr-actions">
                    <button className="ppt-btn" onClick={() => setNarration(normalizeNarration(autoNarration(html), slideCount))}>重新生成全部</button>
                    <button className="ppt-btn" onClick={() => setNarration(normalizeNarration(readNarrationBlock(html) || autoNarration(html), slideCount))}>重新读取</button>
                    <button className="ppt-btn primary" onClick={saveNarration}>保存到 HTML</button>
                    <span className="ppt-muted">{narrMsg}</span>
                  </div>
                </>
              ) : <div className="ppt-muted">无解说词</div>}
            </div>
          ) : null}
        </div>

        <div className="ppt-foot">
          {videoMsg ? <span className="ppt-muted">{videoMsg}</span> : null}
          {pubMsg ? <span className="ppt-muted">{pubMsg}</span> : null}
          {deckPath ? (
            <span className="ppt-muted">
              {deckPath}{dirty ? " · 未保存" : ""}
              {" "}<button className="ppt-btn" onClick={saveNow}>保存</button>
              {stale ? <button className="ppt-btn" onClick={reloadDeck}>文件已更新，重新载入</button> : null}
            </span>
          ) : null}
          {error ? <span className="ppt-msg err">{error}</span> : null}
          {!error && result ? (
            <>
              <span className="ppt-msg ok">
                已导出 {result.summary?.slides ?? "?"} 页 · {result.summary?.textRuns ?? 0} 文本 · {result.summary?.pictures ?? 0} 图片 · {fmtBytes(result.summary?.mediaBytes)} · {result.summary?.durationMs ?? "?"} ms
              </span>
              <a className="ppt-link" href={apiUrl(API + "/download/" + result.id)} download={result.name}>下载 {result.name}</a>
            </>
          ) : null}
          {!error && !result ? (
            status ? (
              status.skill
                ? <span className="ppt-muted">工具链：{status.skill.dir} · dom-to-pptx {status.versions?.domToPptx ?? "?"}</span>
                : <span className="ppt-msg warn">未找到 skills/ppt-deck（可设 AITI_PPT_SKILL_DIR 指向技能目录）</span>
            ) : <span className="ppt-muted">正在检查工具链…</span>
          ) : null}
        </div>
          </div>
        </div>
      </div>
    </div>

    {fixDialog ? (
      <div className="ppt-fixmask" onClick={() => setFixDialog(null)}>
        <div className="ppt-fixbox" onClick={(e: any) => e.stopPropagation()}>
          <div className="ppt-fixhead">
            <b>{fixDialog.kind === "import" ? "导入完成" : "导出完成"}</b>
            <button className="ppt-x" aria-label="关闭" title="关闭" onClick={() => setFixDialog(null)}>✕</button>
          </div>
          <div className="ppt-muted" style={{ wordBreak: "break-all" }}>
            {fixDialog.kind === "import" ? `结果：${fixDialog.outputPath}` : `源：${fixDialog.sourcePath || ""}`}
            <br />
            {fixDialog.kind === "import" ? `源：原始 PPTX（${fixDialog.sourceName || "上传文件"}）` : `结果：${fixDialog.outputPath}`}
          </div>
          <label className="ppt-fixopt">
            <input type="checkbox" checked={!!fixDialog.useAi} onChange={(e: any) => setFixDialog({ ...fixDialog, useAi: (e.target as HTMLInputElement).checked })} />
            让 AI 进一步修复 / 优化（默认关闭）
          </label>
          <div className="ppt-muted">勾选后会把源文件和结果文件一起 @ 给 AI，并让它参考 ppt-deck 的规范与转换白名单。</div>
          <div className="ppt-fixactions">
            <button className="ppt-btn" onClick={() => setFixDialog(null)}>完成</button>
            <button className="ppt-btn primary" disabled={!fixDialog.useAi} onClick={runFixAi}>发给 AI</button>
          </div>
        </div>
      </div>
    ) : null}

    {presenting ? (
      <div className="ppt-present">
        <div className="ppt-present-top">
          <span className="ppt-present-count">{slideCount ? `${current + 1} / ${slideCount}` : "没有 .slide"}</span>
          <span className="ppt-present-hint">方向键翻页 · N 备注 · Esc 退出</span>
          <div className="ppt-present-actions">
            <button className={"ppt-btn" + (autoPlay ? " on" : "")} onClick={toggleAuto}>{autoPlay ? "⏸ 自动演示" : "▶ 自动演示"}</button>
            <button className="ppt-btn" onClick={() => setShowNotes((v) => !v)}>{showNotes ? "隐藏备注" : "备注"}</button>
            <button className="ppt-btn" onClick={() => { const p = presentStageRef.current?.requestFullscreen?.(); (p as Promise<void> | undefined)?.catch?.(() => {}); }}>全屏</button>
            <button className="ppt-btn" onClick={() => { stopAuto(); setPresenting(false); }}>退出 ✕</button>
          </div>
        </div>
        <div className="ppt-progress"><div style={{ width: slideCount ? `${((current + 1) / slideCount) * 100}%` : "0%" }} /></div>
        <div className="ppt-present-stage" ref={presentStageRef}>
          <iframe
            ref={presentFrameRef}
            title="presentation"
            sandbox="allow-same-origin"
            srcDoc={html + `<style id="__ppt_present__">${PRESENT_CSS}</style>`}
            onLoad={() => {
              applyPresent();
              presentFrameRef.current?.contentWindow?.addEventListener("keydown", presentKey);
              presentFrameRef.current?.contentWindow?.addEventListener("wheel", presentWheel as EventListener, { passive: false });
            }}
          />
          <button className="ppt-nav left" title="上一页" onClick={() => { stopAuto(); setSlideIndex((i) => Math.max(0, i - 1)); }}>‹</button>
          <button className="ppt-nav right" title="下一页" onClick={() => { stopAuto(); setSlideIndex((i) => Math.min(slideCount - 1, i + 1)); }}>›</button>
        </div>
        {showNotes ? <div className="ppt-notes">{presentNotes || "（本页无备注）"}</div> : null}
      </div>
    ) : null}
    </>
  );
}
