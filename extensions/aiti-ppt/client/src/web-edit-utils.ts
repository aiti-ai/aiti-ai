/**
 * web-edit-utils.ts - pure helpers for the full-html (non-lazy) deck mode and
 * page-level operations on an in-memory `.ppt.html` string.
 */

export interface SlideSpanLite {
  start: number;
  end: number;
  hidden: boolean;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);
const RAW_TAGS = new Set(["script", "style", "textarea", "title"]);

function findTagEnd(s: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === ">") return i;
  }
  return -1;
}

function parseTagAttrs(tagText: string): Record<string, string> {
  const out: Record<string, string> = {};
  const first = tagText.search(/\s/);
  if (first < 0) return out;
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  re.lastIndex = first;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagText))) {
    const key = m[1].toLowerCase();
    out[key] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

/** Top-level `.slide` spans in a deck HTML string (nested slides are not split). */
export function slideSpans(html: string): SlideSpanLite[] {
  const s = String(html ?? "");
  const spans: SlideSpanLite[] = [];
  const stack: string[] = [];
  let inSlide = false;
  let slideStart = 0;
  let slideDepth = -1;
  let slideTag = "";
  let slideHidden = false;
  const n = s.length;

  const endSlide = (endOffset: number) => {
    if (!inSlide) return;
    spans.push({ start: slideStart, end: endOffset, hidden: slideHidden });
    inSlide = false;
    slideDepth = -1;
    slideTag = "";
    slideHidden = false;
  };

  let i = 0;
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt < 0) break;
    if (s.startsWith("<!--", lt)) {
      const end = s.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (s.startsWith("<!", lt) || s.startsWith("<?", lt)) {
      const gt = findTagEnd(s, lt + 1);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    if (s[lt + 1] === "/") {
      const gt = s.indexOf(">", lt + 2);
      if (gt < 0) break;
      const name = s.slice(lt + 2, gt).trim().split(/\s/)[0].toLowerCase();
      const idx = stack.lastIndexOf(name);
      if (idx >= 0) {
        const depthBefore = stack.length;
        stack.length = idx;
        if (inSlide && name === slideTag && depthBefore - 1 === slideDepth) endSlide(gt + 1);
      }
      i = gt + 1;
      continue;
    }
    const gt = findTagEnd(s, lt);
    if (gt < 0) break;
    const tagText = s.slice(lt, gt + 1);
    const m = /^<\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(tagText);
    if (!m) { i = gt + 1; continue; }
    const name = m[1].toLowerCase();
    const selfClose = /\/\s*>$/.test(tagText) || VOID_TAGS.has(name);
    const attrs = parseTagAttrs(tagText);
    const cls = attrs["class"] || "";
    const isSlideClass = /(^|\s)slide(\s|$)/.test(cls);
    if (isSlideClass && !inSlide) {
      inSlide = true;
      slideStart = lt;
      slideDepth = stack.length;
      slideTag = name;
      slideHidden = attrs["data-pptx-hidden"] === "1";
    }
    if (!selfClose) stack.push(name);
    if (isSlideClass && selfClose && inSlide) endSlide(gt + 1);
    i = gt + 1;
    if (RAW_TAGS.has(name) && !selfClose) {
      const closeRe = new RegExp("</" + name + "\\b[^>]*>", "ig");
      closeRe.lastIndex = i;
      const cm = closeRe.exec(s);
      if (!cm) { i = n; break; }
      const idx = stack.lastIndexOf(name);
      if (idx >= 0) stack.length = idx;
      i = cm.index + cm[0].length;
    }
  }
  if (inSlide) endSlide(n);
  return spans;
}

function collectDeckCss(html: string): string {
  const out: string[] = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[1] && m[1].trim()) out.push(m[1]);
  }
  return out.join("\n");
}

export function slideHiddenFlags(html: string): boolean[] {
  return slideSpans(html).map((s) => s.hidden);
}

/** Extract the slide HTML and deck CSS for editing in full-html mode. */
export function extractSlideForEdit(html: string, index: number): { html: string; css: string; slideCount: number; hiddenFlags: boolean[] } | null {
  const spans = slideSpans(html);
  const sp = spans[index];
  if (!sp) return null;
  return {
    html: html.slice(sp.start, sp.end),
    css: collectDeckCss(html),
    slideCount: spans.length,
    hiddenFlags: spans.map((s) => s.hidden),
  };
}

export function replaceSlideHtml(html: string, index: number, slideHtml: string): string {
  const sp = slideSpans(html)[index];
  if (!sp) throw new Error("slide index out of range");
  return html.slice(0, sp.start) + slideHtml + html.slice(sp.end);
}

/** Insert a slide after `index` (-1 inserts before the first slide). */
export function insertSlideHtml(html: string, index: number, slideHtml: string): string {
  const spans = slideSpans(html);
  if (index < 0) {
    const at = spans.length ? spans[0].start : html.length;
    return html.slice(0, at) + slideHtml + "\n" + html.slice(at);
  }
  const sp = spans[index];
  if (!sp) throw new Error("slide index out of range");
  return html.slice(0, sp.end) + "\n" + slideHtml + "\n" + html.slice(sp.end);
}

export function duplicateSlideHtml(html: string, index: number): string {
  const spans = slideSpans(html);
  const sp = spans[index];
  if (!sp) throw new Error("slide index out of range");
  return insertSlideHtml(html, index, html.slice(sp.start, sp.end));
}

export function deleteSlideHtml(html: string, index: number): string {
  const spans = slideSpans(html);
  if (spans.length <= 1) throw new Error("at least one slide must remain");
  const sp = spans[index];
  if (!sp) throw new Error("slide index out of range");
  return html.slice(0, sp.start) + html.slice(sp.end);
}

/** Toggle `data-pptx-hidden="1"` on the root tag of one slide. */
export function setSlideHidden(html: string, index: number, hidden: boolean): string {
  const sp = slideSpans(html)[index];
  if (!sp) throw new Error("slide index out of range");
  const frag = html.slice(sp.start, sp.end);
  const lead = frag.search(/</);
  if (lead < 0) return html;
  const tagEnd = findTagEnd(frag, lead);
  if (tagEnd < 0) return html;
  const openTag = frag.slice(lead, tagEnd + 1);
  const attrRe = /\sdata-pptx-hidden(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/i;
  let nextTag: string;
  if (hidden) {
    if (attrRe.test(openTag)) nextTag = openTag.replace(attrRe, ' data-pptx-hidden="1"');
    else {
      const selfClose = /\/\s*>$/.test(openTag);
      nextTag = selfClose
        ? openTag.replace(/\/\s*>$/, ' data-pptx-hidden="1" />')
        : openTag.replace(/>$/, ' data-pptx-hidden="1">');
    }
  } else {
    nextTag = openTag.replace(attrRe, "");
  }
  const nextFrag = frag.slice(0, lead) + nextTag + frag.slice(tagEnd + 1);
  return html.slice(0, sp.start) + nextFrag + html.slice(sp.end);
}

export function blankSlideHtml(): string {
  return '<section class="slide" data-pptx-notes="">\n  <h2 style="font-size:64px;line-height:1.2;margin:0 0 24px;">新的一页</h2>\n  <p style="font-size:36px;line-height:1.6;margin:0 0 20px;">在这里输入本页内容，双击文字可直接编辑。</p>\n</section>';
}

/** Choose the AI prompt language from the host UI locale (zh-* => zh, everything else => en). */
export function conflictPromptLang(locale: string): "zh" | "en" {
  return /^zh\b/i.test(String(locale || "").trim()) ? "zh" : "en";
}

export interface ConflictPromptInput {
  path: string;
  index: number;
  basePath?: string;
  localPath?: string;
  remotePath?: string;
  patchTool?: string;
}

/** Build the AI merge-conflict prompt in the current UI language (zh / en). */
export function buildConflictMergePrompt(lang: "zh" | "en", inp: ConflictPromptInput): string {
  const idx = Math.max(0, Math.floor(Number(inp.index) || 0));
  const page = idx + 1;
  const patch = inp.patchTool || "";
  if (lang === "en") {
    const lines = [
      "[aiti-ppt] Web editor save conflict: merge the three versions and write back",
      "Target file: " + inp.path,
      "Page: page " + page + " (0-based index: " + idx + ")",
      inp.basePath
        ? "Base version (last synced): " + inp.basePath
        : "Base version (last synced): snapshot not found; compare the local and latest disk versions to merge",
      "Local version (user edits in the web editor): " + (inp.localPath || "(missing)"),
      "Latest on disk (external/AI edits): " + (inp.remotePath || "(missing)"),
      "",
      "Requirements: start from the latest disk version and merge in the changes from the local version relative to the base, keeping non-conflicting changes from both sides; when the same spot conflicts, prefer the user's (local) change and explain it in your reply.",
      "Write-back options (choose one):",
      patch
        ? ('1) Write the merged result to a temporary file, then run: node "' + patch + '" --deck "' + inp.path + '" --index ' + idx + " --html <merged file>")
        : "1) Edit the target file directly and replace only this page's HTML",
      "2) Or edit the target file directly, changing only page " + page + " and saving it.",
      "Reply done when finished.",
    ];
    return lines.join("\n");
  }
  const lines = [
    "[aiti-ppt] 网页编辑保存冲突：请合并三方版本并写回",
    "目标文件：" + inp.path,
    "页码：第 " + page + " 页（0-based index: " + idx + "）",
    inp.basePath
      ? ("基线版本（上次同步）：" + inp.basePath)
      : "基线版本（上次同步）：未找到快照，可按本地与磁盘最新版本对比合并",
    "本地版本（网页编辑器中用户的修改）：" + (inp.localPath || "(缺失)"),
    "磁盘最新版本（外部/AI 修改）：" + (inp.remotePath || "(缺失)"),
    "",
    "要求：以磁盘最新版本为基础，合入本地版本相对基线的改动，保留双方不冲突的修改；同一处改动冲突时优先保留用户（本地）改动并在回复里说明。",
    "写回方式（二选一）：",
    patch
      ? ('1) 先把合并结果写成临时文件，再运行：node "' + patch + '" --deck "' + inp.path + '" --index ' + idx + ' --html <合并结果文件>')
      : "1) 直接编辑目标文件，只替换这一页的 HTML",
    "2) 或直接编辑目标文件，只修改第 " + page + " 页并保存。",
    "完成后回复 done。",
  ];
  return lines.join("\n");
}
