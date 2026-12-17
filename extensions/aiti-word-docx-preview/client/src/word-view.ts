/**
 * aiti-word-docx-preview · .docx 高保真预览视图（provider.render 挂载回调，纯 DOM 无 JSX）。
 *
 * 数据流（方案 §2.2）：host.readFile（票据流式字节）→ docx-preview renderAsync → HTML 渲染。
 * 纯预览：不注册 ContentProvider.write，编辑诉求由能力联动路由到 aiti-word-superdoc / aiti-onlyoffice。
 */
import { loadDocxPreview, loadJSZip } from "./word-vendor";

/** 加载占位（vendor 首拉期间给反馈，不白屏） */
function loadingPane(text: string): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-word-loading", "1");
  el.style.cssText = "position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--text-muted,#888);font-size:13px;background:var(--bg,#fff);z-index:5;";
  const spinner = document.createElement("div");
  spinner.style.cssText = "width:22px;height:22px;border-radius:50%;border:2.5px solid var(--border,#e0e0e0);border-top-color:var(--primary,#6366f1);animation:aiti-word-spin 0.8s linear infinite;";
  const label = document.createElement("div");
  label.textContent = text;
  el.append(spinner, label);
  if (!document.getElementById("aiti-word-spin-style")) {
    const style = document.createElement("style");
    style.id = "aiti-word-spin-style";
    style.textContent = "@keyframes aiti-word-spin{to{transform:rotate(360deg)}}";
    document.head.appendChild(style);
  }
  return el;
}

function clearLoading(container: HTMLElement): void {
  container.querySelectorAll("[data-word-loading]").forEach((n) => n.remove());
}

/** 错误态（含「尝试其他编辑器」提示位——打开方式菜单在宿主工具条 ▦） */
function errorPane(title: string, detail: string): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = "flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;color:var(--danger, #f87171);font-size:13px;padding:16px;text-align:center;";
  const t = document.createElement("div"); t.textContent = title;
  const d = document.createElement("div"); d.style.cssText = "color:var(--text-dim,#888);font-size:12px;word-break:break-all;max-width:80%;"; d.textContent = detail;
  const hint = document.createElement("div"); hint.style.cssText = "color:var(--text-dim,#888);font-size:12px;";
  hint.textContent = "可用工具条「▦ 打开方式」切换其他编辑器";
  el.append(t, d, hint);
  return el;
}

/** docx-preview 样式作用域隔离：渲染产物自带 <style>，包一层类名防宿主样式互串 */
const VIEW_CLASS = "aiti-docx-preview-body";

/**
 * .docx 预览视图（docx-preview 高保真渲染，分页容器）。
 * 返回 { el, dispose }（provider.render 契约）。
 */
export function renderDocxPreviewView(host: any, ctx: { filePath: string }): { el: HTMLElement; dispose(): void } {
  const el = document.createElement("div");
  el.style.cssText = "display:flex;flex-direction:column;height:100%;overflow:hidden;background:var(--bg,#fff);position:relative;";
  // Top bar: source label (left, ellipsis on narrow screens) + zoom controls (right)
  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;align-items:center;gap:8px;padding:5px 12px;font-size:11px;color:var(--text-dim,#888);border-bottom:1px solid var(--border,#e0e0e0);flex-shrink:0;";
  const barLabel = document.createElement("div");
  barLabel.style.cssText = "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  barLabel.textContent = "Word 文档(docx-preview 高保真预览 · 只读)";
  const viewport = document.createElement("div");
  viewport.style.cssText = "flex:1;min-height:0;overflow:auto;position:relative;background:var(--bg-panel,#f5f5f5);";
  el.append(bar, viewport);
  viewport.appendChild(loadingPane("加载文档渲染引擎…"));

  let dead = false;
  let blobUrls: string[] = [];
  let docxBytes: Uint8Array | null = null;

  // Render container: docx-preview injects its own paginated wrapper (.docx-wrapper);
  // styles go into a hidden styleContainer. Flex column keeps the page centered, and
  // "safe center" falls back to start when zoomed content overflows so it stays scrollable.
  const body = document.createElement("div");
  body.className = VIEW_CLASS;
  body.style.cssText = "display:flex;flex-direction:column;align-items:safe center;padding:12px 12px 48px;";
  const styleHost = document.createElement("div");
  styleHost.style.display = "none";

  // Zoom: fit-to-width by default (fixed-width Word pages scale down on narrow/mobile
  // viewports instead of being clipped); +/- steps 10%, range 30%..300%.
  // Implemented with transform: scale() + a sizer div that reserves the scaled
  // layout box — CSS zoom is inconsistent on some mobile engines (layout not
  // scaled with the paint → phantom horizontal scrollbars).
  let zoomMode: number | "fit" = "fit";
  let docWidth = 0;
  let docHeight = 0;
  let applied = 1;
  let wrapperEl: HTMLElement | null = null;
  let sizerEl: HTMLElement | null = null;
  let resizeObs: ResizeObserver | null = null;

  function applyZoom(): void {
    if (!wrapperEl || !sizerEl) return;
    // Intrinsic size measured once after render, before any transform (layout
    // size never changes with transform, so this stays valid across re-fits)
    if (!docWidth) docWidth = wrapperEl.offsetWidth || 794;
    if (!docHeight) docHeight = wrapperEl.offsetHeight || 1123;
    const avail = Math.max(120, viewport.clientWidth - 24);
    const target = zoomMode === "fit" ? Math.min(1, avail / docWidth) : zoomMode;
    applied = target;
    wrapperEl.style.transform = `scale(${target})`;
    wrapperEl.style.transformOrigin = "top left";
    sizerEl.style.width = `${Math.round(docWidth * target)}px`;
    sizerEl.style.height = `${Math.round(docHeight * target)}px`;
    pctLabel.textContent = `${Math.round(applied * 100)}%`;
    const active = zoomMode === "fit";
    btnFit.style.background = active ? "var(--primary,#6366f1)" : "transparent";
    btnFit.style.color = active ? "#fff" : "var(--text,#333)";
    btnFit.style.borderColor = active ? "var(--primary,#6366f1)" : "var(--border,#e0e0e0)";
  }

  function stepZoom(delta: number): void {
    zoomMode = Math.min(3, Math.max(0.3, Math.round((applied + delta) * 10) / 10));
    applyZoom();
  }

  const pctLabel = document.createElement("span");
  pctLabel.style.cssText = "min-width:34px;text-align:center;color:var(--text,#333);";
  pctLabel.textContent = "100%";
  const mkBtn = (text: string, title: string): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.title = title;
    b.style.cssText = "width:22px;height:20px;line-height:1;border:1px solid var(--border,#e0e0e0);border-radius:4px;background:transparent;color:var(--text,#333);font-size:13px;padding:0;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;";
    b.textContent = text;
    return b;
  };
  const btnOut = mkBtn("−", "缩小");
  const btnIn = mkBtn("+", "放大");
  const btnFit = mkBtn("适应", "适应宽度(窗口变化时自动重算)");
  btnFit.style.width = "auto";
  btnFit.style.padding = "0 6px";
  btnFit.style.fontSize = "11px";
  const zoomBox = document.createElement("div");
  zoomBox.style.cssText = "display:flex;align-items:center;gap:3px;flex-shrink:0;";
  zoomBox.append(btnOut, pctLabel, btnIn, btnFit);

  // ── Export menu (HTML / PDF / Markdown) ──
  // HTML reuses the rendered DOM + docx-preview styles (blob images inlined as data URLs),
  // PDF prints that HTML, Markdown converts the original .docx bytes through the shared
  // converter (images packed next to the .md in a zip).
  const stem = (ctx.filePath.split(/[\\/]/).pop() || "document").replace(/\.[^.]+$/, "");
  const baseLabel = barLabel.textContent || "";
  function showExportError(e: unknown): void {
    barLabel.textContent = "导出失败：" + (e instanceof Error ? e.message : String(e));
    barLabel.style.color = "var(--danger,#f87171)";
    setTimeout(() => { barLabel.textContent = baseLabel; barLabel.style.color = ""; }, 4000);
  }
  function downloadBlob(name: string, blob: Blob): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
  async function standaloneHtml(): Promise<string> {
    if (!docxBytes) throw new Error("文档尚未加载完成");
    const clone = body.cloneNode(true) as HTMLElement;
    for (const img of [...clone.querySelectorAll("img")]) {
      const src = img.getAttribute("src") || "";
      if (!src.startsWith("blob:")) continue;
      try {
        const b = await (await fetch(src)).blob();
        img.setAttribute("src", await new Promise<string>((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(String(fr.result));
          fr.onerror = rej;
          fr.readAsDataURL(b);
        }));
      } catch { /* keep the blob URL: the page still renders in this browser */ }
    }
    return "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>" + esc(stem) + "</title>" + styleHost.innerHTML
      + "<style>body{margin:0;background:#f5f5f5}.docx-wrapper{background:transparent;padding:20px}section.docx{box-shadow:0 1px 4px rgba(0,0,0,.14);margin:0 auto 16px}</style></head><body>"
      + clone.innerHTML + "</body></html>";
  }
  async function exportHtml(): Promise<void> {
    downloadBlob(stem + ".html", new Blob([await standaloneHtml()], { type: "text/html;charset=utf-8" }));
  }
  async function exportPdf(): Promise<void> {
    const html = await standaloneHtml();
    const w = window.open("", "_blank", "width=1000,height=800");
    if (!w) throw new Error("弹窗被拦截");
    w.document.open();
    w.document.write(html);
    w.document.close();
    await new Promise((r) => setTimeout(r, 600)); // let layout settle before printing
    try { w.focus(); w.print(); } catch { /* popup closed by the user */ }
  }
  async function exportMarkdown(): Promise<void> {
    if (!docxBytes) throw new Error("文档尚未加载完成");
    const [{ docxToMarkdown }, JSZip] = await Promise.all([
      import("@aiti-ai/ext-shared/docx-to-markdown"),
      loadJSZip(),
    ]);
    const r = await docxToMarkdown(docxBytes, { imageDir: "images" });
    if (!r.images.length) {
      downloadBlob(stem + ".md", new Blob([r.markdown], { type: "text/markdown;charset=utf-8" }));
      return;
    }
    const zip = new JSZip();
    zip.file(stem + ".md", r.markdown);
    for (const img of r.images) zip.file("images/" + img.name, img.bytes);
    downloadBlob(stem + ".md.zip", await zip.generateAsync({ type: "blob" }));
  }

  const exportBox = document.createElement("div");
  exportBox.style.cssText = "position:relative;flex-shrink:0;";
  const exportBtn = mkBtn("导出 ▾", "导出为 HTML / PDF / Markdown");
  exportBtn.style.width = "auto";
  exportBtn.style.padding = "0 7px";
  exportBtn.style.fontSize = "11px";
  const exportMenu = document.createElement("div");
  exportMenu.style.cssText = "display:none;position:absolute;top:calc(100% + 4px);right:0;z-index:60;min-width:150px;padding:5px;border:1px solid var(--border,#e0e0e0);border-radius:8px;background:var(--bg,#fff);box-shadow:0 6px 18px rgba(0,0,0,.15);";
  let offMenu: (() => void) | null = null;
  const closeMenu = () => { exportMenu.style.display = "none"; if (offMenu) { offMenu(); offMenu = null; } };
  const menuItem = (label: string, fn: () => Promise<void>) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.style.cssText = "display:block;width:100%;text-align:left;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:var(--text,#333);font-size:12px;cursor:pointer;white-space:nowrap;";
    b.addEventListener("mouseenter", () => { b.style.background = "var(--bg-hover,#f3f4f6)"; });
    b.addEventListener("mouseleave", () => { b.style.background = "transparent"; });
    b.addEventListener("click", () => { closeMenu(); fn().catch(showExportError); });
    exportMenu.append(b);
  };
  menuItem("导出 HTML", exportHtml);
  menuItem("导出 PDF", exportPdf);
  menuItem("导出 Markdown", exportMarkdown);
  // AI repair: the docx is @-mentioned; the converted Markdown is inline (this view has no
  // server route to persist a second file, and the inline text is what the AI edits).
  menuItem("导出 Markdown 并 AI 修复", async () => {
    if (!docxBytes) throw new Error("文档尚未加载完成");
    const { docxToMarkdown } = await import("@aiti-ai/ext-shared/docx-to-markdown");
    const r = await docxToMarkdown(docxBytes, { imageDir: "images" });
    const append = (host as any).appendText;
    if (typeof append !== "function") throw new Error("当前窗口不支持发送到聊天输入框");
    const prompt = "对比修复：下面是由 @ 的 Word 文档导出的 Markdown。按 aiti-editor 的 docx-roundtrip skill（skills/docx-roundtrip/SKILL.md）检查标题层级、表格、列表、脚注、公式（OMML → LaTeX）和代码块语言；不要改动事实内容，只输出修复后的 Markdown。";
    append("@" + ctx.filePath + "\n" + prompt + "\n\n" + r.markdown + "\n");
  });
  exportBtn.addEventListener("click", () => {
    if (exportMenu.style.display === "block") { closeMenu(); return; }
    exportMenu.style.display = "block";
    const onDown = (ev: MouseEvent) => { if (!exportBox.contains(ev.target as Node)) closeMenu(); };
    document.addEventListener("mousedown", onDown);
    offMenu = () => document.removeEventListener("mousedown", onDown);
  });
  exportBox.append(exportBtn, exportMenu);

  bar.append(barLabel, exportBox, zoomBox);

  btnOut.addEventListener("click", () => stepZoom(-0.1));
  btnIn.addEventListener("click", () => stepZoom(0.1));
  btnFit.addEventListener("click", () => { zoomMode = "fit"; applyZoom(); });
  // Re-fit when the viewport resizes (rotation, panel drag, window resize)
  resizeObs = new ResizeObserver(() => { if (zoomMode === "fit") applyZoom(); });
  resizeObs.observe(viewport);

  (async () => {
    const read = await host.readFile();
    if (dead) return;
    docxBytes = read.data;
    const docx = await loadDocxPreview();
    if (dead) return;
    clearLoading(viewport);
    viewport.append(styleHost, body);
    await docx.renderAsync(read.data, body, styleHost, {
      inWrapper: true,
      breakPages: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      ignoreFonts: false,
      useBase64URL: false,
      experimental: true,
    });
    if (dead) return;
    // Fit-to-width: constrain the wrapper to its intrinsic width (max-content),
    // measure it pre-zoom, then scale to the viewport (see applyZoom above).
    const wrapper = body.querySelector(".docx-wrapper") as HTMLElement | null;
    if (wrapper) {
      wrapperEl = wrapper;
      wrapper.style.width = "max-content";
      // Replace the vendor gray canvas with the host theme: transparent wrapper,
      // soft page shadow; breathing room comes from the container padding.
      wrapper.style.background = "transparent";
      wrapper.style.padding = "0";
      wrapper.querySelectorAll("section").forEach((s) => {
        (s as HTMLElement).style.boxShadow = "0 1px 4px rgba(0,0,0,0.14), 0 0 1px rgba(0,0,0,0.10)";
      });
      // Wrap the wrapper in a sizer: transform leaves layout size untouched, so the
      // sizer reserves the scaled box (width/height set in applyZoom) and the flex
      // parent centers it; when zoomed-in past the viewport it scrolls normally.
      sizerEl = document.createElement("div");
      sizerEl.style.cssText = "margin:0 auto;width:max-content;";
      wrapper.replaceWith(sizerEl);
      sizerEl.appendChild(wrapper);
      docWidth = wrapper.offsetWidth || 794;
      docHeight = wrapper.offsetHeight || 1123;
      applyZoom();
    }
    // Collect blob: URLs produced by rendering (images etc.), revoke on dispose
    body.querySelectorAll("img").forEach((img) => {
      const src = (img as HTMLImageElement).src || "";
      if (src.startsWith("blob:")) blobUrls.push(src);
    });
  })().catch((e) => {
    if (dead) return;
    clearLoading(viewport);
    viewport.innerHTML = "";
    viewport.appendChild(errorPane("Word 文档解析失败", String((e && e.message) || e)));
  });

  return {
    el,
    dispose() {
      dead = true;
      try { resizeObs?.disconnect(); } catch { /* ignore */ }
      for (const u of blobUrls) { try { URL.revokeObjectURL(u); } catch { /* ignore */ } }
      blobUrls = [];
    },
  };
}
