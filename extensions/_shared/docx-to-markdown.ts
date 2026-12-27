/// <reference path="./turndown-plugin-gfm.d.ts" />
/**
 * docx-to-markdown — Word (.docx) → Markdown, shared by aiti-editor (import) and
 * aiti-word-docx-preview (export menu).
 *
 * Pipeline: mammoth (docx → semantic HTML) → small HTML fixes → turndown + GFM
 * (HTML → Markdown) → Markdown cleanups (footnotes, list markers, images).
 *
 * Why the fixes: mammoth emits `<td><p>…</p></td>` tables without `<th>`, images as
 * data URIs, footnotes as a trailing ordered list with backlinks, and ignores custom
 * heading styles. Equations (OMML) are not converted by mammoth at all, so they are
 * counted and reported as a warning for the consumer (the AI cleanup step targets
 * exactly this gap).
 *
 * Load it lazily (`await import("@aiti-ai/ext-shared/docx-to-markdown")`): mammoth and
 * turndown are heavy and must stay out of extension shells.
 */
import mammoth from "mammoth";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import JSZip from "jszip";
import { ommlToLatex } from "./omml-to-latex.ts";

export interface DocxImage {
  /** Suggested file name (extension from the content type). */
  name: string;
  bytes: Uint8Array;
  contentType: string;
}

export interface DocxToMarkdownOptions {
  /** Directory prefix used in image references (default "images"). */
  imageDir?: string;
  /** Extra mammoth style-map entries appended to the defaults. */
  styleMap?: string[];
}

export interface DocxToMarkdownResult {
  markdown: string;
  images: DocxImage[];
  warnings: string[];
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/tiff": "tiff",
  "image/x-emf": "emf",
  "image/x-wmf": "wmf",
  "image/x-icon": "ico",
};

function extOf(contentType: string): string {
  return EXT_BY_TYPE[String(contentType || "").toLowerCase()] || "bin";
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Default style map: restore headings from our own export and common Word styles. */
function defaultStyleMap(): string[] {
  const map: string[] = [];
  for (let i = 1; i <= 6; i++) map.push(`p[style-name='MdHeading${i}'] => h${i}:fresh`);
  map.push(
    "p[style-name='Block Quotation'] => blockquote:fresh",
    "p[style-name='MdBlockquote'] => blockquote:fresh",
    "p[style-name='MdParagraph'] => p:fresh",
    "p[style-name='MdCode'] => pre:separator('\\n')",
    "p[style-name='MdTableHeader'] => p:fresh",
    "p[style-name='MdTableCell'] => p:fresh",
    "p[style-name='MdFootnote'] => p:fresh",
    "r[style-name='MdCodespan'] => code",
  );
  return map;
}

/** Turndown needs a real <pre><code> block: mammoth writes code lines as <br> inside a bare <pre>. */
export function fixPreBlocks(html: string): string {
  return String(html || "").replace(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi, (_m, attrs: string, inner: string) => {
    // Named code styles arrive as <pre class="lang-java"> (style map); fenced code
    // from other sources keeps the language on the inner <code>.
    const cls = (String(attrs).match(/class=["']([^"']*)["']/i) || [])[1] || "";
    const lang = (cls.match(/(?:^|\s)lang-([\w.+-]+)/) || [])[1]
      || (String(inner).match(/<code[^>]*class=["'][^"']*language-([\w-]+)/i) || [])[1] || "";
    const text = String(inner).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/</g, "&lt;");
    return "<pre><code" + (lang ? " class=\"language-" + lang + "\"" : "") + ">" + text + "</code></pre>";
  });
}

/** Walk every `<tag ...>` token with a linear scan. Regex tag matching (`<[^>]+>`) is
 *  polynomial on malformed input and CodeQL flags it as incomplete sanitization;
 *  `fn` returns a replacement or undefined to keep the tag. */
function mapTags(html: string, fn: (name: string, closing: boolean, tag: string) => string | undefined): string {
  const s = String(html || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) { out += s.slice(lt); break; }
    const tag = s.slice(lt, gt + 1);
    const m = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)/.exec(tag);
    const replaced = m ? fn(m[2].toLowerCase(), m[1] === "/", tag) : undefined;
    out += replaced === undefined ? tag : replaced;
    i = gt + 1;
  }
  return out;
}

/** Unwrap `<p>` inside table cells (turndown would keep the newlines in the cell). */
export function unwrapCellParagraphs(html: string): string {
  let cellDepth = 0;
  return mapTags(html, (name, closing) => {
    if (name === "td" || name === "th") {
      cellDepth = closing ? Math.max(0, cellDepth - 1) : cellDepth + 1;
      return undefined;
    }
    if (cellDepth > 0 && name === "p") return "";
    return undefined;
  });
}

function promoteRowCells(row: string): string {
  return mapTags(row, (name, closing, tag) => {
    if (name !== "td") return undefined;
    return closing ? "</th>" : "<th" + tag.slice(3);
  });
}

function promoteOneTable(attrs: string, inner: string): string {
  const open = "<table" + attrs + ">";
  if (/<th[\s>]/i.test(inner)) return open + inner + "</table>";
  const lower = inner.toLowerCase();
  const tr = lower.indexOf("<tr");
  const gt = tr < 0 ? -1 : lower.indexOf(">", tr);
  const close = gt < 0 ? -1 : lower.indexOf("</tr>", gt + 1);
  if (gt < 0 || close < 0) return open + inner + "</table>";
  return open + inner.slice(0, gt + 1) + promoteRowCells(inner.slice(gt + 1, close)) + inner.slice(close);
}

/** GFM tables need a header row; promote the first row when the document has no `<th>`. */
export function promoteTableHeader(html: string): string {
  const s = String(html || "");
  const lower = s.toLowerCase();
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = lower.indexOf("<table", i);
    if (lt < 0) { out += s.slice(i); break; }
    const after = lower[lt + 6];
    if (after !== undefined && after !== ">" && !/\s/.test(after)) { out += s.slice(i, lt + 6); i = lt + 6; continue; }
    const gt = lower.indexOf(">", lt);
    const close = gt < 0 ? -1 : lower.indexOf("</table>", gt + 1);
    if (gt < 0 || close < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt) + promoteOneTable(s.slice(lt + 6, gt), s.slice(gt + 1, close));
    i = close + 8;
  }
  return out;
}

/** Normalize turndown's footnote + list output. */
export function cleanupMarkdown(markdown: string): string {
  let md = String(markdown || "");
  // Footnote references: [\[1\]](#footnote-1) -> [^1]
  md = md.replace(/\[\\\[(\d+)\\\]\]\(#footnote-\1\)/g, "[^$1]");
  // Footnote definitions: "1.  text [↑](#footnote-ref-1)" -> "[^1]: text"
  md = md.replace(/^[ \t]*(\d+)\.\s+(.*?)\s*\[↑\]\(#footnote-ref-\1\)\s*$/gm, "[^$1]: $2");
  // Drop the blank continuation lines the footnote list leaves behind.
  md = md.replace(/^[ \t]+$/gm, "");
  // Uniform list markers (turndown pads them to align with "1. ").
  md = md.replace(/^(\s*)- {1,3}/gm, "$1- ").replace(/^(\s*)(\d+)\. {1,3}/gm, "$1$2. ");
  // Turndown escapes backslashes in text; LaTeX commands inside math need a single one.
  {
    const parts = md.split(/(^`{3,}[\s\S]*?^`{3,}$)/m);
    md = parts.map((part, i) => i % 2 ? part : part.replace(/\$\$([\s\S]*?)\$\$|\$([^$\n]+?)\$/g,
      (_m, block: string | undefined, inline: string | undefined) => block !== undefined
        ? "$$" + block.replace(/\\\\/g, "\\") + "$$"
        : "$" + String(inline).replace(/\\\\/g, "\\") + "$")).join("");
  }
  // Failed images come back as literal, escaped markdown: keep them usable.
  md = md.replace(/\\\[!([^\]]*)\\\]\(([^)\s]+)\)/g, "![$1]($2)");
  // Zero-width separator paragraphs between adjacent code blocks.
  md = md.replace(/^\u200b+$/gm, "");
  // Word task-list symbols (converted from w:sym): ☑ / ☐ -> GFM checkboxes.
  md = md.replace(/☑\s?/g, "[x] ").replace(/☐\s?/g, "[ ] ");
  // Nested emphasis from Word's double bold/italic runs: ****x**** -> **x**
  md = md.replace(/\*\*\*\*([^*\n]+?)\*\*\*\*/g, "**$1**");
  // Heading-line escapes are redundant after "## ": "## 1\. Title" -> "## 1. Title"
  md = md.replace(/^(#{1,6} [^\n]*)$/gm, (line) => line.replace(/\\([.\-_#+])/g, "$1"));
  // A leading YAML fence is the document's frontmatter, not a code sample.
  md = md.replace(/^((?:# [^\n]*\n+)?)(`{3,})(?:yaml)?\r?\n([\s\S]*?)\r?\n\2[ \t]*\r?\n/, (whole, lead: string, _fence, yaml: string) => {
    // Word code blocks carry no language, so accept a plain fence when it looks like YAML.
    const looksYaml = /^[A-Za-z0-9_.-]+\s*:/m.test(yaml) && !/[{}<>]/.test(yaml);
    return looksYaml ? "---\n" + yaml + "\n---\n\n" + lead : whole;
  });
  // Collapse the runs of empty lines produced by removed wrappers.
  md = md.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n+$/, "\n");
  return md;
}

function escapeXml(text: string): string {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface PreparedDocx {
  bytes: Uint8Array;
  warnings: string[];
  /** Language suffixes found in named code styles (MdCode-<lang>). */
  codeLangs: string[];
}

/**
 * Rewrite `word/document.xml` before mammoth:
 *   - `w:sym` characters mammoth cannot map (e.g. ☑ in MS Gothic) → plain text;
 *   - OMML equations → LaTeX text (mammoth drops OMML entirely);
 *   - collect `MdCode-<lang>` named styles so the caller can build a style map.
 * Returns the original bytes when nothing changed (no needless re-zip).
 */
export async function prepareDocx(input: Uint8Array): Promise<PreparedDocx> {
  const warnings: string[] = [];
  const codeLangs: string[] = [];
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(input); } catch { return { bytes: input, warnings, codeLangs }; }
  const docFile = zip.file("word/document.xml");
  const stylesFile = zip.file("word/styles.xml");
  const docXml = docFile ? await docFile.async("string") : "";
  const stylesXml = stylesFile ? await stylesFile.async("string") : "";
  for (const m of stylesXml.matchAll(/w:styleId="MdCode-([A-Za-z0-9_+.#-]+)"/g)) codeLangs.push(m[1]);

  let out = docXml;
  let symbols = 0;
  out = out.replace(/<w:sym\b[^>]*w:char="([0-9A-Fa-f]+)"[^>]*\/>/g, (whole, hex: string) => {
    if (/^F0/i.test(hex)) return whole; // private-use dingbats: mammoth maps those itself
    const n = parseInt(hex, 16);
    if (!Number.isFinite(n) || n > 0x10ffff) return whole;
    symbols++;
    return '<w:t xml:space="preserve">' + escapeXml(String.fromCodePoint(n)) + "</w:t>";
  });

  let equations = 0;
  let failed = 0;
  const convertMath = (re: RegExp, display: boolean) => {
    out = out.replace(re, (whole) => {
      equations++;
      const { latex } = ommlToLatex(whole);
      if (!latex.trim()) { failed++; return whole; }
      const text = display ? "$$ " + latex + " $$" : "$" + latex + "$";
      return '<w:r><w:t xml:space="preserve">' + escapeXml(text) + "</w:t></w:r>";
    });
  };
  convertMath(/<m:oMathPara\b[\s\S]*?<\/m:oMathPara>/g, true);
  convertMath(/<m:oMath\b[\s\S]*?<\/m:oMath>/g, false);

  if (equations > 0) warnings.push(equations + " equation(s) converted to LaTeX" + (failed ? " (" + failed + " left as-is)" : ""));
  const textBoxes = (docXml.match(/<w:txbxContent\b/g) || []).length;
  if (textBoxes > 0) warnings.push(textBoxes + " text box(es) may lose their content or position");
  if (symbols > 0) warnings.push(symbols + " symbol(s) converted to text");

  if (out === docXml) return { bytes: input, warnings, codeLangs };
  zip.file("word/document.xml", out);
  return { bytes: await zip.generateAsync({ type: "uint8array" }), warnings, codeLangs };
}

function stripTrailingSlashes(value: string): string {
  const s = String(value || "");
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

function isNodeRuntime(): boolean {
  return typeof window === "undefined" && typeof process !== "undefined" && !!process.versions?.node;
}

/**
 * Convert a .docx payload to Markdown.
 * Images are returned separately (referenced as `<imageDir>/imageN.<ext>`); the
 * caller decides where to store them or packages them with the Markdown.
 */
export async function docxToMarkdown(input: ArrayBuffer | Uint8Array, opts: DocxToMarkdownOptions = {}): Promise<DocxToMarkdownResult> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const imageDir = stripTrailingSlashes(opts.imageDir || "images");
  const images: DocxImage[] = [];
  const warnings: string[] = [];

  const prepared = await prepareDocx(bytes);
  for (const w of prepared.warnings) if (!warnings.includes(w)) warnings.push(w);
  const preparedBytes = prepared.bytes;
  const source = isNodeRuntime()
    ? { buffer: Buffer.from(preparedBytes) }
    : { arrayBuffer: preparedBytes.buffer.slice(preparedBytes.byteOffset, preparedBytes.byteOffset + preparedBytes.byteLength) };
  const styleMap = [
    ...defaultStyleMap(),
    ...prepared.codeLangs.map((lang) => "p[style-name='MdCode-" + lang + "'] => pre.lang-" + lang + ":separator('\\n')"),
    ...(opts.styleMap || []),
  ];

  const html = await mammoth.convertToHtml(source as never, {
    styleMap,
    // Word TOC entries are navigation, not content: empty them so they are ignored
    // (ignoreEmptyParagraphs is on) instead of being duplicated into the Markdown.
    transformDocument: (mammoth as any).transforms?.paragraph?.((p: any) =>
      /^toc(\s|$)/i.test(String(p?.styleName || "")) ? { ...p, children: [] } : p),
    convertImage: mammoth.images.imgElement(async (image) => {
      const contentType = image.contentType || "application/octet-stream";
      const index = images.length;
      const name = "image" + (index + 1) + "." + extOf(contentType);
      images.push({ name, bytes: decodeBase64(await image.read("base64")), contentType });
      return { src: "__AITI_DOCX_IMAGE_" + index + "__" };
    }),
  });
  for (const msg of html.messages || []) if (!warnings.includes(msg.message)) warnings.push(msg.message);

  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
  });
  td.use(gfm);
  td.addRule("strikethrough", {
    filter: (node: HTMLElement) => node.nodeName === "S" || node.nodeName === "STRIKE" || node.nodeName === "DEL",
    replacement: (content) => "~~" + content + "~~",
  });
  td.addRule("underline", {
    filter: ["u"],
    replacement: (content) => Array.from(String(content)).map((ch) => (/\s/.test(ch) ? ch : ch + "\u0332")).join(""),
  });

  const fixedHtml = promoteTableHeader(unwrapCellParagraphs(fixPreBlocks(html.value)));
  let markdown = td.turndown(fixedHtml);
  for (let i = 0; i < images.length; i++) {
    markdown = markdown.split("__AITI_DOCX_IMAGE_" + i + "__").join(imageDir + "/" + images[i].name);
  }
  markdown = cleanupMarkdown(markdown);
  return { markdown, images, warnings };
}
