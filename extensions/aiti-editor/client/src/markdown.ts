/**
 * aiti-editor · Markdown 预览/导出 HTML 渲染（自手写版原样搬运）。
 * vendor（marked / github-markdown css / mermaid）走扩展同源资产路由，不走 CDN。
 * gitChanges：源码行变更区间（1 起始、双闭）——预览内按块回算源码行号，命中块高亮，供父窗定位按钮跳转。
 * 围栏渲染（docs/aiti-editor-md-plugins-plan.md M0）：本文件只有**通用壳**（`.md-fence` CSS +
 * 分发脚本）——mermaid 等具体渲染器经 `__aitiEditor.registerMdRenderer` 注册，render 函数在父页，
 * iframe 运行时同源直取（见 md-mermaid.ts）。命不中围栏的文档零注入。
 * 导出离线自包含：render 函数进不了单文件，故 markdownExportHtml 仍自带一份 mermaid 内联脚本。
 */
import { getBase } from "./env.ts";
import { t } from "./host-shim.ts";
import { mdSlug } from "./lib.ts";
import { previewDocBase, rewriteElementUrls } from "./preview-resource.ts";

/** Escape text/attribute values interpolated into generated HTML. */
function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string
  ));
}

/**
 * 参与 srcdoc 构建的围栏渲染器描述（md-plugins M0 §3.1）。
 * 只有 `lang` + 已按主题求值的 `css` 需要烤进 srcdoc——`render` 是函数，不可序列化，
 * iframe 运行时经同源 `parent.__aitiEditor.resolveMdRenderers(lang)` 直取直调（方案 §4.1）。
 */
export interface MdFenceDescriptor {
  lang: string;
  css?: string;
}

/** 壳交给渲染器的上下文（渲染器只操作 view 与 actions 插槽，壳负责其余）。 */
export interface MdRenderCtx {
  dark: boolean;
  /** 预览 iframe 文档（同源）：临时节点/对话框挂这里 */
  iframeDoc: Document;
  /** 渲染器自己的资产基址（自托管 vendor：`base + "/assets/…"`） */
  base: string;
  /** 壳头部的操作按钮插槽（渲染器放自己的按钮；插到「源码」切换前用 insertBefore） */
  actions: HTMLElement;
}

/** 围栏渲染器注册项（`__aitiEditor.registerMdRenderer` 的入参）。 */
export interface MdRendererRegistration {
  id: string;
  /** 接管的围栏语言（```<lang>，仅 [\w-]） */
  lang: string;
  displayName?: string;
  /** 缺省 default；内置恒 default 且先注册 ⇒ 同优先级平局内置赢（§5.1） */
  priority?: "default" | "preferred" | "override";
  sourceExt?: string;
  /** 渲染器自己的预览样式（壳之外）；函数形态按主题求值后烤进 srcdoc */
  css?: string | ((dark: boolean) => string);
  /** 自托管资产基址（透传进 ctx.base；缺省 = aiti-editor 资产基址） */
  base?: string;
  /** 渲染：往 view 里写内容；throw/reject → 壳落错误态（文案取 message） */
  render(view: HTMLElement, code: string, ctx: MdRenderCtx): void | Promise<void>;
}

/** 围栏语言 id 合法性（要进 CSS class、正则与 `language-<lang>` class）。 */
export function isFenceLang(lang: any): boolean {
  return typeof lang === "string" && /^[\w-]+$/.test(lang);
}

/** 内容是否含指定语言的围栏（注入门禁：无围栏 → 渲染器代码零注入）。 */
export function hasFenceOf(content: string, lang: string): boolean {
  if (!isFenceLang(lang)) return false;
  return new RegExp("(^|\\n)[ \\t]*```[ \\t]*" + lang + "\\b").test(String(content || ""));
}

/** 本轮真正需要注入的渲染器（描述符 ∩ 内容实际含该围栏；注册序保持）。 */
export function activeFenceRenderers(content: string, renderers?: MdFenceDescriptor[]): MdFenceDescriptor[] {
  const out: MdFenceDescriptor[] = [];
  const seen: Record<string, boolean> = {};
  for (const r of renderers || []) {
    if (!r || !isFenceLang(r.lang) || seen[r.lang]) continue;
    if (!hasFenceOf(content, r.lang)) continue;
    seen[r.lang] = true;
    out.push(r);
  }
  return out;
}

/**
 * Convert a leading YAML frontmatter block (`---` … `---`) into an equivalent fenced
 * code block (```yaml … ```). Only the two delimiter lines are rewritten — the line
 * count is preserved exactly, so preview source-line mapping / git change highlighting
 * / smart-click line numbers stay aligned with the editor buffer (which is never touched;
 * preview & HTML/PDF export rendering only).
 */
export function frontmatterToFence(content: string): string {
  if (!/^---[ \t]*(?:\r?\n)/.test(content)) return content;
  const lines = content.split("\n"); // \r stays attached to each line (harmless)
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*\r?$/.test(lines[i])) { close = i; break; }
  }
  if (close < 0) return content; // no closing delimiter → not frontmatter (plain hr)
  // Fence must outlast any backtick run inside the body (CommonMark closing-fence rule)
  let maxTicks = 0;
  for (let j = 1; j < close; j++) {
    const t = lines[j].match(/^ {0,3}(`+)/);
    if (t && t[1].length > maxTicks) maxTicks = t[1].length;
  }
  const ticks = "`".repeat(Math.max(3, maxTicks + 1));
  lines[0] = ticks + "yaml" + (lines[0].endsWith("\r") ? "\r" : "");
  lines[close] = ticks + (lines[close].endsWith("\r") ? "\r" : "");
  return lines.join("\n");
}

/**
 * 围栏渲染块通用壳 CSS（§3.2：壳=边框/头部条/lang 标签/源码·预览切换/错误态，归内置；
 * 全渲染器统一视觉，渲染器只往 view 与 actions 插槽里放自己的东西）。
 * 仅在有渲染器命中围栏时注入——无图/无数学文档零字节。
 */
export function fenceShellCss(dark: boolean): string {
  const bg = dark ? "#0d1117" : "#fff";
  const fg = dark ? "#c9d1d9" : "#24292f";
  const bd = dark ? "#30363d" : "#d0d7de";
  const ac = dark ? "#58a6ff" : "#0969da";
  const mu = dark ? "#8b949e" : "#57606a";
  const hv = dark ? "#161b22" : "#f6f8fa";
  return `  /* ── 围栏渲染块（壳；视觉对齐 pi-web 图表块）── */
  .md-fence{margin:16px 0;overflow:hidden;border:1px solid ${bd};border-radius:6px;background:${hv}}
  .md-fence-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 10px;border-bottom:1px solid ${bd}}
  .md-fence-lang{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;font-weight:600;color:${mu}}
  .md-fence-actions{display:flex;gap:6px}
  .md-fbtn{padding:2px 8px;border:1px solid ${bd};border-radius:4px;background:transparent;color:${fg};font-family:inherit;font-size:11px;line-height:1.5;cursor:pointer}
  .md-fbtn:hover{background:${hv}}
  .md-fbtn.is-active{background:${dark ? "rgba(56,139,253,.15)" : "rgba(9,105,218,.1)"};color:${ac}}
  .md-fbtn[hidden]{display:none}
  /* 预览本体 = 真 button（键盘可达 / focus-visible / 高度上限；渲染器可接点击自开查看器） */
  .md-fence-view{display:block;width:100%;padding:12px;border:0;background:transparent;color:inherit;text-align:left;overflow:auto;max-height:min(600px,60vh)}
  .md-fence-view:focus-visible{outline:2px solid ${ac};outline-offset:-2px}
  .md-fence-view.md-fence-loading{min-height:120px}
  .md-fence-error{padding:8px 12px;color:${mu};font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  .md-fence.is-error .md-fence-view{display:none}
  .md-fence.srcmode .md-fence-view{display:none}
  .md-fence-src{display:none;margin:0;padding:11px 13px;background:${bg};font-size:12.5px;line-height:1.62;overflow:auto}
  .md-fence-src code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:transparent;padding:0;font-size:inherit}
  .md-fence.srcmode .md-fence-src{display:block}
`;
}

/**
 * 围栏分发脚本（iframe 内）：命中语言的围栏 `<pre>` 原位替换为 `.md-fence` 壳（顶层元素数
 * 1:1 保持 → 下方 git 行标注不受影响），再向父页取生效渲染器渲染。
 *
 * 边界：`parent.__aitiEditor` 取不到（父页不可达 / 独立打开该 srcdoc）→ 整块跳过，
 * 围栏保持普通代码块；`render` throw/reject → 壳落错误态（文案取异常 message）。
 */
export function fenceShellScript(dark: boolean, langs: string[]): string {
  const langsJson = JSON.stringify((langs || []).filter(isFenceLang));
  // Fence-shell copy is baked into the srcdoc: translate it here (the iframe has no ctx.t).
  const i18nJson = JSON.stringify({
    src: t("源码"),
    preview: t("预览"),
    previewChart: t("预览图表"),
    viewSource: t("查看源码"),
    rendering: t("正在渲染"),
    renderFailed: t("渲染失败"),
  });
  return `  // ── 围栏渲染器（md-plugins M0）：壳归内置（本段），render 函数在父页 ──
  // 函数不可序列化进 srcdoc；srcdoc 与父页同源（无 sandbox），故经 parent.__aitiEditor 直取直调。
  var MD_DARK = ${dark ? "true" : "false"};
  var __i18n = ${i18nJson};
  var __mdFence = [];
  // Fence pass: called for the initial render and for every incremental update (matches only
  // unwrapped pre > code, so it is idempotent). It used to run once at script evaluation, which
  // meant blocks inserted by an update were never rendered — hence the reusable entry point.
  document.__aitiFence = { pass: function(){
    var started = [];
    var ED = null;
    try { ED = window.parent.__aitiEditor; } catch (e) { return; }
    if (!ED || typeof ED.resolveMdRenderers !== "function") return;
    var langs = ${langsJson};
    var codes = document.querySelectorAll("#content pre > code");
    for (var i = 0; i < codes.length; i++) {
      var lm = (codes[i].className || "").match(/language-([\\w-]+)/);
      if (!lm || langs.indexOf(lm[1]) < 0) continue;
      var r = null;
      try { var q = ED.resolveMdRenderers(lm[1]); r = q && q[0]; } catch (e) { continue; }
      if (!r || typeof r.render !== "function") continue; // 该语言无生效渲染器 → 保持普通代码块
      var pre = codes[i].parentElement;
      var src = (codes[i].textContent || "").replace(/\\n$/, ""); // 同上游 MarkdownBody：去尾换行再交渲染
      var w = document.createElement("div"); w.className = "md-fence";
      var head = document.createElement("div"); head.className = "md-fence-head";
      function __esc(v){ return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"; }); }
      head.innerHTML = '<span class="md-fence-lang">' + __esc(lm[1]) + '</span>'
        + '<span class="md-fence-actions">'
        + '<button type="button" class="md-fbtn md-fence-toggle" title="' + __esc(__i18n.viewSource) + '">' + __esc(__i18n.src) + '</button>'
        + '</span>';
      var body = document.createElement("div"); body.className = "md-fence-body";
      // 预览本体用真 <button>（键盘可达 / hover / focus-visible；渲染器可自行接点击开查看器）
      var view = document.createElement("button");
      view.type = "button";
      view.className = "md-fence-view md-fence-loading";
      view.setAttribute("data-md-fence", lm[1]); // 渲染器据此定位自己的块（CSS + 事件委托，先于异步 render 就位）
      view.setAttribute("aria-label", __i18n.rendering + " " + lm[1] + "…");
      var err = document.createElement("div"); err.className = "md-fence-error"; err.hidden = true;
      var srcPre = document.createElement("pre"); srcPre.className = "md-fence-src";
      var srcCode = document.createElement("code"); srcCode.textContent = src;
      srcPre.appendChild(srcCode);
      body.appendChild(view); body.appendChild(err); body.appendChild(srcPre);
      w.appendChild(head); w.appendChild(body);
      pre.replaceWith(w);
      var it = { w: w, view: view, err: err, render: r.render, base: r.base || "", code: src, lang: lm[1] };
      __mdFence.push(it);
      started.push(it);
    }
    for (var k = 0; k < started.length; k++) __mdFenceRun(started[k]);
  } };
  document.__aitiFence.pass();
  function __mdFenceRun(it){
    var settled = false;
    function fail(msg){
      if (settled) return; settled = true;
      it.view.classList.remove("md-fence-loading");
      it.w.classList.add("is-error");
      it.err.textContent = msg || (it.lang + " " + __i18n.renderFailed);
      it.err.hidden = false;
    }
    function ok(){
      if (settled) return; settled = true;
      it.view.classList.remove("md-fence-loading");
      it.w.classList.add("is-ready");
    }
    var ctx = { dark: MD_DARK, iframeDoc: document, base: it.base, actions: it.w.querySelector(".md-fence-actions") };
    try {
      var p = it.render(it.view, it.code, ctx);
      if (p && typeof p.then === "function") p.then(ok, function(e){ fail(e && e.message); });
      else ok();
    } catch (e) { fail(e && e.message); }
  }
  // 壳上的「源码 / 预览」切换（渲染器无感；错误态一样能切回源码）
  document.addEventListener("click", function(e){
    var t = e.target;
    if (!t || !t.closest) return;
    var b = t.closest(".md-fence-toggle");
    if (!b) return;
    var fw = b.closest(".md-fence");
    if (!fw) return;
    var toSrc = !fw.classList.contains("srcmode");
    fw.classList.toggle("srcmode", toSrc);
    b.textContent = toSrc ? __i18n.preview : __i18n.src;
    b.title = toSrc ? __i18n.previewChart : __i18n.viewSource;
    b.classList.toggle("is-active", toSrc);
  });
`;
}

/**
 * Preview resource namespace baked into the markdown srcdoc.
 * `base` is the namespace root (…/preview/<ticket>/), `docDir` the document
 * directory relative to it. Both are absolute in production.
 */
export interface MdPreviewResource {
  base: string;
  docDir: string;
}

/**
 * Resolver + DOM rewriter for the markdown preview iframe.
 *
 * The iframe cannot rely on `<base>` alone: `/x` ignores the base path, and a
 * relative target above the namespace root must be rejected before a request
 * leaks out. Same rules as client/src/preview-resource.ts; the parity table in
 * preview-resource.test.mjs runs both implementations on one case list.
 */
function mdPreviewResourceScript(base: string, dir: string): string {
  return `  // ── preview resource namespace (relative + leading /, capped at the ticket root) ──
  var PV_BASE = ${JSON.stringify(base)};
  var PV_DIR = ${JSON.stringify(dir)};
  var PV_BS = String.fromCharCode(92);
  function pvSlash(s){ s = String(s == null ? "" : s); return s.indexOf(PV_BS) >= 0 ? s.split(PV_BS).join("/") : s; }
  function pvDecode(s){ try { return decodeURIComponent(s); } catch (e) { return s; } }
  function pvNorm(rel){
    var out = [], segs = pvSlash(rel).split("/");
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (!s || s === ".") continue;
      if (s === "..") { if (!out.length) return null; out.pop(); continue; }
      out.push(s);
    }
    return out.join("/");
  }
  function pvUrl(ref){
    ref = String(ref == null ? "" : ref).trim();
    if (!ref || ref.charAt(0) === "#") return "";
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) || ref.indexOf("//") === 0) return "";
    if (/^\\/(?:api|_next)(?:\\/|$)/.test(ref)) return "";
    var qi = ref.search(/[?#]/);
    var path = qi < 0 ? ref : ref.slice(0, qi);
    var suffix = qi < 0 ? "" : ref.slice(qi);
    if (!path) return "";
    var body = path.charAt(0) === "/" ? path.slice(1) : path;
    var norm = pvNorm((PV_DIR ? PV_DIR + "/" : "") + body);
    if (norm == null) return "";
    var enc = norm.split("/").map(function(s){ return encodeURIComponent(pvDecode(s)); }).join("/");
    return PV_BASE + enc + suffix;
  }
  function pvTrim(s){ return String(s == null ? "" : s).replace(/^[ \\t\\r\\n]+/, "").replace(/[ \\t\\r\\n]+$/, ""); }
  function pvSrcset(v){
    v = String(v == null ? "" : v);
    if (!v || v.indexOf("data:") >= 0) return v;
    return v.split(",").map(function(part){
      var p = part, lead = "";
      while (p && " \\t\\r\\n".indexOf(p.charAt(0)) >= 0) { lead += p.charAt(0); p = p.slice(1); }
      var sp = -1;
      for (var i = 0; i < p.length; i++) { if (" \\t\\r\\n".indexOf(p.charAt(i)) >= 0) { sp = i; break; } }
      var u = sp < 0 ? p : p.slice(0, sp);
      var rest = sp < 0 ? "" : p.slice(sp);
      return lead + (pvUrl(u) || u) + rest;
    }).join(",");
  }
  function pvCss(css){
    return String(css == null ? "" : css).replace(/url\\(([^)]*)\\)/g, function(all, inner){
      var s = pvTrim(inner);
      var q = (s.charAt(0) === '"' || s.charAt(0) === "'") ? s.charAt(0) : "";
      var u = q ? s.slice(1, -1) : s;
      var x = pvUrl(u);
      return x ? "url(" + q + x + q + ")" : all;
    });
  }
  function pvEsc(s){ return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function pvPlaceholder(ref, alt){
    var name = pvSlash(String(ref || "")).split("/").pop() || "image";
    var label = String(alt || name).slice(0, 72);
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="72">'
      + '<rect x="0.5" y="0.5" width="359" height="71" rx="6" fill="none" stroke="#8b949e" stroke-dasharray="4 3"/>'
      + '<text x="12" y="28" font-family="system-ui,sans-serif" font-size="12" fill="#8b949e">image not available</text>'
      + '<text x="12" y="50" font-family="ui-monospace,monospace" font-size="11" fill="#8b949e">' + pvEsc(label) + '</text>'
      + '</svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }
  var PV_ATTRS = { IMG: ["src"], SOURCE: ["src"], VIDEO: ["src", "poster"], AUDIO: ["src"], TRACK: ["src"], INPUT: ["src"], EMBED: ["src"], OBJECT: ["data"], IFRAME: ["src"], LINK: ["href"], A: ["href"] };
  function pvFixEl(el){
    if (!el || el.nodeType === 3) return;
    var tag = String(el.tagName || "").toUpperCase();
    var attrs = PV_ATTRS[tag] || null;
    if (attrs && el.getAttribute && el.setAttribute) {
      for (var i = 0; i < attrs.length; i++) {
        var a = attrs[i], v = el.getAttribute(a);
        if (!v) continue;
        var u = pvUrl(v);
        if (!u) continue;
        el.setAttribute("data-aiti-ref", v);
        el.setAttribute(a, u);
      }
    }
    if (el.getAttribute && el.setAttribute) {
      var ss = el.getAttribute("srcset");
      if (ss) el.setAttribute("srcset", pvSrcset(ss));
      var st = el.getAttribute("style");
      if (st) el.setAttribute("style", pvCss(st));
    }
    if (tag === "STYLE" && typeof el.textContent === "string") el.textContent = pvCss(el.textContent);
    var kids = el.children || [];
    for (var k = 0; k < kids.length; k++) pvFixEl(kids[k]);
  }
  document.addEventListener("error", function(e){
    var el = e && e.target;
    if (!el || String(el.tagName || "").toUpperCase() !== "IMG") return;
    if (el.getAttribute("data-aiti-broken") === "1") return;
    var failed = el.getAttribute("src") || "";
    el.setAttribute("data-aiti-broken", "1");
    el.setAttribute("src", pvPlaceholder(el.getAttribute("data-aiti-ref") || failed, el.getAttribute("alt") || ""));
    if (failed && window.fetch) fetch(failed, { headers: { Range: "bytes=0-0" } }).then(function(r){
      if (r.status !== 403) return null;
      return r.clone().json().catch(function(){ return null; }).then(function(d){
        if (d && d.error === "ticket is invalid or expired") {
          try { window.parent.postMessage({ type: "aiti-editor-preview-ticket-expired" }, __aitiMessageOrigin); } catch (e2) {}
        }
      });
    }).catch(function(){});
  }, true);
  document.__aitiPreview = { url: pvUrl, srcset: pvSrcset };
  document.addEventListener("click", function(e){
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    var href = a.getAttribute("data-aiti-ref") || a.getAttribute("href") || "";
    if (!href || href.charAt(0) === "#") return;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.indexOf("//") === 0) return;
    e.preventDefault();
    try { window.parent.postMessage({ type: "aiti-editor-preview-open", href: href }, __aitiMessageOrigin); } catch (err) {}
  }, true);
`;
}
export function markdownPreviewHtml(
  content: string,
  dark: boolean,
  gitChanges?: Array<{ start: number; end: number }>,
  smart = true,
  renderers?: MdFenceDescriptor[],
  preview?: MdPreviewResource,
): string {
  content = frontmatterToFence(content); // frontmatter → yaml fence（行数不变，行号映射不失准）
  const base = getBase();
  const bg = dark ? "#0d1117" : "#fff";
  const fg = dark ? "#c9d1d9" : "#24292f";
  const bd = dark ? "#30363d" : "#d0d7de";
  const ac = dark ? "#58a6ff" : "#0969da";
  const mu = dark ? "#8b949e" : "#57606a";
  const hv = dark ? "#161b22" : "#f6f8fa";
  const lines = content.split("\n");
  const tocItems: { level: number; text: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+(.+)/);
    if (m) tocItems.push({ level: m[1].length, text: m[2].trim() });
  }
  const tocTitle = t("内容目录");
  const pvBase = preview && preview.base ? String(preview.base) : "";
  const pvDir = preview && preview.docDir ? String(preview.docDir) : "";
  const pvDocBase = pvBase ? previewDocBase(pvBase, pvDir) : "";
  const pvScript = pvBase ? mdPreviewResourceScript(pvBase, pvDir) : "";
  let tocHtml = "";
  if (tocItems.length > 0) {
    tocHtml = "<div class=\"toc\"><div class=\"toc-title\">" + escapeHtml(tocTitle) + "</div>";
    for (const item of tocItems) {
      const anchor = mdSlug(item.text);
      tocHtml += "<div class=\"toc-item\" style=\"padding-left:" + ((item.level - 1) * 16) + "px\"><a href=\"#" + escapeHtml(anchor) + "\">" + escapeHtml(item.text) + "</a></div>";
    }
    tocHtml += "</div><hr>";
  }
  // TOC 作为静态标记放 #content 之外——不进 marked 解析流：
  // ① 避免 tocHtml 与正文首行 glue 导致首个标题被吞进 html 块；
  // ② lexer(content) 与 #content 子元素严格 1:1，git 变更块回算才不会失配而放弃标注。
  const escaped = encodeURIComponent(content);
  const changesJson = JSON.stringify(gitChanges && gitChanges.length ? gitChanges : []);
  // 预览 iframe：自托管 vendor（不走 CDN，同源资产路由）
  const cssHref = base + "/assets/vendor/github-markdown.min.css";
  const markedSrc = base + "/assets/vendor/marked.min.js";
  // 围栏渲染器门禁（延续 hasMermaidFence 语义）：命中才注壳 + 注渲染器自己的 css；零命中 = 零注入
  const fenceRs = activeFenceRenderers(content, renderers);
  const fenceLangs = fenceRs.map((r) => r.lang);
  const fenceCss = fenceRs.map((r) => r.css || "").join("");
  const messageOrigin = (() => {
    try {
      const origin = typeof location !== "undefined" ? location.origin : "";
      return origin && origin !== "null" ? origin : "http://localhost";
    } catch { return "http://localhost"; }
  })();
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
${pvDocBase ? '<base href="' + escapeHtml(pvDocBase) + '">' : ""}
<link rel="stylesheet" href="${cssHref}">
<style>
  /* 自适应全宽（不限 800px）：独立 viewer 大窗口铺满，窄窗/分栏自然收窄；边距随窗口适度放大 */
  body{max-width:none;margin:0 auto;padding:24px clamp(24px,4vw,64px);background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.6}
  .markdown-body{background:${bg};color:${fg}}
  .markdown-body pre{background:${dark?"#161b22":"#f6f8fa"}}
  .markdown-body code{background:${dark?"rgba(110,118,129,0.4)":"rgba(175,184,193,0.2)"}}
  .toc{margin-bottom:20px;padding:12px 16px;background:${dark?"#161b22":"#f6f8fa"};border-radius:8px;border:1px solid ${dark?"#30363d":"#d0d7de"}}
  .toc-title{font-weight:600;margin-bottom:8px;font-size:13px;text-transform:uppercase;color:${dark?"#8b949e":"#57606a"}}
  .toc-item a{color:${dark?"#58a6ff":"#0969da"};text-decoration:none;font-size:13px;line-height:1.8}
  .toc-item a:hover{text-decoration:underline}
  h1,h2,h3,h4,h5,h6{scroll-margin-top:12px}
  /* git 变更块标注：左绿条 + 浅绿底；定位跳转时闪一下 */
  .md-chg{box-shadow:inset 3px 0 0 var(--ok, #22c55e);background:color-mix(in srgb, var(--ok, #22c55e) 7%, transparent);border-radius:4px}
  .md-chg-flash{animation:mdchg 1.1s ease-out 1}
  @keyframes mdchg{0%{background:color-mix(in srgb, var(--ok, #22c55e) 32%, transparent)}100%{background:color-mix(in srgb, var(--ok, #22c55e) 7%, transparent)}}
  /* 弹层主题变量：msg-smart 卡片/按钮读 var(--bg) 等，iframe 内无宿主变量须自带 */
  :root{--bg:${bg};--border:${bd};--accent:${ac};--text-muted:${mu};--bg-hover:${hv}}
  /* 可点击提示：语义块 hover 左侧细条（不换 cursor，避免整篇像链接） */
  #content [data-aiti-blk]:hover{box-shadow:inset 2px 0 0 ${ac}}
  /* 弹层卡片容器点击穿透（msg-smart 在顶层文档注入同款规则；iframe 内须自带）：
     卡片 fixed 会盖住下方 1-2 行，不穿透则被盖住的行点不到 */
  [data-msg-smart-card]{pointer-events:none}
  [data-msg-smart-card] button{pointer-events:auto}
${fenceRs.length ? fenceShellCss(dark) + fenceCss : ""}
  </style></head><body class="markdown-body"><div id="tocHost">${tocHtml}</div><div id="content"></div>
<script src="${markedSrc}"></script>
<script>
  // ── Same-document incremental update runtime (plan §3.2) ──
  // The initial render and every disk/edit update share one pipeline:
  // renderInto → fence pass → annotate → TOC → scroll anchoring.
  // Block diffing compares the pristine render signatures (marked.parse top-level children) and
  // never the live DOM: fence renderers rewrite it (code blocks become wrappers, diagrams inject SVG), so a
  // live comparison would wipe diagrams back to code blocks.
  var __aitiContent = document.getElementById("content");
  var __aitiTocHost = document.getElementById("tocHost");
  var __aitiTocTitle = ${JSON.stringify(tocTitle)};
  var __aitiMessageOrigin = ${JSON.stringify(messageOrigin)};
  var __aitiState = { raw: null, chg: null, blocks: [] };
  var chgRanges = ${changesJson};
  var __mdChg = [];
  // Sanitize marked output before it reaches this same-origin iframe's DOM: raw HTML in a
  // markdown document must not become script in the editor's origin (event handlers,
  // javascript: URLs, script/iframe/object embeds).
  var __AITI_BAD_TAGS = { script:1, iframe:1, object:1, embed:1, applet:1, base:1, meta:1, link:1, frame:1, frameset:1, style:1 };
  var __AITI_URL_ATTRS = { href:1, src:1, action:1, formaction:1, poster:1, background:1 };
  function __aitiSafeUrl(v, isSrc){
    var s = String(v || ""), clean = "";
    for (var q = 0; q < s.length; q++) { var cc = s.charCodeAt(q); if (cc > 32) clean += s.charAt(q); }
    s = clean.toLowerCase();
    if (!s || s.charAt(0) === "#") return true;
    var colon = s.indexOf(":");
    if (colon < 0) return true; // relative path / query
    var scheme = s.slice(0, colon);
    if (scheme === "http" || scheme === "https" || scheme === "mailto" || scheme === "tel") return true;
    if (scheme === "data" && isSrc && s.slice(5, 11) === "image/") return true;
    return false;
  }
  function __aitiSanitize(root){
    var els = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (__AITI_BAD_TAGS[String(el.tagName || "").toLowerCase()]) { if (el.parentNode) el.parentNode.removeChild(el); continue; }
      var attrs = el.attributes || [];
      for (var a = attrs.length - 1; a >= 0; a--) {
        var nm = String(attrs[a].name || "").toLowerCase();
        var vl = String(attrs[a].value || "");
        var drop = nm.indexOf("on") === 0 || nm === "srcdoc" || nm === "style" || nm === "data";
        if (!drop && (__AITI_URL_ATTRS[nm] || nm.slice(-4) === "href")) drop = !__aitiSafeUrl(vl, nm === "src");
        if (drop) el.removeAttribute(attrs[a].name);
      }
    }
  }
  // 统一标题 id（对齐 TOC 锚点算法），供滚动同步/锚点跳转
  // 模板字符串内须双重转义：否则生成脚本的 \\w 会变成字面量 w，英文/数字锚点全部丢失。
  var slug = function(t){ return String(t).toLowerCase().replace(/[^\\w\\u4e00-\\u9fff]+/g,"-").replace(/^-|-$/g,"") || "section"; };

  // Block signature: outerHTML in production (exact); tag+attrs+text fallback for the vm/mini-dom stub
  function __aitiSig(el){
    try { if (typeof el.outerHTML === "string") return el.outerHTML; } catch (e) {}
    var out = el.tagName || "";
    if (el.attrs) { for (var k in el.attrs) out += " " + k + "=" + el.attrs[k]; }
    return out + "|" + (el.textContent || "") + "|" + (el.innerHTML || "");
  }
  function __aitiParseBlocks(raw){
    var tmp = document.createElement("div");
    tmp.innerHTML = marked.parse(raw);
    __aitiSanitize(tmp);
    ${pvScript ? "for (var pv = 0; pv < tmp.children.length; pv++) pvFixEl(tmp.children[pv]);" : ""}
    var nodes = Array.prototype.slice.call(tmp.children);
    var sigs = [];
    for (var i = 0; i < nodes.length; i++) sigs.push(__aitiSig(nodes[i]));
    return { nodes: nodes, sigs: sigs };
  }
  function __aitiSameChg(a, b){
    try { return JSON.stringify(a || []) === JSON.stringify(b || []); } catch (e) { return false; }
  }
  function __aitiScrollEl(){ return document.scrollingElement || document.documentElement; }
  function __aitiScrollTop(){ var el = __aitiScrollEl(); return el && typeof el.scrollTop === "number" ? el.scrollTop : 0; }
  function __aitiMaxScroll(){
    var el = __aitiScrollEl();
    var vh = (typeof window !== "undefined" && window.innerHeight) || 0;
    var sh = el && typeof el.scrollHeight === "number" ? el.scrollHeight : 0;
    return Math.max(0, sh - vh);
  }
  // Reading-position snapshot: scroll offset + ratio fallback + first visible block's source line and viewport offset
  function __aitiSnapshot(){
    var st = __aitiScrollTop();
    var max = __aitiMaxScroll();
    var line = 0, offset = 0;
    var kids = __aitiContent ? __aitiContent.children : [];
    for (var i = 0; i < kids.length; i++) {
      if (!kids[i].getBoundingClientRect) break;
      var r = kids[i].getBoundingClientRect();
      if (r && r.bottom > 0) { line = +(kids[i].getAttribute("data-src-start") || 0); offset = r.top; break; }
    }
    return { scrollTop: st, ratio: max > 0 ? st / max : 0, line: line, offset: offset };
  }
  // Restore the reading position: prefer the same source line (survives replaced/reflowed blocks), ratio fallback
  function __aitiRestore(snap){
    if (!snap) return;
    var y = null;
    if (snap.line) {
      var kids = __aitiContent ? __aitiContent.children : [];
      var best = null;
      for (var i = 0; i < kids.length; i++) {
        var s = +(kids[i].getAttribute("data-src-start") || 0);
        var e = +(kids[i].getAttribute("data-src-end") || s);
        if (s && s <= snap.line && snap.line <= e) { best = kids[i]; break; }
        if (!best && s && s > snap.line) best = kids[i]; // nearest following block (when the anchored one was removed)
      }
      if (best && best.getBoundingClientRect) { y = __aitiScrollTop() + best.getBoundingClientRect().top - (snap.offset || 0); }
    }
    if (y == null) y = snap.ratio ? snap.ratio * __aitiMaxScroll() : (snap.scrollTop || 0);
    try {
      window.__aitiSuppressScroll = true;
      window.scrollTo(0, Math.max(0, y));
      setTimeout(function(){ window.__aitiSuppressScroll = false; }, 120);
    } catch (e) {}
  }
  function __aitiEsc(v){ return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"; }); }
  function __aitiTocHtml(raw){
    var lines = String(raw || "").split("\\n"), items = [];
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(/^(#{1,6})\\s+(.+)/);
      if (m) items.push({ level: m[1].length, text: m[2].trim() });
    }
    if (!items.length) return "";
    var out = '<div class="toc"><div class="toc-title">' + __aitiEsc(__aitiTocTitle) + "</div>";
    for (var j = 0; j < items.length; j++) {
      out += '<div class="toc-item" style="padding-left:' + ((items[j].level - 1) * 16) + 'px"><a href="#' + __aitiEsc(slug(items[j].text)) + '">' + __aitiEsc(items[j].text) + "</a></div>";
    }
    return out + "</div><hr>";
  }
  function __aitiSyncToc(raw, cacheOnly){
    if (!__aitiTocHost) return;
    var html = __aitiTocHtml(raw);
    if (__aitiTocHost.__tocHtml === html) return;
    __aitiTocHost.__tocHtml = html;
    if (!cacheOnly) __aitiTocHost.innerHTML = html;
  }
  // Annotate: data-src-*/data-aiti-blk/data-code-start, heading ids, git change blocks. Recomputed after every apply.
  function __aitiAnnotate(raw, chg){
    var kids = Array.prototype.slice.call(__aitiContent.children);
    for (var hi = 0; hi < kids.length; hi++) {
      var tag = kids[hi].tagName;
      if (tag && /^H[1-6]$/.test(tag)) {
        var id = slug((kids[hi].textContent || "").trim());
        if (kids[hi].id !== id) kids[hi].id = id;
      }
      if (kids[hi].classList) kids[hi].classList.remove("md-chg");
    }
    __mdChg = [];
    var toks;
    try { toks = marked.lexer(raw); } catch (e) { return false; }
    var renderable = 0;
    for (var ti = 0; ti < toks.length; ti++) if (toks[ti].type !== "space") renderable++;
    // Top-level tokens and rendered top-level elements are 1:1; if not (e.g. an html block with
    // multiple roots), skip annotation (safe fallback).
    if (renderable !== kids.length) return false;
    var lineNum = 1, ki = 0;
    for (var ti2 = 0; ti2 < toks.length; ti2++) {
      var tk = toks[ti2];
      var rawStr = tk.raw || "";
      var nlRaw = (rawStr.match(/\\n/g) || []).length;
      if (tk.type === "space") { lineNum += nlRaw; continue; }
      var el = kids[ki++];
      var endsNl = rawStr.slice(-1) === "\\n";
      var s = lineNum, e2 = lineNum + nlRaw - (endsNl ? 1 : 0);
      el.setAttribute("data-src-start", s);
      el.setAttribute("data-src-end", e2);
      // Smart-click anchor: data-aiti-blk lets the parent look the element up; code blocks also
      // record the source line of their first code line (fence row is not code → +1; indented blocks no offset).
      el.setAttribute("data-aiti-blk", ki - 1);
      if (el.tagName === "PRE" && tk.type === "code") {
        var fenced = tk.codeBlockStyle ? tk.codeBlockStyle === "fenced" : /^[ \\t]{0,3}[\\u0060~]{3}/.test(rawStr);
        el.setAttribute("data-code-start", s + (fenced ? 1 : 0));
      }
      for (var ci = 0; ci < chg.length; ci++) {
        if (chg[ci].start <= e2 && chg[ci].end >= s) { el.classList.add("md-chg"); __mdChg.push(el); break; }
      }
      lineNum += nlRaw;
    }
    return true;
  }
  // Replace only the changed range: blocks outside the common prefix/suffix are rebuilt
  // (streaming append → pure append, existing block nodes keep their identity).
  function __aitiApply(raw, chg){
    raw = String(raw == null ? "" : raw);
    chg = Array.isArray(chg) ? chg : [];
    if (__aitiState.raw === raw && __aitiSameChg(__aitiState.chg, chg)) return { ok: true, changed: false, blocks: __aitiState.blocks.length };
    var next = __aitiParseBlocks(raw);
    var old = __aitiState.blocks || [];
    var initial = __aitiState.raw === null;
    var snap = initial ? null : __aitiSnapshot();
    var lim = Math.min(old.length, next.sigs.length);
    var p = 0;
    while (p < lim && old[p] === next.sigs[p]) p++;
    var s = 0;
    while (s < lim - p && old[old.length - 1 - s] === next.sigs[next.sigs.length - 1 - s]) s++;
    var oldEnd = old.length - s, newEnd = next.sigs.length - s;
    if (initial) {
      __aitiContent.innerHTML = "";
      for (var i0 = 0; i0 < next.nodes.length; i0++) __aitiContent.appendChild(next.nodes[i0]);
    } else {
      var kids = Array.prototype.slice.call(__aitiContent.children);
      for (var r = p; r < oldEnd; r++) { if (kids[r]) kids[r].remove(); }
      var anchor = kids[oldEnd] || null;
      for (var n = p; n < newEnd; n++) __aitiContent.insertBefore(next.nodes[n], anchor);
    }
    __aitiState.raw = raw; __aitiState.chg = chg; __aitiState.blocks = next.sigs;
    chgRanges = chg;
    // Fence rendering only touches newly inserted pre > code (already-wrapped ones do not match; idempotent)
    try { if (document.__aitiFence && typeof document.__aitiFence.pass === "function") document.__aitiFence.pass(); } catch (e) {}
    __aitiAnnotate(raw, chg);
    __aitiSyncToc(raw, initial);
    if (!initial) __aitiRestore(snap);
    // Source-line span of the replaced blocks: lets the parent decide whether an open card's
    // anchor was touched (without relying on DOM element identity across the patch).
    var srcFrom = null, srcTo = null;
    if (oldEnd > p || newEnd > p) {
      var live = __aitiContent.children;
      var to = Math.min(Math.max(p, newEnd - 1), live.length - 1);
      for (var qi = Math.min(p, live.length - 1); qi <= to; qi++) {
        var s0 = +(live[qi].getAttribute("data-src-start") || 0);
        var e0 = +(live[qi].getAttribute("data-src-end") || s0);
        if (!s0) continue;
        if (srcFrom == null || s0 < srcFrom) srcFrom = s0;
        if (srcTo == null || e0 > srcTo) srcTo = e0;
      }
    }
    return { ok: true, changed: true, prefix: p, removed: oldEnd - p, added: newEnd - p, blocks: next.sigs.length, srcFrom: srcFrom, srcTo: srcTo };
  }
${pvScript}
${fenceRs.length ? fenceShellScript(dark, fenceLangs) : ""}
  // 智能点击上报（aiti-msg-smart 弹层）：点击语义块 / 代码行 → postMessage 给父窗。
  // 消息只带语义（文本 + 源码行区间 + 行号/字符偏移），DOM 元素由父窗按 data-aiti-blk 回查。
  var SMART = ${smart ? "1" : "0"};
  function __aitiNonCollapsed() {
    try { var s2 = window.getSelection(); return !!(s2 && !s2.isCollapsed && s2.rangeCount > 0 && s2.toString().trim()); } catch (e) { return false; }
  }
  // pre 内点击 → 逻辑行号 + 字符偏移（对齐 msg-smart clickedLineInfo：caret 定位，换行行也准）
  function __aitiLineOf(pre, x, y) {
    var txt = pre.textContent || "";
    var lines = txt.split("\\n");
    if (!lines.length) return null;
    var off = -1, row = -1;
    var cfn = document.caretRangeFromPoint
      ? function(a, b){ try { return document.caretRangeFromPoint(a, b); } catch (e) { return null; } }
      : (document.caretPositionFromPoint
        ? function(a, b){ try { var p = document.caretPositionFromPoint(a, b); return p ? p.getRange() : null; } catch (e) { return null; } }
        : null);
    if (cfn) {
      var rg = cfn(x, y);
      if (rg && rg.startContainer && (rg.startContainer === pre || pre.contains(rg.startContainer))) {
        var node = rg.startContainer, o = rg.startOffset, abs = 0, ok = false;
        if (node === pre) { abs = 0; for (var i = 0; i < o && i < pre.childNodes.length; i++) { abs += (pre.childNodes[i].textContent || "").length; } ok = true; }
        else if (node.nodeType === 3) {
          var w = document.createTreeWalker(pre, 4), n = w.nextNode();
          while (n) { if (n === node) { abs += o; ok = true; break; } abs += n.textContent.length; n = w.nextNode(); }
        }
        if (ok) {
          off = abs; row = 0;
          for (var j = 0; j < off && j < txt.length; j++) if (txt.charCodeAt(j) === 10) row++;
        }
      }
    }
    if (row < 0) { row = 0; off = -1; } // 兑底：取不到 caret 就按首行处理
    if (row >= lines.length) return null;
    return { row: row, off: off, text: lines[row] };
  }
  function __aitiPostClick(el, x, y) {
    var blk = el.getAttribute("data-aiti-blk") || "";
    var cs = el.getAttribute("data-code-start");
    var li = cs ? __aitiLineOf(el, x, y) : null;
    if (li && cs) {
      window.parent.postMessage({ type: "aiti-editor-preview-click", blk: blk, kind: "code-line",
        text: li.text, row: li.row, charOffset: li.off, x: x, y: y,
        srcStart: (+cs) + li.row, srcEnd: (+cs) + li.row }, __aitiMessageOrigin);
      return;
    }
    window.parent.postMessage({ type: "aiti-editor-preview-click", blk: blk, kind: "block",
      text: el.textContent || "", row: null, charOffset: null, x: x, y: y,
      srcStart: +el.getAttribute("data-src-start"), srcEnd: +el.getAttribute("data-src-end") }, __aitiMessageOrigin);
  }
  // 拦截锚点链接点击：滚到文档内对应标题（不触发父页面导航/AI 窗）
  document.addEventListener("click", function(e){
    var a = e.target && e.target.closest ? e.target.closest('a[href^="#"]') : null;
    if (a) {
      e.preventDefault();
      e.stopPropagation();
      var id = a.getAttribute("href").slice(1);
      var el = document.getElementById(id);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      if (window.parent) window.parent.postMessage({ type: "aiti-editor-scroll", anchor: id }, __aitiMessageOrigin);
      return;
    }
    if (!SMART || __aitiNonCollapsed()) return; // 划选收尾的 click 不开弹层
    var t = e.target;
    if (t && t.nodeType === 3) t = t.parentElement;
    var blk = t && t.closest ? t.closest("#content [data-aiti-blk]") : null;
    if (blk) __aitiPostClick(blk, e.clientX, e.clientY);
  }, true);
  // 预览滚动 → 按比例通知父窗口（编辑器跟随；连续滑动不跳变）
  var _lastPm = 0;
  window.addEventListener("scroll", function(){
    if (window.__aitiSuppressScroll) return;
    var now = Date.now();
    if (now - _lastPm < 80) return;
    _lastPm = now;
    var el = document.scrollingElement || document.documentElement;
    var max = Math.max(0, el.scrollHeight - window.innerHeight);
    var pct = max > 0 ? window.scrollY / max : 0;
    window.parent.postMessage({ type: "aiti-editor-scroll-pct", pct: pct }, __aitiMessageOrigin);
  }, { passive: true });
  // 预览内选区/点击 → 通知父窗口（@ 提及时识别选区来源：preview）。
  // 消息携带选中文本 + 由 data-src-start/end 反推的源码行区间：父窗用 mouseup 时捕获的存储值，
  // 避免点击 @ 按钮时 iframe 已失焦、getSelection() 为空而只出 @file 无 #Lx。
  function __aitiSelText() {
    var sel = window.getSelection();
    return sel && sel.toString ? sel.toString() : "";
  }
  function __aitiSelLoc() {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    var node = sel.anchorNode;
    if (node && node.nodeType === 3) node = node.parentNode;
    while (node) {
      if (node.getAttribute && node.getAttribute("data-src-start")) {
        return { start: +node.getAttribute("data-src-start"), end: +node.getAttribute("data-src-end") };
      }
      node = node.parentNode;
    }
    return null;
  }
  function __aitiPostSel() {
    window.parent.postMessage({ type: "aiti-editor-preview-sel", loc: __aitiSelLoc(), text: __aitiSelText() }, __aitiMessageOrigin);
  }
  document.addEventListener("mouseup", __aitiPostSel);
  document.addEventListener("keyup", __aitiPostSel);
  // ── 来源行标注：marked 顶层 token 的 raw 回算源码行区间（始终计算，供 @ 引用/定位恢复行号）──
  // ── git 变更块高亮：与变更区间相交的块附加 .md-chg（有变更才标）──
  // 父窗发 {type:"aiti-editor-chg-goto", idx} 循环滚动到第 idx 个变更块并闪烁
  window.addEventListener("message", function(ev){
    if (ev.source !== window.parent) return;
    var m = ev.data;
    if (!m || m.type !== "aiti-editor-chg-goto" || !__mdChg.length) return;
    var el = __mdChg[((m.idx % __mdChg.length) + __mdChg.length) % __mdChg.length];
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("md-chg-flash");
    void el.offsetWidth;
    el.classList.add("md-chg-flash");
  });
  // Parent-facing API: apply = same-document incremental update; snapshot/restore = reading position
  // for the manual full reload and for rebuild paths.
  document.__aitiMd = {
    version: 1,
    apply: __aitiApply,
    snapshot: __aitiSnapshot,
    restore: __aitiRestore,
    scrollToLine: function(line){ __aitiRestore({ line: line, offset: 0, scrollTop: 0, ratio: 0 }); },
    blockCount: function(){ return __aitiState.blocks.length; },
    rawLength: function(){ return (__aitiState.raw || "").length; }
  };
  __aitiApply(decodeURIComponent("${escaped}"), ${changesJson});
</script>
</body></html>`;
}

/** 内容是否含 mermaid 围栏（导出内联 mermaid vendor 的判据；预览侧门禁走 hasFenceOf(lang)） */
export function hasMermaidFence(content: string): boolean {
  return hasFenceOf(content, "mermaid");
}

// 自托管 vendor 文本缓存（导出 HTML/PDF 内联用，不走 CDN）
const _vendorTextCache: Record<string, string> = {};
async function _vendorText(p: string): Promise<string> {
  if (_vendorTextCache[p]) return _vendorTextCache[p];
  const r = await fetch(getBase() + p, { cache: "no-store" });
  if (!r.ok) throw new Error(t("vendor 加载失败: {p}", { p }));
  const text = await r.text(); // not "t": that would shadow the imported translate fn (TDZ on the throw line)
  _vendorTextCache[p] = text;
  return text;
}

export async function markdownRenderHtml(content: string, dark: boolean, title: string): Promise<string> {
  content = frontmatterToFence(content); // 同预览：frontmatter → yaml fence
  const bg = dark ? "#0d1117" : "#fff";
  const fg = dark ? "#c9d1d9" : "#24292f";
  const lines = content.split("\n");
  const tocItems: { level: number; text: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+(.+)/);
    if (m) tocItems.push({ level: m[1].length, text: m[2].trim() });
  }
  let tocHtml = "";
  if (tocItems.length > 0) {
    tocHtml = "<div class=\"toc\"><div class=\"toc-title\">Contents</div>";
    for (const item of tocItems) {
      const anchor = item.text.toLowerCase().replace(/[^\w\u4e00-\u9fff]+/g, "-").replace(/^-|-$/g, "") || "section";
      tocHtml += "<div class=\"toc-item\" style=\"padding-left:" + ((item.level - 1) * 16) + "px\"><a href=\"#" + escapeHtml(anchor) + "\">" + escapeHtml(item.text) + "</a></div>";
    }
    tocHtml += "</div><hr>";
  }
  // 同预览：TOC 静态标记放 #content 外，正文单独 parse（避免 glue 吞首标题）
  const escaped = encodeURIComponent(content);
  // 导出 HTML：内联自托管 vendor（marked + github-markdown css），文件自包含可离线打开；
  // 含 mermaid 围栏才内联 mermaid.min.js（3.5MB，无图导出零膨胀）
  const withMermaid = hasMermaidFence(content);
  const [gmCss, markedInline, mermaidInline] = await Promise.all([
    _vendorText("/assets/vendor/github-markdown.min.css"),
    _vendorText("/assets/vendor/marked.min.js"),
    withMermaid ? _vendorText("/assets/vendor/mermaid.min.js") : Promise.resolve(""),
  ]);
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + escapeHtml(title || "export") + '</title>'
    + '<style>' + gmCss + '</style>'
    + '<style>body{max-width:860px;margin:0 auto;padding:24px 32px;background:' + bg + ';color:' + fg + ';font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.6}'
    + '.markdown-body{background:' + bg + ';color:' + fg + '}'
    + '.markdown-body pre{background:' + (dark ? "#161b22" : "#f6f8fa") + '}'
    + '.markdown-body code{background:' + (dark ? "rgba(110,118,129,0.4)" : "rgba(175,184,193,0.2)") + '}'
    + '.toc{margin-bottom:20px;padding:12px 16px;background:' + (dark ? "#161b22" : "#f6f8fa") + ';border-radius:8px;border:1px solid ' + (dark ? "#30363d" : "#d0d7de") + '}'
    + '.toc-title{font-weight:600;margin-bottom:8px;font-size:13px;text-transform:uppercase;color:' + (dark ? "#8b949e" : "#57606a") + '}'
    + '.toc-item a{color:' + (dark ? "#58a6ff" : "#0969da") + ';text-decoration:none;font-size:13px;line-height:1.8}'
    + '.toc-item a:hover{text-decoration:underline}'
    + '@media print{body{padding:0}.toc{break-after:auto}}'
    + '.md-export-mermaid{padding:12px;overflow:auto}.md-export-mermaid svg{display:block;margin:0 auto;max-width:100%}'
    + '</style></head><body class="markdown-body">' + tocHtml + '<div id="content"></div>'
    + '<script>' + markedInline + '</script>'
    + '<script>(function(){'
    + 'var BAD={script:1,iframe:1,object:1,embed:1,applet:1,base:1,meta:1,link:1,frame:1,frameset:1,style:1};'
    + 'var UA={href:1,src:1,action:1,formaction:1,poster:1,background:1};'
    + 'function safe(v,isSrc){var s=String(v||""),c="";for(var q=0;q<s.length;q++){var cc=s.charCodeAt(q);if(cc>32)c+=s.charAt(q);}s=c.toLowerCase();if(!s||s.charAt(0)==="#")return true;var i=s.indexOf(":");if(i<0)return true;var p=s.slice(0,i);if(p==="http"||p==="https"||p==="mailto"||p==="tel")return true;if(p==="data"&&isSrc&&s.slice(5,11)==="image/")return true;return false;}'
    + 'function sanitize(root){var els=root.querySelectorAll("*");for(var i=0;i<els.length;i++){var el=els[i];if(BAD[String(el.tagName||"").toLowerCase()]){if(el.parentNode)el.parentNode.removeChild(el);continue;}var as=el.attributes||[];for(var a=as.length-1;a>=0;a--){var nm=String(as[a].name||"").toLowerCase(),vl=String(as[a].value||"");var drop=nm.indexOf("on")===0||nm==="srcdoc"||nm==="style"||nm==="data";if(!drop&&(UA[nm]||nm.slice(-4)==="href"))drop=!safe(vl,nm==="src");if(drop)el.removeAttribute(as[a].name);}}}'
    + 'var root=document.createElement("div");root.innerHTML=marked.parse(decodeURIComponent("' + escaped + '"));sanitize(root);'
    + 'var content=document.getElementById("content");while(root.firstChild)content.appendChild(root.firstChild);'
    + '})();<' + '/script>'
    + (withMermaid
      ? '<script>' + mermaidInline + '</script>'
        + '<script>(async function(){'
        + 'try{mermaid.initialize({startOnLoad:false,securityLevel:"strict",suppressErrorRendering:true,theme:' + (dark ? '"dark"' : '"default"') + '});}catch(e){return;}'
        + 'var codes=document.querySelectorAll("#content pre > code");'
        + 'for(var i=0;i<codes.length;i++){var c=codes[i];var m=(c.className||"").match(/language-([\\w-]+)/);'
        + 'if(!m||m[1]!=="mermaid")continue;var pre=c.parentElement,code=c.textContent||"";'
        + 'try{var ok=await mermaid.parse(code,{suppressErrors:true});if(!ok)throw new Error("invalid");'
        + 'var r=await mermaid.render("mdx-mermaid-"+i,code);'
        + 'var div=document.createElement("div");div.className="md-export-mermaid";div.innerHTML=r.svg;pre.replaceWith(div);}catch(e){}}'
        + '})()<' + '/script>'
      : '')
    + '</body></html>';
}

/**
 * Resolve once every image under the document has settled (load or error),
 * or after `timeoutMs` (printing must never hang on a dead image).
 */
export function waitForDocImages(doc: Document, timeoutMs = 8000): Promise<void> {
  const root: any = doc && typeof (doc as any).querySelectorAll === "function" ? doc : (doc ? doc.documentElement : null);
  const imgs: any[] = root && typeof root.querySelectorAll === "function" ? Array.from(root.querySelectorAll("img")) : [];
  const pending = imgs.filter((img) => !img.complete);
  if (!pending.length) return Promise.resolve();
  return new Promise((resolve) => {
    let left = pending.length;
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, timeoutMs);
    for (const img of pending) {
      let settled = false;
      const one = () => { if (settled) return; settled = true; left -= 1; if (left <= 0) finish(); };
      img.addEventListener("load", one, { once: true });
      img.addEventListener("error", one, { once: true });
    }
  });
}

/**
 * Prepare an already-rendered export document for printing (PDF export).
 * While the document still lives inside pi-web, relative references are rewritten
 * through the preview namespace (same resolver as the markdown preview) and the
 * call waits for images to settle, so the printed PDF keeps its pictures.
 * The exported HTML file is intentionally left alone: once it leaves pi-web it
 * should keep the author's original relative paths
 * (docs/aiti-editor-preview-resource-resolution-plan.md, section 7).
 */
export async function preparePrintDocument(doc: Document, ns: MdPreviewResource | null, timeoutMs = 8000): Promise<void> {
  if (!doc) return;
  if (ns && ns.base) {
    try {
      rewriteElementUrls(doc.documentElement as any, ns);
      // Base covers references the walker does not know (e.g. SVG <image href> created by
      // mermaid after this point): relative URLs resolve inside the preview namespace.
      const head: any = doc.head;
      if (head && typeof head.querySelector === "function" && !head.querySelector("base")) {
        const b = doc.createElement("base");
        b.setAttribute("href", previewDocBase(ns.base, ns.docDir));
        head.insertBefore(b, head.firstChild || null);
      }
    } catch { /* best effort: printing still proceeds */ }
  }
  await waitForDocImages(doc, timeoutMs);
}
