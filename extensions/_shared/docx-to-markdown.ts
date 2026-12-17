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
  return String(html || "").replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const lang = (String(inner).match(/<code[^>]*class=["'][^"']*language-([\w-]+)/i) || [])[1] || "";
    const text = String(inner).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
    return "<pre><code" + (lang ? " class=\"language-" + lang + "\"" : "") + ">" + text + "</code></pre>";
  });
}

/** Unwrap `<p>` inside table cells (turndown would keep the newlines in the cell). */
export function unwrapCellParagraphs(html: string): string {
  return String(html || "").replace(/<(td|th)([^>]*)>([\s\S]*?)<\/\1>/gi, (_m, tag: string, attrs: string, inner: string) =>
    "<" + tag + attrs + ">" + inner.replace(/<\/?p[^>]*>/gi, "") + "</" + tag + ">");
}

/** GFM tables need a header row; promote the first row when the document has no `<th>`. */
export function promoteTableHeader(html: string): string {
  return String(html || "").replace(/<table([^>]*)>([\s\S]*?)<\/table>/gi, (whole, attrs: string, inner: string) => {
    if (/<th[\s>]/i.test(inner)) return whole;
    let promoted = false;
    const out = inner.replace(/<tr([^>]*)>([\s\S]*?)<\/tr>/i, (_row, rowAttrs: string, cells: string) => {
      promoted = true;
      return "<tr" + rowAttrs + ">" + cells.replace(/<td([^>]*)>/gi, "<th$1>").replace(/<\/td>/gi, "</th>") + "</tr>";
    });
    return promoted ? "<table" + attrs + ">" + out + "</table>" : whole;
  });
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

/** Count equations and text boxes in the package (mammoth drops them). */
export async function inspectDocxXml(input: Uint8Array): Promise<{ equations: number; textBoxes: number }> {
  try {
    const zip = await JSZip.loadAsync(input);
    const doc = zip.file("word/document.xml");
    const xml = doc ? await doc.async("string") : "";
    return {
      equations: (xml.match(/<m:oMath[\s>]/g) || []).length,
      textBoxes: (xml.match(/<w:txbxContent\b/g) || []).length,
    };
  } catch {
    return { equations: 0, textBoxes: 0 };
  }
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
  const imageDir = (opts.imageDir || "images").replace(/\/+$/, "");
  const images: DocxImage[] = [];
  const warnings: string[] = [];

  const source = isNodeRuntime()
    ? { buffer: Buffer.from(bytes) }
    : { arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  const styleMap = [...defaultStyleMap(), ...(opts.styleMap || [])];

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

  const xmlStats = await inspectDocxXml(bytes);
  if (xmlStats.equations > 0) warnings.push(xmlStats.equations + " equation(s) (OMML) cannot be converted automatically; use the AI cleanup to restore them as LaTeX");
  if (xmlStats.textBoxes > 0) warnings.push(xmlStats.textBoxes + " text box(es) may lose their content or position");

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
