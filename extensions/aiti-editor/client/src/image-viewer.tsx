/**
 * aiti-editor · 图片查看器——常规图片预览基本能力：
 * 缩放（按钮/滚轮/Ctrl+滚轮，以光标为中心）、适应窗口、1:1、拖拽平移、
 * 双击切换 适应↔100%、旋转、信息面板（尺寸/大小/格式/时间）、新窗口打开。
 * 零依赖，内联样式，随 src 变化自动复位。
 */
import { useState, useEffect, useRef, useCallback } from "react";
import exifr from "exifr";
import { formatSize, guessImageExt } from "./lib";
import { t, ensureMaterialized, extSvc } from "./host-shim.ts";
import { OcrTextLayer, requestOcr, ocrStatus, installOcr, wordsToText, type OcrWord, type OcrStatus } from "./image-ocr";
import { formatNotesBlock } from "@aiti-ai/ext-shared/media-notes";
import { ImageNotesLayer } from "./notes/ImageNotesLayer";
import { NotesPanel } from "./notes/NotesPanel";
import { useMediaNotes } from "./notes/notes-model";
import { deliverNotes } from "./notes/notes-delivery";
import { renderMarkedImage } from "./notes/notes-canvas";
import { useNotesEnabled } from "./notes/notes-feature";

const MIN_SCALE = 0.02;
const MAX_SCALE = 40;

function clampScale(s: number) { return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s)); }

/** Install/repair card state shown when OCR is unavailable (the toolbar button stays visible). */
type OcrSetup =
  | { phase: "prompt" }
  | { phase: "installing"; log: string[]; step?: string }
  | { phase: "error"; error: string; log: string[]; helperOpened?: boolean; helperError?: string }
  | { phase: "done" };

/** EXIF 快门时间格式化：0.004 → 1/250；2 → 2s */
function fmtShutter(t: any): string {
  const n = Number(t);
  if (!isFinite(n) || n <= 0) return "—";
  if (n >= 1) return n.toFixed(n % 1 ? 1 : 0) + "s";
  return "1/" + Math.round(1 / n);
}

/** EXIF 常用项提取 → [label, value] 列表（无则空数组） */
function exifRows(e: Record<string, any>): [string, string][] {
  if (!e) return [];
  const rows: [string, string][] = [];
  const cam = [e.Make, e.Model].filter(Boolean).join(" ").trim();
  if (cam) rows.push([t("相机"), cam]);
  if (e.LensModel) rows.push([t("镜头"), String(e.LensModel)]);
  let dt = e.DateTimeOriginal || e.DateTimeDigitized || e.DateTime || e.CreateDate;
  if (dt) {
    try {
      const d = dt instanceof Date ? dt : new Date(dt);
      dt = isNaN(d.getTime()) ? String(dt) : d.toLocaleString("zh-CN", { hour12: false });
    } catch { dt = String(dt); }
    rows.push([t("拍摄时间"), String(dt)]);
  }
  const params: string[] = [];
  if (e.ISO) params.push("ISO " + e.ISO);
  if (e.FNumber) params.push("f/" + Number(e.FNumber).toFixed(1));
  if (e.ExposureTime) params.push(fmtShutter(e.ExposureTime));
  if (e.FocalLength) params.push(Number(e.FocalLength).toFixed(1).replace(/\.0$/, "") + "mm");
  if (params.length) rows.push([t("参数"), params.join(" · ")]);
  if (typeof e.Latitude === "number" && typeof e.Longitude === "number"
      && isFinite(e.Latitude) && isFinite(e.Longitude)
      && (e.Latitude !== 0 || e.Longitude !== 0)) {
    rows.push(["GPS", e.Latitude.toFixed(6) + ", " + e.Longitude.toFixed(6) + " ↗" ]);
  }
  return rows;
}

function fmtTime(ms: any): string {
  if (!ms) return "—";
  try {
    const d = new Date(typeof ms === "number" ? ms : Number(ms));
    if (isNaN(d.getTime())) return String(ms);
    return d.toLocaleString("zh-CN", { hour12: false });
  } catch { return String(ms); }
}

export function ImageViewer(props: {
  src: string;
  /** 磁盘文件路径（文件场景）；消息/输入框图片无路径 → 缺省 */
  filePath?: string;
  /** 展示名（信息面板/alt；缺省取 filePath 末段，再兜底 "image"） */
  displayName?: string;
  /** 提供时工具条显示下载按钮（消息图片「保存到本地」；文件场景下载在 FileToolbar，不重复） */
  downloadName?: string;
  /** 字节大小（文件场景来自 meta；消息场景可由调用方按 data URL 估算） */
  fileSize?: number;
  mtimeMs?: number;
  /** 加载失败回调（票据过期等）——调用方可换票换 src 自愈；返回 truthy 表示已接手，不进失败态 */
  onSrcError?: () => boolean | void;
  /** @ mention: attach this image to the chat composer (never sends).
   *  Returns false when no composer is mounted (the caller shows the reason). */
  onMention?: () => boolean | void | Promise<boolean | void>;
  /** Load-success callback — the caller resets its recovery counter here (counts consecutive failures only) */
  onSrcLoaded?: () => void }) {
  const { src, filePath, displayName, downloadName, fileSize, mtimeMs, onMention, onSrcError, onSrcLoaded } = props;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  // 视图状态：mode="fit"（适应窗口）或 free（自由倍率）；x/y 为平移偏移；rot 旋转角度（度）
  const [mode, setMode] = useState<"fit" | "free">("fit");
  const [freeScale, setFreeScale] = useState(1);
  const [fitScale, setFitScale] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [rot, setRot] = useState(0);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [grabbing, setGrabbing] = useState(false);
  // ── OCR text layer: server-side recognition, drag-to-select words over the image ──
  const [ocrAvailable, setOcrAvailable] = useState(false);
  const [ocrStatusInfo, setOcrStatusInfo] = useState<OcrStatus | null>(null);
  const [ocrSetup, setOcrSetup] = useState<OcrSetup>(null);
  const installAbortRef = useRef<AbortController | null>(null);
  const helperAskedRef = useRef(false);
  const [ocrState, setOcrState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [ocrWords, setOcrWords] = useState<OcrWord[]>([]);
  const [ocrPlain, setOcrPlain] = useState("");
  const [ocrNote, setOcrNote] = useState("");
  const [textMode, setTextMode] = useState(false);
  // OCR result card: shown as soon as recognition completes; the card's copy-all / exit
  // actions put it away (the toolbar OCR button brings it back) so it never lingers.
  const [ocrPanel, setOcrPanel] = useState(false);
  const ocrPanelTimerRef = useRef<any>(null);
  const ocrAbortRef = useRef<AbortController | null>(null);
  const ocrDimsRef = useRef<{ w: number; h: number } | null>(null);
  const [ocrDims, setOcrDims] = useState<{ w: number; h: number } | null>(null);
  // Selected word range (indexes into ocrWords); pointer drag over the text layer
  const [ocrSel, setOcrSel] = useState<{ a: number; b: number } | null>(null);
  useEffect(() => {
    let alive = true;
    ocrStatus().then((st) => { if (alive) { setOcrStatusInfo(st); setOcrAvailable(!!st.available); } });
    return () => { alive = false; };
  }, []);
  // 复制图片到剪贴板：瞬时反馈文案
  const [copyFb, setCopyFb] = useState<string | null>(null);
  const copyTimerRef = useRef<any>(null);
  // ── 指针手势（触屏 pinch / double-tap）：pointers 集合跟踪活跃指针；≥2 指进入捏合 ──
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ dist0: number; scale0: number; pos0: { x: number; y: number }; cx0: number; cy0: number; centerX: number; centerY: number } | null>(null);
  const lastTapRef = useRef<{ t: number; x: number; y: number } | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (ocrPanelTimerRef.current) clearTimeout(ocrPanelTimerRef.current);
    installAbortRef.current?.abort();
  }, []);

  // ── EXIF 懒解析：首次展开信息面板才拉取解析（不拖累普通预览）──
  const [exifData, setExifData] = useState<Record<string, any> | null>(null);
  const [exifState, setExifState] = useState<"idle" | "loading" | "done">("idle");
  useEffect(() => { setExifData(null); setExifState("idle"); }, [src]);
  useEffect(() => {
    if (!showInfo || exifState !== "idle") return;
    let cancelled = false;
    setExifState("loading");
    fetch(src).then((r) => r.blob())
      .then((b) => exifr.parse(b))
      .then((d: any) => {
        if (!cancelled) { setExifData(d && Object.keys(d).length ? d : null); setExifState("done"); }
      })
      .catch(() => { if (!cancelled) setExifState("done"); }); // 不支持/无 EXIF 同样按完成处理
    return () => { cancelled = true; };
  }, [showInfo, src, exifState]);

  const scale = mode === "fit" ? fitScale : freeScale;
  const scaleRef = useRef(scale); scaleRef.current = scale;
  const modeRef = useRef(mode); modeRef.current = mode;
  const posRef = useRef(pos); posRef.current = pos;
  const rotRef = useRef(rot); rotRef.current = rot;

  // 计算适应窗口倍率（只缩小不放大：cap 到 1）
  const computeFit = useCallback(() => {
    const el = wrapRef.current, img = imgRef.current;
    if (!el || !img || !img.naturalWidth) return;
    const pad = 24;
    const cw = Math.max(el.clientWidth - pad, 10), ch = Math.max(el.clientHeight - pad, 10);
    const s = Math.min(cw / img.naturalWidth, ch / img.naturalHeight, 1);
    setFitScale(s);
    return s;
  }, []);

  // src 变化 → 全部复位（含手势残留状态）
  useEffect(() => {
    setLoaded(false); setLoadErr(false); setDims(null);
    setMode("fit"); setFreeScale(1); setPos({ x: 0, y: 0 }); setRot(0); setShowInfo(false);
    pointersRef.current.clear(); pinchRef.current = null; lastTapRef.current = null;
    // OCR results belong to the previous image
    ocrAbortRef.current?.abort(); ocrAbortRef.current = null;
    setOcrState("idle"); setOcrWords([]); setOcrPlain(""); setOcrNote(""); setTextMode(false);
    setOcrPanel(false); setOcrSel(null);
    if (ocrPanelTimerRef.current) { clearTimeout(ocrPanelTimerRef.current); ocrPanelTimerRef.current = null; }
    setOcrDims(null); ocrDimsRef.current = null;
    setNotesOpen(false); setActiveNoteId(null);
  }, [src]);
  useEffect(() => () => { ocrAbortRef.current?.abort(); }, []);

  /** Drop the selection — otherwise the highlight outlives text mode. */
  const clearTextSelection = useCallback(() => {
    setOcrSel(null);
  }, []);

  /** Screen point → image-pixel point (inverse of the layer's translate/rotate/scale).
   *  The layer is centred on the viewer, moved by `pos`, so the same maths the transform
   *  applies forwards runs backwards here; word hit-testing needs image-space numbers. */
  const toLocalPoint = useCallback((clientX: number, clientY: number) => {
    const el = wrapRef.current;
    const box = ocrDimsRef.current;
    if (!el || !box) return null;
    const rect = el.getBoundingClientRect();
    const s = scaleRef.current || 1;
    const dx = (clientX - (rect.left + rect.width / 2 + posRef.current.x)) / s;
    const dy = (clientY - (rect.top + rect.height / 2 + posRef.current.y)) / s;
    const rad = (-rotRef.current * Math.PI) / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    return { x: dx * cos - dy * sin + box.w / 2, y: dx * sin + dy * cos + box.h / 2 };
  }, []);

  /** Text of the selected words (null = no selection / nothing selectable). */
  const selText = ocrSel && ocrWords.length
    ? wordsToText(ocrWords.slice(ocrSel.a, ocrSel.b + 1))
    : "";

  /** Run (or re-run) recognition for the current image. */
  const runOcr = useCallback(async (refresh = false) => {
    ocrAbortRef.current?.abort();
    const ac = new AbortController();
    ocrAbortRef.current = ac;
    setOcrState("loading"); setOcrNote("");
    const r = await requestOcr(src, { filePath, refresh, signal: ac.signal });
    if (ac.signal.aborted) return;
    if (!r.ok) {
      setOcrState("error");
      setOcrNote(r.error || t("识别失败"));
      return;
    }
    if (r.plain) {
      const text = (r.text || "").trim();
      setOcrWords([]); setOcrPlain(text); setOcrState("ready");
      // No geometry from a text-only provider: selecting on the image is impossible, so the
      // panel (with copy) is the only affordance, and an empty answer must still say so.
      setTextMode(text.length > 0);
      setOcrPanel(true);
      setOcrNote(!text.length ? t("未识别到文字") : (r.cached ? t("已缓存") : ""));
      return;
    }
    const words = r.words || [];
    const box = { w: r.width || 0, h: r.height || 0 };
    setOcrWords(words); setOcrDims(box); ocrDimsRef.current = box;
    setOcrPlain("");
    setOcrState("ready");
    setOcrNote(words.length ? (r.cached ? t("已缓存") : "") : t("未识别到文字"));
    setTextMode(words.length > 0);
    setOcrPanel(true);
  }, [src, filePath, t]);

  // 容器尺寸变化 → fit 模式下重新适配并居中
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (modeRef.current === "fit") { computeFit(); setPos({ x: 0, y: 0 }); }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [computeFit]);

  const onLoad = () => {
    const img = imgRef.current;
    if (!img) return;
    setDims({ w: img.naturalWidth, h: img.naturalHeight });
    setLoaded(true);
    try { onSrcLoaded?.(); } catch { /* callback errors must not break rendering */ }
    // 等布局稳定后再算 fit（transform 不影响容器尺寸，同步即可）
    computeFit();
  };

  // 已完成图的加载兜底：data:/内存缓存图在 src 置上时可能已解码完成且不再派发 load
  // 事件（Chrome 实测消息 data 图首开：complete=true、window 层 load 计数=0 → loaded
  // 恒 false → opacity:0 全空白，关掉重开才恢复）。src 变化后补一次 complete 探测，
  // 与 onLoad/onError 事件互为双保险（事件正常派发时此处按同态幂等，无副作用）。
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !img.complete) return;
    if (img.naturalWidth) onLoad();
    else if (!onSrcError || !onSrcError()) setLoadErr(true);
  }, [src]);

  // ── 缩放（可选锚点：以某屏幕点为中心保持不动；缺省以视图中心）──
  const zoomAt = useCallback((nextRaw: number, anchor?: { px: number; py: number }) => {
    const el = wrapRef.current;
    if (!el) return;
    const cur = scaleRef.current;
    const next = clampScale(nextRaw);
    if (Math.abs(next - cur) < 1e-6) return;
    // 贴近适应倍率时吸附回 fit 模式
    if (Math.abs(next - fitScale) / Math.max(fitScale, 1e-6) < 0.04) {
      setMode("fit"); setPos({ x: 0, y: 0 });
      return;
    }
    let dx = 0, dy = 0;
    if (anchor) {
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      // 锚点相对视图中心；保持该内容点在缩放前后位置不变
      const p = posRef.current;
      const ax = anchor.px - cx - p.x, ay = anchor.py - cy - p.y;
      dx = ax - ax * (next / cur);
      dy = ay - ay * (next / cur);
    }
    setMode("free");
    setFreeScale(next);
    setPos((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  }, [fitScale]);

  const zoomStep = useCallback((factor: number) => zoomAt(clampScale(scaleRef.current * factor)), [zoomAt]);

  // 适应/1:1 切换（双击、触屏 double-tap 共用）
  const toggleFitOneToOne = useCallback(() => {
    if (modeRef.current !== "fit") { setMode("fit"); setPos({ x: 0, y: 0 }); }
    else zoomAt(1);
  }, [zoomAt]);

  // 滚轮缩放（以光标为锚点）
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoomAt(clampScale(scaleRef.current * factor), { px: e.clientX, py: e.clientY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  // ── 指针手势：单指拖拽平移；双指捏合缩放（以两指中点为锚，同时跟随中点位移）──
  // 触屏没有滚轮/快捷键 → pinch 是小屏放大看图的主通道（v1 只支持单指拖拽，小屏无法缩放）。
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);

  const ptDist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
  const firstTwo = (): [{ x: number; y: number }, { x: number; y: number }] | null => {
    const pts = [...pointersRef.current.values()];
    return pts.length >= 2 ? [pts[0], pts[1]] : null;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "touch" && e.button !== 0) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { (e.currentTarget as Element).setPointerCapture?.(e.pointerId); } catch { /* 指针可能已释放：忽略 */ }
    const pair = firstTwo();
    if (pair) {
      // 双指：结束单指拖拽，记录捏合基准（起始倍率/位移/中点/容器中心）
      dragRef.current = null;
      setGrabbing(false);
      const rect = wrapRef.current?.getBoundingClientRect();
      pinchRef.current = {
        dist0: Math.max(ptDist(pair[0], pair[1]), 1),
        scale0: scaleRef.current,
        pos0: { ...posRef.current },
        cx0: (pair[0].x + pair[1].x) / 2,
        cy0: (pair[0].y + pair[1].y) / 2,
        centerX: rect ? rect.left + rect.width / 2 : e.clientX,
        centerY: rect ? rect.top + rect.height / 2 : e.clientY,
      };
      return;
    }
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: posRef.current.x, oy: posRef.current.y, moved: false };
    setGrabbing(true);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointersRef.current.has(e.pointerId)) return; // 非本容器起始的指针（如工具条内部）
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pinch = pinchRef.current;
    if (pinch) {
      const pair = firstTwo();
      if (!pair) return;
      const dist = Math.max(ptDist(pair[0], pair[1]), 1);
      const cx = (pair[0].x + pair[1].x) / 2, cy = (pair[0].y + pair[1].y) / 2;
      // 由「起始状态 × 累计倍率」直接求解（不逐帧累加，避免漂移）：
      // 缩放锚点 = 起始中点处的内容点，保持其在当前中点不动；中点位移即平移。
      const nextScale = clampScale(pinch.scale0 * (dist / pinch.dist0));
      const k = nextScale / pinch.scale0;
      const ax = pinch.cx0 - pinch.centerX - pinch.pos0.x;
      const ay = pinch.cy0 - pinch.centerY - pinch.pos0.y;
      setMode("free");
      setFreeScale(nextScale);
      setPos({ x: cx - pinch.centerX - ax * k, y: cy - pinch.centerY - ay * k });
      return;
    }
    const d = dragRef.current;
    if (!d) return;
    if (Math.abs(e.clientX - d.sx) > 4 || Math.abs(e.clientY - d.sy) > 4) d.moved = true;
    setPos({ x: d.ox + (e.clientX - d.sx), y: d.oy + (e.clientY - d.sy) });
  };

  const endPointer = (e: React.PointerEvent) => {
    if (!pointersRef.current.delete(e.pointerId)) return;
    if (pointersRef.current.size === 1) {
      // 双指 → 单指：以剩余指针重置拖拽基准（避免余指移动跳变）
      pinchRef.current = null;
      const [p] = [...pointersRef.current.values()];
      dragRef.current = { sx: p.x, sy: p.y, ox: posRef.current.x, oy: posRef.current.y, moved: true };
      return;
    }
    if (pointersRef.current.size >= 2) return; // >2 指：保持捏合
    const wasPinching = !!pinchRef.current;
    pinchRef.current = null;
    const d = dragRef.current;
    dragRef.current = null;
    setGrabbing(false);
    // 捏合结束后倍率贴近适应倍率 → 吸附回 fit（与滚轮一致；捏合过程中不吸附避免跳变）
    if (wasPinching) {
      const s = scaleRef.current;
      if (Math.abs(s - fitScale) / Math.max(fitScale, 1e-6) < 0.04) { setMode("fit"); setPos({ x: 0, y: 0 }); }
      return;
    }
    // 触屏 double-tap → 适应/100% 切换（触屏浏览器多数不发 dblclick；手动检测）
    if (e.pointerType === "touch" && d && !d.moved) {
      const now = Date.now();
      const last = lastTapRef.current;
      if (last && now - last.t < 350 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 32) {
        lastTapRef.current = null;
        toggleFitOneToOne();
      } else {
        lastTapRef.current = { t: now, x: e.clientX, y: e.clientY };
      }
    }
  };
  // 复制图片：当前帧绘制到 canvas → PNG blob → ClipboardItem（SVG/跨域污染/不支持时降级提示）
  const copyImage = () => {
    const img = imgRef.current;
    const doFb = (msg: string) => {
      setCopyFb(msg);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => { copyTimerRef.current = null; setCopyFb(null); }, 1600);
    };
    if (!img || !img.naturalWidth) { doFb(t("未加载")); return; }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const c2d = canvas.getContext("2d");
      if (!c2d) { doFb(t("复制失败")); return; }
      c2d.drawImage(img, 0, 0);
      canvas.toBlob((blob) => {
        if (!blob || !(navigator.clipboard as any) || typeof (window as any).ClipboardItem === "undefined") { doFb(t("浏览器不支持")); return; }
        navigator.clipboard.write([new (window as any).ClipboardItem({ "image/png": blob })])
          .then(() => doFb(t("已复制")))
          .catch(() => doFb(t("复制失败")));
      }, "image/png");
    } catch { doFb(t("该格式无法复制")); }
  };
  const onDoubleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    toggleFitOneToOne();
  };

  // Notes: anchors stay in the viewer; only a send hands the numbered text + marked copy to the composer.
  const notesEnabled = useNotesEnabled();
  const mediaNotes = useMediaNotes(filePath || src);
  const [notesOpen, setNotesOpen] = useState(false);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [notesSending, setNotesSending] = useState(false);
  const [notesFb, setNotesFb] = useState<string | null>(null);
  const notesFbTimer = useRef<any>(null);
  useEffect(() => () => { if (notesFbTimer.current) clearTimeout(notesFbTimer.current); }, []);
  const flashNotes = (text: string) => {
    setNotesFb(text);
    if (notesFbTimer.current) clearTimeout(notesFbTimer.current);
    notesFbTimer.current = setTimeout(() => { notesFbTimer.current = null; setNotesFb(null); }, 2400);
  };
  // Keyboard shortcuts: +/-/0/1/r; in text-selection mode Ctrl+C copies the selected word
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target && (e.target as HTMLElement).tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && textMode && selText) {
        e.preventDefault();
        copyText(selText);
        return;
      }
      if (e.key === "+" || e.key === "=") zoomStep(1.25);
      else if (e.key === "-" || e.key === "_") zoomStep(1 / 1.25);
      else if (e.key === "0") { setMode("fit"); setPos({ x: 0, y: 0 }); }
      else if (e.key === "1") zoomAt(1);
      else if (e.key === "Escape" && notesOpen) setNotesOpen(false);
      else if (e.key.toLowerCase() === "r" && !notesOpen) setRot((r) => (r + 90) % 360);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomAt, zoomStep, textMode, selText, notesOpen]);

  const name = (displayName || "").trim() || (filePath ? filePath.split(/[\\/]/).pop() || filePath : "") || "image";
  const ext = (name.includes(".") ? (name.split(".").pop() || "") : guessImageExt(src)).toUpperCase() || "—";
  const isDataUrl = src.startsWith("data:");
  const pct = Math.round(scale * 100);
  const isDark = (() => { try { return window.matchMedia("(prefers-color-scheme: dark)").matches; } catch { return false; } })();
  const uiBg = isDark ? "rgba(30,30,34,0.92)" : "rgba(255,255,255,0.94)";
  const uiFg = isDark ? "#ddd" : "#333";
  const uiBorder = isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)";

  const sendNotes = async () => {
    const kept = mediaNotes.notes.filter((note) => note.text.trim());
    const text = formatNotesBlock(kept, { kind: "image", title: name, label: t("图片批注") });
    if (!text) return;
    setNotesSending(true);
    try {
      const marked = await renderMarkedImage(src, kept, name);
      const result = await deliverNotes({ text, image: marked, delivery: mediaNotes.delivery });
      if (!result.text) {
        flashNotes(t("没有可用的聊天输入框"));
        return;
      }
      mediaNotes.clear();
      flashNotes(
        result.image === "attached" ? t("已加入输入框，未发送")
          : result.image === "saved" ? t("已保存标记图并插入 @ 引用，未发送")
          : t("已插入文本，未发送")
      );
    } catch {
      flashNotes(t("发送失败"));
    } finally {
      setNotesSending(false);
    }
  };

  // The first tap must win: while a selection is live, touch browsers may spend the tap
  // on clearing it and never dispatch a click (iOS Safari), which made the OCR card look
  // dead. Terminal actions (copy all / exit text select) therefore run on pointerup and
  // the click that follows is de-duplicated by timestamp.
  const btnTapMsRef = useRef(0);
  /** Copy helper shared by the card buttons and Ctrl+C (feedback fades after 1.6s). */
  const copyText = (text: string) => {
    try {
      setCopyFb(t("已复制"));
      const p = navigator.clipboard?.writeText(text) as Promise<void> | undefined;
      if (p && typeof p.catch === "function") p.catch(() => setCopyFb(t("复制失败")));
    } catch { setCopyFb(t("复制失败")); }
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => { copyTimerRef.current = null; setCopyFb(null); }, 1600);
  };
  const tbtn = (label: string, title: string, onClick: () => void, extra?: Record<string, any>, firstTap = false) => (
    <button type="button" title={title}
      onClick={firstTap ? (e: any) => { e.stopPropagation(); if (Date.now() - btnTapMsRef.current < 800) return; onClick(); } : onClick}
      {...(firstTap ? {
        onPointerDown: (e: any) => e.stopPropagation(),
        onPointerUp: (e: any) => { e.stopPropagation(); btnTapMsRef.current = Date.now(); onClick(); },
      } : {})}
      style={{ border: "none", background: "transparent", color: uiFg, cursor: "pointer", fontSize: 13,
        padding: "3px 7px", borderRadius: 6, lineHeight: 1, fontFamily: "inherit",
        display: "inline-flex", alignItems: "center", ...extra }}
      onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.07)"; }}
      onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
    >{label}</button>
  );

  // ── OCR install/repair card ─────────────────────────────────────────────
  // The OCR button is always offered. When nothing can OCR, the click opens this card
  // instead of doing nothing: auto-install first (server-side fixed command table,
  // streamed as NDJSON), and on failure hand over to aiti-helper with install-ocr.
  const setupPrompt = !ocrStatusInfo
    ? t("正在检测 OCR 环境…")
    : ocrStatusInfo.bin
      ? t("已检测到 OCR 引擎，但缺少中文语言包。可自动补齐，失败时让 AI 协助。")
      : t("服务器上未检测到 OCR 引擎（tesseract 或 MCP 图片工具）。可自动安装（约 1–3 分钟），失败时让 AI 协助。");

  const setupLog = (log: string[]) => log.length ? (
    <div style={{ marginTop: 6, maxHeight: 140, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all",
        fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 11, opacity: 0.75,
        background: isDark ? "rgba(0,0,0,0.25)" : "rgba(0,0,0,0.05)", borderRadius: 6, padding: "4px 6px" }}>
      {log.join("\n")}
    </div>
  ) : null;

  /** Open aiti-helper with the install-ocr skill (materialize it first when lazy). */
  const askAiForOcr = async (detail: string) => {
    const getInvoke = () => extSvc<(o: Record<string, unknown>) => unknown>("aiti-helper.invoke")
      ?? ((window as any).__aitiHelperInvoke as ((o: Record<string, unknown>) => unknown) | undefined);
    let invoke = getInvoke();
    if (typeof invoke !== "function") {
      try { await ensureMaterialized("aiti-helper"); } catch { /* helper not installed / old host */ }
      invoke = getInvoke();
    }
    if (typeof invoke !== "function") {
      setOcrSetup((prev) => (prev && prev.phase === "error" ? { ...prev, helperError: t("AI 助手不可用：请按上方提示手动安装。") } : prev));
      return;
    }
    try {
      invoke({
        helperId: "install-ocr",
        message: t("图片预览的 OCR 自动安装失败：{err}", { err: detail }) + " " +
          t("请按 install-ocr 手册在本机修复/安装 OCR 引擎与中文语言包，并用 /api/extensions/aiti-editor/ocr/status?refresh=1 验证 available 且 langs 含 chi_sim。"),
        autoSend: true,
        contextLabel: t("OCR 安装协助"),
        extId: "aiti-editor",
        extName: "aiti-editor",
      });
      setOcrSetup((prev) => (prev && prev.phase === "error" ? { ...prev, helperOpened: true } : prev));
    } catch {
      setOcrSetup((prev) => (prev && prev.phase === "error" ? { ...prev, helperError: t("AI 助手调用失败。") } : prev));
    }
  };

  /** Stream the server install job; on failure fall back to the AI helper exactly once. */
  const startOcrInstall = async () => {
    if (ocrSetup?.phase === "installing") return;
    helperAskedRef.current = false;
    installAbortRef.current?.abort();
    const ac = new AbortController();
    installAbortRef.current = ac;
    setOcrSetup({ phase: "installing", log: [] });
    try {
      const done = await installOcr((ev) => {
        if (ev.type === "log") {
          setOcrSetup((prev) => (prev && prev.phase === "installing"
            ? { ...prev, log: [...prev.log, String(ev.line || "")].slice(-80) } : prev));
        } else if (ev.type === "step") {
          setOcrSetup((prev) => (prev && prev.phase === "installing" ? { ...prev, step: ev.label } : prev));
        }
      }, ac.signal);
      if (ac.signal.aborted) return;
      installAbortRef.current = null;
      if (done?.ok) {
        const st = await ocrStatus(true);
        setOcrStatusInfo(st);
        setOcrAvailable(!!st.available);
        setOcrSetup({ phase: "done" });
        // The click meant "extract text": finish the intent once the engine is ready.
        void runOcr();
        setTimeout(() => setOcrSetup((s) => (s && s.phase === "done" ? null : s)), 2500);
        return;
      }
      const err = String(done?.error || t("安装失败"));
      setOcrSetup((prev) => ({ phase: "error", error: err, log: prev && prev.phase === "installing" ? prev.log : [] }));
      if (!helperAskedRef.current) { helperAskedRef.current = true; void askAiForOcr(err); }
    } catch (e) {
      if (ac.signal.aborted) return;
      installAbortRef.current = null;
      const err = String((e as Error)?.message || e);
      setOcrSetup((prev) => ({ phase: "error", error: err, log: prev && prev.phase === "installing" ? prev.log : [] }));
      if (!helperAskedRef.current) { helperAskedRef.current = true; void askAiForOcr(err); }
    }
  };

  /** Toolbar OCR click: probe first, then either recognize or open the install card. */
  const onOcrClick = async () => {
    if (ocrState === "loading") return;
    if (!ocrAvailable) {
      const st = await ocrStatus(true);
      setOcrStatusInfo(st);
      setOcrAvailable(!!st.available);
      if (st.available) { void runOcr(); return; }
      setOcrSetup({ phase: "prompt" });
      return;
    }
    if (ocrState !== "ready") { void runOcr(); return; }
    if (ocrWords.length === 0) { void runOcr(true); return; }
    // Entering text mode also brings the result card back (it stays reachable).
    setTextMode((v) => { if (!v) setOcrPanel(true); return !v; });
  };

  return (
    <div ref={wrapRef} style={{ position: "absolute", inset: 0, overflow: "hidden",
        background: "repeating-conic-gradient(var(--bg, #26262b) 0% 25%, var(--bg-panel, #2e2e33) 0% 50%) 50% / 22px 22px",
        cursor: grabbing ? "grabbing" : "grab", userSelect: "none", touchAction: "none" }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endPointer} onPointerCancel={endPointer}
      onDoubleClick={onDoubleClick}
    >
      {/* 图片本体 */}
      {!loadErr && (
        <img ref={imgRef} src={src} alt={name} draggable={false}
          onLoad={onLoad}
          onError={() => { if (!onSrcError || !onSrcError()) setLoadErr(true); }}
          style={{ position: "absolute", left: "50%", top: "50%", maxWidth: "none", maxHeight: "none",
            opacity: loaded ? 1 : 0, transition: "opacity 0.15s",
            transform: `translate(-50%,-50%) translate(${pos.x}px,${pos.y}px) rotate(${rot}deg) scale(${scale})`,
            transformOrigin: "center center", imageRendering: scale >= 3 ? "pixelated" : "auto" }} />
      )}
      {loadErr && (
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
            color: "var(--danger, #f87171)", fontSize: 13 }}>{t("图片加载失败")}</div>
      )}

      {/* Transparent text layer: one span per word, under the image's own transform, so it stays aligned through zoom and rotation. */}
      {ocrWords.length > 0 && ocrDims && (ocrDims.w > 0) && (
        <OcrTextLayer words={ocrWords} width={ocrDims.w} height={ocrDims.h}
          pos={pos} rot={rot} scale={scale} interactive={textMode}
          toLocal={toLocalPoint} selection={ocrSel} onSelectionChange={setOcrSel} />
      )}

      {/* OCR result panel: word count / source + copy the full text (for selections that are awkward to drag). */}
      {ocrPanel && ocrState !== "idle" && ocrState !== "loading" && (ocrWords.length > 0 || ocrPlain || ocrNote) && (
        <div style={{ position: "absolute", top: 12, right: 12, maxWidth: "min(340px, 60%)",
            padding: "8px 10px", borderRadius: 10, background: uiBg, backdropFilter: "blur(6px)",
            border: `1px solid ${uiBorder}`, boxShadow: "0 4px 14px rgba(0,0,0,0.25)",
            fontSize: 12, color: uiFg, lineHeight: 1.6, zIndex: 6, cursor: "default", pointerEvents: "auto" }}
          onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontWeight: 600 }}>
              {ocrPlain ? t("识别文字（纯文本）")
                : ocrWords.length > 0 ? t("识别到 {n} 个词", { n: ocrWords.length })
                : t("识别文字")}
            </span>
            {ocrNote ? <span style={{ opacity: 0.6, fontSize: 11 }}>{ocrNote}</span> : null}
          </div>
          {ocrPlain ? (
            <div style={{ marginTop: 4, maxHeight: 160, overflow: "auto", whiteSpace: "pre-wrap",
                fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 11.5 }}>{ocrPlain}</div>
          ) : (
            <div style={{ marginTop: 2, opacity: 0.65, fontSize: 11 }}>{t("直接在图上拖选文字，Ctrl+C 复制")}</div>
          )}
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            {(ocrWords.length > 0 || ocrPlain) ? tbtn(selText ? t("复制所选") : t("复制全文"), t("把识别出的文字复制到剪贴板"), () => {
              copyText(selText || ocrPlain || wordsToText(ocrWords));
              // Copying ends this round of text selection: drop the highlight and put the
              // card away (a moment later, so the "copied" feedback stays visible).
              setTextMode(false); clearTextSelection();
              if (ocrPanelTimerRef.current) clearTimeout(ocrPanelTimerRef.current);
              ocrPanelTimerRef.current = setTimeout(() => { ocrPanelTimerRef.current = null; setOcrPanel(false); }, 700);
            }, undefined, true) : null}
            {ocrWords.length > 0
              ? tbtn(textMode ? t("退出选字") : t("选字"), textMode ? t("回到拖拽平移") : t("开启文字选择"), () => {
                  if (textMode) { setTextMode(false); clearTextSelection(); setOcrPanel(false); return; }
                  setTextMode(true);
                }, undefined, true)
              : null}
            {tbtn("↻", t("重新识别（忽略缓存）"), () => void runOcr(true))}
          </div>
        </div>
      )}
      {ocrState === "error" && (
        <div style={{ position: "absolute", top: 12, right: 12, maxWidth: "min(340px, 60%)",
            padding: "8px 10px", borderRadius: 10, background: uiBg, backdropFilter: "blur(6px)",
            border: `1px solid ${uiBorder}`, fontSize: 12, color: "var(--danger, #f87171)",
            zIndex: 6, cursor: "default", pointerEvents: "auto" }}
          onPointerDown={(e) => e.stopPropagation()}>
          {t("识别失败")}{ocrNote ? "：" + ocrNote : ""}
        </div>
      )}

      {/* OCR unavailable: install/repair card (the toolbar button stays visible). */}
      {ocrSetup ? (
        <div style={{ position: "absolute", top: 12, right: 12, maxWidth: "min(390px, calc(100% - 24px))",
            padding: "10px 12px", borderRadius: 10, background: uiBg, backdropFilter: "blur(6px)",
            border: `1px solid ${uiBorder}`, boxShadow: "0 4px 14px rgba(0,0,0,0.25)",
            fontSize: 12, color: uiFg, lineHeight: 1.6, zIndex: 7, cursor: "default", pointerEvents: "auto" }}
          onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontWeight: 600 }}>
              {ocrSetup.phase === "installing" ? t("正在安装 OCR 引擎…")
                : ocrSetup.phase === "done" ? t("OCR 已就绪")
                : t("提取图片文字需要 OCR 引擎")}
            </span>
            <button type="button" title={t("关闭")}
              onClick={() => { installAbortRef.current?.abort(); installAbortRef.current = null; setOcrSetup(null); }}
              style={{ marginLeft: "auto", border: "none", background: "transparent", color: uiFg,
                cursor: "pointer", fontSize: 14, lineHeight: 1, padding: "2px 4px" }}>✕</button>
          </div>
          {ocrSetup.phase === "prompt" ? (
            <>
              <div style={{ marginTop: 4, opacity: 0.8 }}>{setupPrompt}</div>
              <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                {tbtn(t("自动安装"), t("按当前平台自动安装 OCR 引擎与中文语言包"), () => { void startOcrInstall(); })}
                {tbtn(t("让 AI 协助"), t("打开 aiti-helper 并选中 install-ocr"),
                  () => { void askAiForOcr(ocrStatusInfo?.bin ? t("缺少中文语言包") : t("未检测到 OCR 引擎")); })}
              </div>
            </>
          ) : null}
          {ocrSetup.phase === "installing" ? (
            <>
              <div style={{ marginTop: 4, opacity: 0.8 }}>{ocrSetup.step || t("准备安装…")}</div>
              <div style={{ marginTop: 2, opacity: 0.55, fontSize: 11 }}>{t("关闭窗口不会中断安装。")}</div>
              {setupLog(ocrSetup.log)}
            </>
          ) : null}
          {ocrSetup.phase === "error" ? (
            <>
              <div style={{ marginTop: 4, color: "var(--danger, #f87171)" }}>{ocrSetup.error}</div>
              {ocrSetup.helperOpened ? <div style={{ marginTop: 2, opacity: 0.7 }}>{t("已唤起 AI 助手协助安装。")}</div> : null}
              {ocrSetup.helperError ? <div style={{ marginTop: 2, opacity: 0.7 }}>{ocrSetup.helperError}</div> : null}
              {setupLog(ocrSetup.log)}
              <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                {tbtn(t("重试"), t("再自动安装一次"), () => { void startOcrInstall(); })}
                {tbtn(t("让 AI 协助"), t("打开 aiti-helper 并选中 install-ocr"), () => { void askAiForOcr(ocrSetup.error); })}
              </div>
            </>
          ) : null}
          {ocrSetup.phase === "done" ? (
            <div style={{ marginTop: 4, opacity: 0.8 }}>{t("OCR 已就绪，正在识别…")}</div>
          ) : null}
        </div>
      ) : null}

      {/* 底部工具条（小屏：safe-area + 限宽换行）
          The bar lives inside a full-width centring row: a left:50% + translateX bar is
          shrink-to-fit against only half the available width (absolute positioning
          subtracts `left` from the containing block), so wrapping collapsed the bar to
          half the screen instead of using the space it has. */}
      <div style={{ position: "absolute", bottom: "max(14px, env(safe-area-inset-bottom, 0px) + 8px)",
          left: 0, right: 0, display: "flex", justifyContent: "center", pointerEvents: "none", zIndex: 5 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", flexWrap: "wrap", gap: 2,
          padding: "4px 8px", borderRadius: 20, maxWidth: "calc(100% - 16px)", boxSizing: "border-box",
          background: uiBg, backdropFilter: "blur(6px)", border: `1px solid ${uiBorder}`,
          boxShadow: "0 4px 14px rgba(0,0,0,0.25)",
          cursor: "default", pointerEvents: "auto" }}
        onPointerDown={(e) => e.stopPropagation()} onPointerMove={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
      >
        {tbtn("−", t("缩小（-）"), () => zoomStep(1 / 1.25))}
        <span title={t("当前缩放 {pct}%（点击回到 100%）", { pct })}
          onClick={() => zoomAt(1)}
          style={{ minWidth: 52, textAlign: "center", fontSize: 12, fontFamily: "var(--font-mono, ui-monospace, monospace)",
            color: uiFg, cursor: "pointer", padding: "3px 4px", borderRadius: 6,
            background: mode === "free" ? "transparent" : (isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.05)") }}>
          {pct + "%" + (mode === "fit" ? t(" 适") : "")}
        </span>
        {tbtn("+", t("放大（+）"), () => zoomStep(1.25))}
        <div style={{ width: 1, height: 16, background: uiBorder, margin: "0 4px" }} />
        {tbtn("⛶", t("适应窗口（0）"), () => { setMode("fit"); setPos({ x: 0, y: 0 }); })}
        {tbtn("1:1", t("实际大小（1）"), () => zoomAt(1))}
        {tbtn("⟳", notesOpen ? t("批注时不可旋转") : t("旋转 90°（R）"), () => { if (!notesOpen) setRot((r) => (r + 90) % 360); },
          notesOpen ? { opacity: 0.4, cursor: "default" } : undefined)}
        <div style={{ width: 1, height: 16, background: uiBorder, margin: "0 4px" }} />
        {tbtn(copyFb || "⧉", copyFb ? copyFb : t("复制图片到剪贴板（PNG）"), copyImage,
          copyFb ? { color: "var(--ok, #4ade80)", minWidth: 28, justifyContent: "center" } : undefined)}
        {/* @ mention: hand the image to the composer as an attachment (no send). */}
        {onMention ? tbtn("@", t("图片加入聊天输入框（不发送）"), () => { void onMention(); }) : null}
        {/* OCR: always offered. With an engine the first click recognizes, words toggle
            the selection layer, no words retries; without one the click opens the
            install card (auto-install → AI helper on failure). */}
        {tbtn(
          ocrState === "loading" ? "…" : "文",
          !ocrAvailable ? t("提取图片文字（OCR）· 首次使用会提示安装")
            : ocrState === "loading" ? t("正在识别文字…")
            : ocrState !== "ready" ? t("识别图片中的文字（OCR）")
            : ocrWords.length === 0 ? t("重新识别（未识别到文字）")
            : (textMode ? t("退出选字（可拖拽平移）") : t("选择图片中的文字")),
          () => { void onOcrClick(); },
          (textMode && ocrWords.length > 0 ? { background: isDark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.12)" } : undefined),
        )}
        {downloadName ? (
          <a href={src} download={downloadName} title={t("下载原图（保存到本地）")} aria-label={t("下载原图")}
            style={{ border: "none", background: "transparent", color: uiFg, cursor: "pointer", fontSize: 13,
              padding: "3px 7px", borderRadius: 6, lineHeight: 1, fontFamily: "inherit",
              display: "inline-flex", alignItems: "center", textDecoration: "none" }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.07)"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          >⬇</a>
        ) : null}
        <div style={{ width: 1, height: 16, background: uiBorder, margin: "0 4px" }} />
        {tbtn("ⓘ", t("图片信息"), () => setShowInfo((v) => !v), showInfo ? { background: isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.09)" } : undefined)}
        {!isDataUrl ? tbtn("↗", t("新窗口打开原图"), () => window.open(src, "_blank")) : null}
        <div style={{ width: 1, height: 16, background: uiBorder, margin: "0 4px" }} />
        {notesEnabled ? tbtn("✎", t("批注（Notes）"), () => {
          setNotesOpen((open) => {
            const next = !open;
            if (next) { setRot(0); setTextMode(false); }
            return next;
          });
        }, notesOpen ? { background: isDark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.12)" } : undefined) : null}
      </div>
      </div>

      {/* Annotation overlay sharing the image transform (annotation mode never rotates). */}
      {notesEnabled && notesOpen && loaded && dims ? (
        <ImageNotesLayer width={dims.w} height={dims.h} scale={scale} pos={pos}
          notes={mediaNotes.notes} activeId={activeNoteId} onActivate={setActiveNoteId}
          onAdd={(anchor) => { const id = mediaNotes.add(anchor); if (id) setActiveNoteId(id); }} />
      ) : null}

      {/* 信息面板 */}
      {showInfo && (
        <div style={{ position: "absolute", top: 12, left: 12, minWidth: 200, maxWidth: "70%",
            padding: "10px 14px", borderRadius: 10, background: uiBg, backdropFilter: "blur(6px)",
            border: `1px solid ${uiBorder}`, boxShadow: "0 4px 14px rgba(0,0,0,0.25)",
            fontSize: 12, color: uiFg, lineHeight: 1.7, zIndex: 5, cursor: "default",
            pointerEvents: "auto", wordBreak: "break-all" }}
          onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 12.5 }}>{name}</div>
          {[
            [t("格式"), ext, false],
            [t("尺寸"), dims ? (dims.w + " × " + dims.h + " px") : "—", true],
            [t("大小"), typeof fileSize === "number" && fileSize > 0 ? formatSize(fileSize) : "—", false],
            [t("修改时间"), fmtTime(mtimeMs), false],
            [t("缩放"), pct + "%" + (mode === "fit" ? t("（适应窗口）") : ""), true],
            [t("旋转"), rot === 0 ? "—" : (rot + "°"), true],
          ].map(([k, v, mono]) => (
            <div key={k as string} style={{ display: "flex", gap: 10 }}>
              <span style={{ flex: "0 0 auto", opacity: 0.6 }}>{k}</span>
              <span style={{ fontFamily: mono ? "var(--font-mono, ui-monospace, monospace)" : undefined }}>{v as string}</span>
            </div>
          ))}
          {/* EXIF 区块：懒解析，点开 ⓘ 才拉取 */}
          {(() => {
            const rows = exifRows(exifData);
            return (
              <div style={{ marginTop: 6, paddingTop: 6, borderTop: `1px solid ${uiBorder}` }}>
                <div style={{ fontWeight: 600, marginBottom: 2, fontSize: 11.5, opacity: 0.75 }}>EXIF</div>
                {exifState === "loading" && <div style={{ opacity: 0.6, fontSize: 11.5 }}>{t("解析中…")}</div>}
                {exifState === "done" && rows.length === 0 && <div style={{ opacity: 0.6, fontSize: 11.5 }}>{t("无 EXIF 信息")}</div>}
                {rows.map(([k, v]) => (
                  k === "GPS" ? (
                    <div key={k} style={{ display: "flex", gap: 10 }}>
                      <span style={{ flex: "0 0 auto", opacity: 0.6 }}>{k}</span>
                      <a href={`https://www.openstreetmap.org/?mlat=${exifData!.Latitude}&mlon=${exifData!.Longitude}#map=16/${exifData!.Latitude}/${exifData!.Longitude}`}
                        target="_blank" rel="noreferrer" style={{ color: "#4f8ef7", textDecoration: "none" }}
                        onPointerDown={(e) => e.stopPropagation()}>{v.replace(" ↗", "")} ↗</a>
                    </div>
                  ) : (
                    <div key={k} style={{ display: "flex", gap: 10 }}>
                      <span style={{ flex: "0 0 auto", opacity: 0.6 }}>{k}</span>
                      <span>{v}</span>
                    </div>
                  )
                ))}
              </div>
            );
          })()}
          <div style={{ marginTop: 6, paddingTop: 6, borderTop: `1px solid ${uiBorder}`, opacity: 0.55, fontSize: 11 }}>
            {t("拖拽平移 · 滚轮缩放 · 双击 适应/100%")}
          </div>
        </div>
      )}

      {/* Notes panel + delivery feedback */}
      {notesEnabled && notesOpen ? (
        <NotesPanel notes={mediaNotes.notes} activeId={activeNoteId} onActivate={setActiveNoteId}
          onEdit={mediaNotes.edit} onRemove={mediaNotes.remove} onClear={mediaNotes.clear}
          onSend={() => void sendNotes()} delivery={mediaNotes.delivery} onDelivery={mediaNotes.setDelivery}
          canSend={mediaNotes.notes.some((note) => note.text.trim().length > 0)}
          sending={notesSending} onClose={() => setNotesOpen(false)} uiFg={uiFg} uiBg={uiBg} uiBorder={uiBorder} isDark={isDark}
          hint={t("在图片上点击或拖框，添加第一条批注")} />
      ) : null}
      {notesFb ? (
        <div style={{ position: "absolute", bottom: 64, left: "50%", transform: "translateX(-50%)",
            zIndex: 8, padding: "5px 12px", borderRadius: 999, background: "rgba(0,0,0,0.62)",
            color: "#fff", fontSize: 12, whiteSpace: "nowrap", pointerEvents: "none" }}>
          {notesFb}
        </div>
      ) : null}

      {/* 快捷键提示（首次加载后短暂显示可省略；此处仅放 title 提示在工具条上） */}
    </div>
  );
}
