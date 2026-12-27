/**
 * aiti-editor · HTML 预览面板（快速态 srcdoc / 真预览态服务路由）。
 *
 * 方案：docs/aiti-editor-html-preview-plan.md §3.4
 * 纯逻辑在 `./html.ts`（node --test 直测），本文件只做装配与消息接线。
 *
 * 安全边界（不可谈判）：两态文档都落 **opaque origin**——快速态 `sandbox="allow-scripts …"`
 * 且**永不写 allow-same-origin**；真预览态由服务端响应头 `Content-Security-Policy: sandbox …`
 * 负责（iframe 上不再叠 sandbox 属性，避免双重限制里的 `csp` 属性兼容性差异）。
 * 所以预览里的 `fetch`/`localStorage`/读父页 DOM 必然失败——那是设计目标，不是 bug（方案 §七-1）。
 */
import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { editorBase, ensureEditorTicket, t } from "./host-shim.ts";
import { getPopover } from "./md-smart";
import { buildPreviewShim, PREVIEW_MSG } from "../../preview/preview-shim";
import {
  buildHtmlPreviewSrcdoc, previewUrl, resolvePreviewRel,
  VIEWPORT_PRESETS, viewportWidthOf, viewportStyle,
} from "./html";
import { auditHtml } from "./html-audit";
import {
  absPreviewBase, blockMediaUrls, docDirRel, entryRel, namespaceRootOf, previewBasePath, previewDocBase,
  rewriteElementUrls, type PreviewNamespace,
} from "./preview-resource";
import { uiConfirm } from "@aiti-ai/ext-shared/ui-dialogs";

export interface HtmlPreviewPaneProps {
  filePath: string;
  /** Project root for the preview namespace ("" = entry file directory only) */
  root?: string;
  /** 编辑器当前缓冲（快速态「未保存即所见」；缺席则退回已加载文本） */
  getBufferText: () => string;
  /** 路径票据（"" / null = 未签发或已失效：真预览不可用，快速态也拿不到兄弟资源） */
  ticket: string | null;
  /** 内容变更计数（父页 300ms 防抖后自增）→ 快速态 srcdoc 的重建触发器 */
  previewTick: number;
  dirty: boolean;
  onSave: () => void;
  dark: boolean;
  showToast: (kind: string, text: string) => void;
  /** 相对链接改道：在 dock 里打开预览目录内的目标文件 */
  onOpenPath: (absPath: string) => void;
}

interface Report { kind: string; level: string; text: string }

type Prefs = { mode: "fast" | "served"; scripts: boolean; viewport: string };
const PREF_KEY = "pi:editor:html-preview";
const REPORTS_CAP = 50;
// Initial/fallback bar height. The bar wraps (flexWrap) on narrow viewports, so the live
// height is measured with a ResizeObserver and drives the content offset below.
const BAR_H = 32;
const DEFAULT_PREFS: Prefs = { mode: "fast", scripts: false, viewport: "auto" };

/**
 * Rewrite URL-bearing attributes of the buffered HTML before it becomes srcdoc.
 * DOMParser builds an inert document (no subresource loads), so this is safe and
 * catches raw HTML, inline styles and srcset in one pass. Falls back to the
 * original string when DOMParser is unavailable (non-browser tests).
 */
function rewriteHtmlBuffer(html: string, ns: PreviewNamespace, blockMedia: boolean): string {
  if (!ns.base || typeof DOMParser === "undefined") return html;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    rewriteElementUrls(doc.documentElement as any, ns);
    if (blockMedia) blockMediaUrls(doc.documentElement as any);
    const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] || "<!DOCTYPE html>";
    return doctype + doc.documentElement.outerHTML;
  } catch { return html; }
}

/** 预览偏好（跨 tab 保持；读失败退默认——「脚本默认关」是用户拍板的，不能靠猜）。 */
function readPrefs(): Prefs {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(PREF_KEY) : null;
    if (!raw) return DEFAULT_PREFS;
    const d = JSON.parse(raw) as Partial<Prefs>;
    return {
      mode: d && d.mode === "served" ? "served" : "fast",
      scripts: !!(d && d.scripts === true),
      viewport: d && typeof d.viewport === "string" && VIEWPORT_PRESETS.some((x) => x.id === d.viewport) ? d.viewport : "auto",
    };
  } catch { return DEFAULT_PREFS; }
}

function savePrefs(p: Prefs): void {
  try { if (typeof localStorage !== "undefined") localStorage.setItem(PREF_KEY, JSON.stringify(p)); } catch { /* 写不进就在本 tab 内保持 */ }
}

const barS: Record<string, string | number> = {
  position: "absolute", top: 0, left: 0, right: 0, zIndex: 20,
  display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap",
  padding: "4px 10px", fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)",
  color: "var(--text,#1a1a1a)", background: "var(--bg,#fff)",
  borderBottom: "1px solid var(--border,#e0e0e0)",
};
const segS = (active: boolean, tone = "#7c3aed"): Record<string, string | number> => ({
  fontSize: 11, padding: "2px 8px", height: 22, cursor: "pointer", whiteSpace: "nowrap",
  border: "1px solid " + (active ? tone : "var(--border,#d0d0d0)"), borderRadius: 6,
  background: active ? "rgba(124,58,237,.10)" : "var(--bg,#fff)",
  color: active ? tone : "var(--text,#1a1a1a)", fontFamily: "inherit",
});
const btnS: Record<string, string | number> = {
  fontSize: 11, padding: "2px 8px", height: 22, cursor: "pointer", whiteSpace: "nowrap",
  border: "1px solid var(--border,#d0d0d0)", borderRadius: 6,
  background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)", fontFamily: "inherit",
};

export function HtmlPreviewPane(props: HtmlPreviewPaneProps) {
  const prefs0 = useRef<Prefs | null>(null);
  if (!prefs0.current) prefs0.current = readPrefs();
  const [mode, setMode] = useState<Prefs["mode"]>(prefs0.current.mode);
  const [scripts, setScripts] = useState<boolean>(prefs0.current.scripts);
  const [viewport, setViewport] = useState<string>(prefs0.current.viewport);
  const [reports, setReports] = useState<Report[]>([]);
  const [showReports, setShowReports] = useState(false);
  const [docRel, setDocRel] = useState("");
  const [loaded, setLoaded] = useState(false);
  // Trust is per document and never persisted: same-origin grants the page full
  // access to the workbench, so it must be re-confirmed on every open. "auto" lets
  // the static audit decide (script-free and risk-free documents are trusted
  // without a dialog); "on"/"off" are explicit user overrides.
  const [trustChoice, setTrustChoice] = useState<"auto" | "on" | "off">("auto");
  const [blocked, setBlocked] = useState(0);
  const [bust, setBust] = useState(0);
  // Measured toolbar height: on narrow screens the bar wraps to several rows and a fixed
  // offset would let it overlap the top of the preview.
  const [barH, setBarH] = useState(BAR_H);
  const barRef = useRef<HTMLDivElement | null>(null);
  // Trust flags already written to the current ticket (POST preview-trust).
  const [trustSync, setTrustSync] = useState<{ ticket: string; trusted: boolean; tight: boolean } | null>(null);
  // 票据本地覆盖：父页每文件只签发一次（TTL 1h 滑动），过期后真预览会静默 403——
  // 刷新动作顺手走一遍 ensureEditorTicket（客户端缓存命中即零请求，过期才真的换票）
  const [tkOver, setTkOver] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const measure = () => setBarH(el.offsetHeight || BAR_H);
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  /** Reading position reported by the shim (opaque origin → the parent cannot read scroll). */
  const scrollRatioRef = useRef(0);
  /** When the selection card opened (dismiss window: the same-gesture closing click is ignored) */
  const selOpenAtRef = useRef(0);

  const freshTicket = useCallback((force = false) => {
    // force: the server dropped the ticket (extension reload / dev HMR) while this page still caches it.
    ensureEditorTicket(props.filePath, props.root || undefined, force).then(setTkOver).catch(() => { /* issuance failed: the not-ready hint below covers it */ });
  }, [props.filePath, props.root]);
  // One automatic ticket retry per opened file when a subresource fails (opaque origin cannot
  // inspect the 403 itself, but a reload-dropped ticket is the common cause). Reset per file.
  const autoRetriedRef = useRef(false);
  useEffect(() => { autoRetriedRef.current = false; }, [props.filePath]);

  const persist = useCallback((patch: Partial<Prefs>) => {
    savePrefs({ mode, scripts, viewport, ...patch });
  }, [mode, scripts, viewport]);

  // Preview bases: namespace root (shim link prefix) + document dir (<base> and relative resolution)
  const ticket = tkOver || props.ticket || "";
  const nsRoot = namespaceRootOf(props.filePath, props.root || "");
  const rootBase = previewBasePath(editorBase(), ticket);
  const abs = absPreviewBase(rootBase, typeof location !== "undefined" ? location.href : "");
  const docDir = docDirRel(props.filePath, nsRoot);
  const entry = entryRel(props.filePath, nsRoot);
  const docBase = abs ? previewDocBase(abs, docDir) : "";
  const ns = useMemo<PreviewNamespace>(() => ({ base: abs, docDir }), [abs, docDir]);

  // Static audit of the buffered document: decides the automatic trust state.
  // Content changes arrive as previewTick (same signal as the srcdoc rebuild).
  const audit = useMemo(
    () => auditHtml(props.getBufferText() || "", { base: abs }),
    [props.filePath, props.previewTick, abs], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const autoTrusted = trustChoice === "auto" && audit.safe;
  const trusted = trustChoice === "on" || autoTrusted;
  // Auto-trusted documents keep the no-egress CSP: trust is about showing media,
  // not about giving the document a network channel.
  const tight = autoTrusted;

  const fastDoc = useMemo(() => {
    if (mode !== "fast") return "";
    // Rebuild carries the last reported reading position (plan §3.4): the parent cannot read
    // scroll out of the sandboxed document, so the shim restores it on load.
    const shim = buildPreviewShim({ base: abs, docRel: entry, restoreRatio: scrollRatioRef.current });
    return buildHtmlPreviewSrcdoc({
      content: rewriteHtmlBuffer(props.getBufferText() || "", ns, !trusted),
      base: docBase,
      scripts,
      dark: props.dark,
      shim,
      blockMedia: !trusted,
      tight,
    }).doc;
    // deps 里是「内容变了」的信号本身，不是 getBufferText（每次渲染新函数，放进去等于每帧重渲染）
  }, [mode, props.previewTick, abs, docBase, entry, ns, scripts, props.dark, trusted, tight]); // eslint-disable-line react-hooks/exhaustive-deps

  // Trust lives on the ticket (POST /t/<ticket>/preview-trust), never in the URL.
  // Gate the served iframe until the current ticket carries the current decision.
  const trustReady = mode !== "served" || (!!trustSync
    && trustSync.ticket === ticket && trustSync.trusted === trusted && trustSync.tight === tight);
  // 入口恒为票据文件本身：站内链接由 shim 改道到 dock（不在此框架里导航），
  // 所以 shim 报回的 docRel 只作面包屑显示——回流进 src 会自己刷自己
  const servedSrc = mode === "served" && abs && trustReady
    ? previewUrl(abs, entry, { scripts, v: bust, restore: scrollRatioRef.current })
    : "";
  const src = mode === "fast" ? fastDoc : servedSrc;

  // Write the trust decision onto the ticket before the served document loads.
  // A stale ticket (extension reload) answers 403 → force a fresh one once.
  useEffect(() => {
    if (mode !== "served" || !ticket) return;
    if (trustSync && trustSync.ticket === ticket && trustSync.trusted === trusted && trustSync.tight === tight) return;
    let cancelled = false;
    (async () => {
      const body = JSON.stringify({ trusted, tight });
      const post = (tk: string) => fetch(editorBase() + "/t/" + tk + "/preview-trust", {
        method: "POST", headers: { "content-type": "application/json" }, body,
      });
      let tk = ticket;
      let r = await post(tk);
      if (r.status === 403) {
        tk = await ensureEditorTicket(props.filePath, props.root || undefined, true);
        if (cancelled) return;
        setTkOver(tk);
        r = await post(tk);
      }
      if (cancelled || !r.ok) return;
      setTrustSync({ ticket: tk, trusted, tight });
      setBust((v) => v + 1);
    })().catch(() => { /* the bar keeps the untrusted view */ });
    return () => { cancelled = true; };
  }, [mode, ticket, trusted, tight, trustSync, props.filePath, props.root]);

  // 换文档 = 上一份的报错/装载状态作废
  useEffect(() => { setReports([]); setShowReports(false); setLoaded(false); }, [src]);
  // A trust switch rebuilds the document; the old blocked count belongs to the old one.
  useEffect(() => { setBlocked(0); }, [trusted]);
  // File switch (same-tab ‹ › navigation): ticket override, breadcrumb and trust belong to the previous document
  useEffect(() => { setTkOver(null); setDocRel(""); setTrustChoice("auto"); setBlocked(0); setTrustSync(null); }, [props.filePath]);

  const requestTrust = useCallback(async () => {
    if (trusted) return;
    let ok = false;
    try {
      ok = await uiConfirm({
        message: t("信任此 HTML？信任后它按同源页面运行：可读取工作台数据并调用 API。"),
        danger: true,
      });
    } catch { ok = false; }
    if (ok) setTrustChoice("on");
  }, [trusted]);

  // iframe → 父页（三型消息，见 preview/preview-shim.ts）。校验 e.source：预览文档虽无同源能力，
  // 消息面仍是全局的——别的 iframe/窗口也能 postMessage 到这儿
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      const d = e.data as Record<string, unknown> | null;
      if (!d || typeof d.type !== "string") return;
      const fr = iframeRef.current;
      if (!fr || !fr.contentWindow || e.source !== fr.contentWindow) return;
      if (d.type === PREVIEW_MSG.ready) {
        setLoaded(true);
        if (typeof d.blocked === "number") setBlocked(d.blocked);
        if (mode === "served" && typeof d.docRel === "string") setDocRel(d.docRel);
        return;
      }
      if (d.type === PREVIEW_MSG.trust) { void requestTrust(); return; }
      if (d.type === PREVIEW_MSG.open) {
        const rel = typeof d.rel === "string" ? d.rel : "";
        const target = resolvePreviewRel(props.filePath, rel, nsRoot);
        if (!target) { props.showToast("warn", t("链接指向预览目录之外，未改道")); return; }
        props.onOpenPath(target);
        return;
      }
      if (d.type === PREVIEW_MSG.scroll) {
        if (typeof d.ratio === "number" && d.ratio >= 0 && d.ratio <= 1) scrollRatioRef.current = d.ratio;
        return;
      }
      if (d.type === PREVIEW_MSG.report) {
        const rep = {
          kind: typeof d.kind === "string" ? d.kind : "console",
          level: typeof d.level === "string" ? d.level : "error",
          text: typeof d.text === "string" ? d.text : "",
        };
        setReports((rs) => [rep, ...rs].slice(0, REPORTS_CAP));
        // Opaque origin: the iframe cannot read the 403, so retry once with a fresh ticket when a
        // subresource fails. A genuinely missing file reports again but the flag stops the loop.
        if (rep.kind === "error" && rep.text.indexOf("Resource failed to load") === 0 && !autoRetriedRef.current) {
          autoRetriedRef.current = true;
          freshTicket(true);
          setBust((v) => v + 1);
        }
      }
      if (d.type === PREVIEW_MSG.select) {
        // Cross-origin selection → msg-smart card (rect mode): container-viewport coords plus the
        // iframe's live parent-page position are translated by the engine; the card renders in the
        // top document, overlaying the iframe (opaque origin forbids entering the container doc;
        // in-container scroll is invisible to us so the card does not follow — click-away/10s
        // auto-dismiss covers it). No line ranges here → quote prefix is a bare @file.
        const api = getPopover();
        if (!api) return;
        selOpenAtRef.current = Date.now();
        const text = typeof d.text === "string" ? d.text : "";
        const top = Number(d.top), left = Number(d.left), bottom = Number(d.bottom);
        const width = Number(d.width), height = Number(d.height);
        if (!text || ![top, left, bottom, width, height].every((n) => Number.isFinite(n))) return;
        const p = props.filePath;
        api.open({
          isSelection: true,
          text,
          element: null,
          rect: { top, left, bottom, width, height },
          frame: fr,
          cwd: p.slice(0, p.lastIndexOf("/")),
          decorateQuote: (q: string) => "@" + p + "\n" + q,
          caps: { fileExternalRoots: false },
        });
      }
      if (d.type === PREVIEW_MSG.dismiss) {
        // Clicks inside the cross-origin container never reach the parent (events do not cross
        // document boundaries) → the shim reports them and we close the card here; the same-gesture
        // click right after opening arrives instantly and is swallowed by the time window
        // (same pattern as the top-level outsideHandler).
        if (Date.now() - selOpenAtRef.current < 250) return;
        try { getPopover()?.close(); } catch { /* ignore */ }
        return;
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [mode, props.filePath, props.showToast, props.onOpenPath, nsRoot, freshTicket, requestTrust]);

  const errs = reports.filter((r) => r.level === "error").length;
  const vpWidth = viewportWidthOf(viewport);
  const st = viewportStyle(vpWidth, props.dark);

  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden", background: "var(--bg,#fff)" }}>
      <div ref={barRef} style={barS}>
        <span style={{ display: "inline-flex", gap: 4 }}>
          <button type="button" style={segS(mode === "fast")} title={t("编辑器缓冲直接进 srcdoc：未保存即所见，相对资源走预览路由")}
            onClick={() => { setMode("fast"); persist({ mode: "fast" }); }}>{t("快速")}</button>
          <button type="button" style={segS(mode === "served")} title={t("iframe 指向服务端磁盘文档：原生相对解析与站内导航（未保存编辑不可见）")}
            onClick={() => { if (!abs) { props.showToast("warn", t("票据未就绪，真预览暂不可用")); return; } setMode("served"); setDocRel(""); freshTicket(); persist({ mode: "served" }); }}>{t("真预览")}</button>
        </span>
        <button type="button" style={segS(trusted, "#dc2626")}
          title={trusted
            ? (tight
              ? t("静态审核通过（无脚本、无外部引用）：已自动放行媒体并信任。点击收回。")
              : t("已信任：此页面与 pi-web 同源（可读工作台数据、调用 API）。点击收回信任。"))
            : t("不信任：保持沙箱，图片/媒体不加载。点击信任后按同源页面运行。")
              + (audit.risks.length ? " " + t("审核未通过：{why}", { why: audit.risks.join(", ") }) : "")}
          onClick={() => { if (trusted) setTrustChoice("off"); else void requestTrust(); }}>
          {t("信任 HTML") + " " + (trusted ? (tight ? t("●自动") : t("●开")) : t("○关"))}
        </button>
        {!trusted && blocked > 0 && (
          <span style={{ color: "#b45309", whiteSpace: "nowrap" }}>{t("已阻止 {n} 个资源", { n: blocked })}</span>
        )}
        <button type="button" style={segS(scripts, "#0891b2")}
          title={scripts
            ? (trusted
              ? t("作者脚本执行中（已信任：与 pi-web 同源）")
              : t("作者脚本执行中（仍无同源能力：fetch/localStorage/读父页 DOM 不可用）"))
            : t("作者脚本已剥离（快速态剥 srcdoc／真预览态服务端剥响应）；预览自身的报错回传与链接改道不受影响")}
          onClick={() => { const v = !scripts; setScripts(v); persist({ scripts: v }); }}>
          {t("脚本") + " " + (scripts ? t("●开") : t("○关"))}
        </button>
        <select value={viewport} title={t("视口宽度预设（只改宽度，不伪造 UA／像素比——设备模拟是 devtools 的活）")}
          style={{ ...btnS, height: 24, padding: "2px 4px" }}
          onChange={(e) => { const v = e.target.value; setViewport(v); persist({ viewport: v }); }}>
          {VIEWPORT_PRESETS.map((v) => <option key={v.id} value={v.id} title={t(v.title)}>{t(v.label)}</option>)}
        </select>
        <button type="button" style={btnS} title={mode === "served" ? t("重新拉取磁盘文档（换破缓存参数）") : t("用当前缓冲重建预览")}
          onClick={() => { freshTicket(true); setBust((v) => v + 1); }}>↻ {t("刷新")}</button>
        {props.dirty && mode === "served" && (
          <button type="button" style={{ ...btnS, borderColor: "color-mix(in srgb, var(--warn, #f59e0b) 60%, transparent)", color: "#b45309" }}
            title={t("真预览读的是磁盘文件，当前有未保存修改")}
            onClick={() => { props.onSave(); freshTicket(true); setBust((v) => v + 1); }}>{t("保存并刷新")}</button>
        )}
        {docRel ? (
          <span title={t("当前预览文档：{p}", { p: docRel })}
            style={{ opacity: .7, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 170 }}>{docRel}</span>
        ) : (mode === "fast" ? <span style={{ opacity: .55 }}>{t("缓冲 · 未保存可见")}</span> : null)}
        <span style={{ flex: 1 }} />
        {reports.length > 0 && (
          <button type="button" style={segS(showReports, errs ? "#dc2626" : "#b45309")}
            title={t("预览内 console／报错回传（上限 {n} 条，最新在前）", { n: REPORTS_CAP })}
            onClick={() => setShowReports((v) => !v)}>
            {"⚠ " + reports.length + (errs ? " · " + errs + " err" : "")}
          </button>
        )}
      </div>
      <div style={{ ...st.wrap, top: barH }}>
        {mode === "served" && !abs ? (
          <div style={{ padding: 40, textAlign: "center", color: "var(--text-dim,#888)", fontSize: 12 }}>
            {t("票据未就绪或已过期——重开文件或切回「快速」")}
          </div>
        ) : mode === "served" && !trustReady ? (
          <div style={{ padding: 40, textAlign: "center", color: "var(--text-dim,#888)", fontSize: 12 }}>
            {t("正在同步信任状态…")}
          </div>
        ) : (
          <iframe
            ref={iframeRef}
            key={mode + ":" + bust}
            title={t("HTML 预览")}
            // Untrusted fast mode: sandbox without allow-same-origin = opaque origin (the hard boundary).
            // Trusted (either mode) or served mode: no sandbox attribute here; served untrusted mode
            // gets its origin isolation from the response CSP: sandbox.
            sandbox={mode === "fast" && !trusted ? "allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock" : undefined}
            // A previewed page may copy (buttons/scripts); without this the framed document cannot.
            allow="clipboard-write"
            src={mode === "served" ? src : undefined}
            srcDoc={mode === "fast" ? src : undefined}
            // The blank frame during navigation uses the page background (no white flash in dark mode)
            style={{ ...st.frame, background: props.dark ? "#0d1117" : "#fff" }}
          />
        )}
        {src && !loaded && (
          <div style={{ position: "absolute", left: "50%", bottom: 14, transform: "translateX(-50%)", zIndex: 25,
            fontSize: 11, color: "var(--text-dim,#888)", background: "var(--bg,#fff)",
            border: "1px solid var(--border,#e0e0e0)", borderRadius: 999, padding: "3px 10px", whiteSpace: "nowrap" }}>
            {t("等待预览装载…（久候无响应多为脚本出错或资源路径越出预览目录）")}
          </div>
        )}
        {showReports && (
          <div style={{ position: "absolute", right: 10, top: 6, width: 400, maxWidth: "80%", maxHeight: "70%",
            overflowY: "auto", zIndex: 30, background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)",
            borderRadius: 8, boxShadow: "0 8px 28px rgba(0,0,0,.18)", padding: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 4px 6px" }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-dim,#888)" }}>{t("预览上报 · {n}", { n: reports.length })}</span>
              <span style={{ flex: 1 }} />
              <button type="button" style={btnS} onClick={() => {
                try {
                  navigator.clipboard?.writeText(reports.map((r) => "[" + r.level + "] " + r.text).join("\n"));
                  props.showToast("ok", t("已复制上报内容"));
                } catch { props.showToast("warn", t("复制失败")); }
              }}>{t("复制")}</button>
              <button type="button" style={btnS} onClick={() => { setReports([]); setShowReports(false); }}>{t("清空")}</button>
            </div>
            {reports.map((r: Report, i: number) => (
              <div key={i} style={{ display: "flex", gap: 6, alignItems: "baseline", padding: "3px 4px",
                borderTop: "1px solid var(--border,#eee)", fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>
                <span style={{ flexShrink: 0, color: r.level === "error" ? "#dc2626" : r.level === "warn" ? "#b45309" : "var(--text-dim,#888)" }}>
                  {(r.kind === "error" ? "✖" : r.kind === "notice" ? "ⓘ" : "•") + " " + r.level}
                </span>
                <span style={{ wordBreak: "break-all" }}>{r.text}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
