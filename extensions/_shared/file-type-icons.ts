/**
 * _shared/file-type-icons.ts — per-type line icons for file names, shared by
 * aiti-editor / aiti-folder (plan doc: filename-abbrev-and-filetype-icons §3.2).
 *
 * Follows the dock-icons.ts pattern: pure node data (no JSX, no deployed assets),
 * inlined into each consumer bundle by the existing build mechanism. The file/box/
 * git-branch/folder glyphs are reused from DOCK_ICON_NODES (single source, not forked).
 * The React flavor assembles elements via createElement (h), keeping this module JSX-free
 * so it stays testable under --experimental-strip-types.
 *
 * Glyph spec: 24x24 viewBox, stroke 2, round caps/joins (lucide/feather line art),
 * same visual language as the existing Mi* menu icons. Default tint per category
 * (muted palette); tint=false renders everything currentColor/text-dim.
 */
import { createElement as h } from "react";
import { DOCK_ICON_NODES, dockIconReactAttrs, type DockIconNode } from "./dock-icons.ts";

/** Trailing path-separator trim without `/[\\/]+$` — the regex's end-anchor
 *  rescan is quadratic on separator-heavy inputs. */
function trimTrailingSeparators(path: string): string {
  let end = path.length;
  while (end > 0 && (path.charAt(end - 1) === "/" || path.charAt(end - 1) === "\\")) end--;
  return path.slice(0, end);
}

export type FileIconCategory =
  | "typescript" | "javascript" | "python" | "code" | "json" | "markdown" | "html" | "css"
  | "config" | "image" | "video" | "audio" | "archive" | "excel" | "sheet" | "slides"
  | "deck" | "scene"
  | "word" | "pdf" | "text" | "shell" | "lock" | "docker" | "git" | "secret"
  | "default" | "folder";

/** Folded-corner file silhouette (dock-icons "file"), shared by several glyphs. */
const FILE_BASE: DockIconNode[] = DOCK_ICON_NODES.file;
/** `<>` chevrons — the shared code glyph (typescript/javascript/python/code differ by tint only). */
const codeGlyph = (): DockIconNode[] => [
  ...FILE_BASE,
  { tag: "polyline", attrs: { points: "10 12 8 14.5 10 17" } },
  { tag: "polyline", attrs: { points: "14 12 16 14.5 14 17" } },
];
/** Two text lines inside the file silhouette (word/text). */
const fileTextGlyph = (): DockIconNode[] => [
  ...FILE_BASE,
  { tag: "line", attrs: { x1: 16, y1: 13, x2: 8, y2: 13 } },
  { tag: "line", attrs: { x1: 16, y1: 17, x2: 8, y2: 17 } },
];

export const FILE_TYPE_ICON_NODES: Record<FileIconCategory, DockIconNode[]> = {
  typescript: codeGlyph(),
  javascript: codeGlyph(),
  python: codeGlyph(),
  code: codeGlyph(),
  json: [
    { tag: "path", attrs: { d: "M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" } },
    { tag: "path", attrs: { d: "M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" } },
  ],
  markdown: [
    { tag: "rect", attrs: { x: 3, y: 5, width: 18, height: 14, rx: 2 } },
    { tag: "polyline", attrs: { points: "6.5 15 6.5 9 9.5 12.5 12.5 9 12.5 15" } },
    { tag: "line", attrs: { x1: 17, y1: 9, x2: 17, y2: 15 } },
    { tag: "polyline", attrs: { points: "14.9 12.9 17 15 19.1 12.9" } },
  ],
  // HTML is a document with `<>` (same convention as code editors), not a globe:
  // the globe reads as "web/browser" and is tinted HTML orange, which is confusing.
  html: codeGlyph(),
  css: [
    { tag: "path", attrs: { d: "M10 3 8 21" } },
    { tag: "path", attrs: { d: "M16 3 14 21" } },
    { tag: "line", attrs: { x1: 5, y1: 9, x2: 20, y2: 9 } },
    { tag: "line", attrs: { x1: 4, y1: 15, x2: 19, y2: 15 } },
  ],
  config: [
    { tag: "line", attrs: { x1: 4, y1: 21, x2: 4, y2: 14 } },
    { tag: "line", attrs: { x1: 4, y1: 10, x2: 4, y2: 3 } },
    { tag: "line", attrs: { x1: 12, y1: 21, x2: 12, y2: 12 } },
    { tag: "line", attrs: { x1: 12, y1: 8, x2: 12, y2: 3 } },
    { tag: "line", attrs: { x1: 20, y1: 21, x2: 20, y2: 16 } },
    { tag: "line", attrs: { x1: 20, y1: 12, x2: 20, y2: 3 } },
    { tag: "line", attrs: { x1: 1, y1: 14, x2: 7, y2: 14 } },
    { tag: "line", attrs: { x1: 9, y1: 8, x2: 15, y2: 8 } },
    { tag: "line", attrs: { x1: 17, y1: 16, x2: 23, y2: 16 } },
  ],
  image: [
    { tag: "rect", attrs: { x: 3, y: 3, width: 18, height: 18, rx: 2 } },
    { tag: "circle", attrs: { cx: 9, cy: 9, r: 2 } },
    { tag: "path", attrs: { d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" } },
  ],
  video: [
    { tag: "path", attrs: { d: "m22 8-6 4 6 4V8Z" } },
    { tag: "rect", attrs: { x: 2, y: 6, width: 14, height: 12, rx: 2 } },
  ],
  audio: [
    { tag: "path", attrs: { d: "M9 18V5l12-2v13" } },
    { tag: "circle", attrs: { cx: 6, cy: 18, r: 3 } },
    { tag: "circle", attrs: { cx: 18, cy: 16, r: 3 } },
  ],
  archive: [
    { tag: "rect", attrs: { x: 2, y: 3, width: 20, height: 5, rx: 1 } },
    { tag: "path", attrs: { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" } },
    { tag: "path", attrs: { d: "M10 12h4" } },
  ],
  excel: [
    ...FILE_BASE,
    { tag: "path", attrs: { d: "m8.5 11.5 6.5 5.5" } },
    { tag: "path", attrs: { d: "m15 11.5-6.5 5.5" } },
  ],
  sheet: [
    { tag: "rect", attrs: { x: 3, y: 3, width: 18, height: 18, rx: 2 } },
    { tag: "line", attrs: { x1: 3, y1: 9, x2: 21, y2: 9 } },
    { tag: "line", attrs: { x1: 3, y1: 15, x2: 21, y2: 15 } },
    { tag: "line", attrs: { x1: 12, y1: 3, x2: 12, y2: 21 } },
  ],
  slides: [
    ...FILE_BASE,
    { tag: "path", attrs: { d: "M9.5 16.5v-5h2.3a1.7 1.7 0 0 1 0 3.4H9.5" } },
  ],
  // aiti-ppt deck (*.ppt.html): presentation screen with title/body lines.
  deck: [
    { tag: "rect", attrs: { x: 2, y: 3, width: 20, height: 14, rx: 2 } },
    { tag: "path", attrs: { d: "M8 21h8" } },
    { tag: "path", attrs: { d: "M12 17v4" } },
    { tag: "path", attrs: { d: "M7 8h10" } },
    { tag: "path", attrs: { d: "M7 12h6" } },
  ],
  // Video Studio project marker (scene.json): clapperboard with a play triangle.
  scene: [
    { tag: "rect", attrs: { x: 2, y: 6, width: 20, height: 14, rx: 2 } },
    { tag: "path", attrs: { d: "M2 10h20" } },
    { tag: "path", attrs: { d: "M6 4l3 4" } },
    { tag: "path", attrs: { d: "M11 4l3 4" } },
    { tag: "path", attrs: { d: "M16 4l3 4" } },
    { tag: "path", attrs: { d: "M10 13l5 3-5 3z" } },
  ],
  word: [
    ...FILE_BASE,
    { tag: "polyline", attrs: { points: "8 11.5 9.4 16.5 11.5 12.8 13.6 16.5 15 11.5" } },
  ],
  pdf: [
    ...FILE_BASE,
    { tag: "path", attrs: { d: "M7.2 17.5v-5.5h1.2a1.35 1.35 0 0 1 0 2.7H7.2" } },
    { tag: "path", attrs: { d: "M10.8 12v5.5" } },
    { tag: "path", attrs: { d: "M10.8 12h.3a2.5 2.5 0 0 1 0 5h-.3" } },
    { tag: "path", attrs: { d: "M14.8 17.5v-5.5h2.2" } },
    { tag: "path", attrs: { d: "M14.8 14.8h1.8" } },
  ],
  text: fileTextGlyph(),
  shell: [
    { tag: "polyline", attrs: { points: "4 17 10 11 4 5" } },
    { tag: "line", attrs: { x1: 12, y1: 19, x2: 20, y2: 19 } },
  ],
  lock: [
    { tag: "rect", attrs: { x: 3, y: 11, width: 18, height: 11, rx: 2 } },
    { tag: "path", attrs: { d: "M7 11V7a5 5 0 0 1 10 0v4" } },
  ],
  docker: DOCK_ICON_NODES.box,
  git: DOCK_ICON_NODES["git-branch"],
  secret: [
    { tag: "circle", attrs: { cx: 7.5, cy: 16.5, r: 4.5 } },
    { tag: "path", attrs: { d: "M10.7 13.3 19 5" } },
    { tag: "path", attrs: { d: "m15.8 8.2 1.6 1.6" } },
    { tag: "path", attrs: { d: "m18.2 5.8 1.6 1.6" } },
  ],
  default: DOCK_ICON_NODES.file,
  folder: DOCK_ICON_NODES.folder,
};

/** Muted per-category tint; null = neutral (inherits --text-dim / currentColor). */
export const FILE_ICON_TINT: Record<FileIconCategory, string | null> = {
  typescript: "#3178c6", javascript: "#b7791f", python: "#3572a5", code: "#7c8591",
  json: "#8a94a0", markdown: "#9aa0a6", html: "#e34f26", css: "#42a5f5",
  config: "#cb171e", image: "#a78bfa", video: "#c084fc", audio: "#34d399",
  archive: "#d97706", excel: "#107c41", sheet: "#0d9488", slides: "#d24726",
  deck: "#d24726", scene: "#c084fc",
  word: "#2563eb", pdf: "#ef4444", text: null, shell: "#89e051",
  lock: "#a16207", docker: "#2496ed", git: "#e85842", secret: "#eab308",
  default: null, folder: null,
};

const EXT_CATEGORY: Record<string, FileIconCategory> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python",
  c: "code", h: "code", cpp: "code", hpp: "code", cc: "code", cxx: "code", hh: "code",
  java: "code", kt: "code", kts: "code", rs: "code", go: "code", rb: "code", php: "code",
  swift: "code", lua: "code", dart: "code", cs: "code", scala: "code", vue: "code",
  svelte: "code", ex: "code", exs: "code", hs: "code", erl: "code", pl: "code",
  pm: "code", r: "code", jl: "code", groovy: "code", sql: "code", ipynb: "code",
  json: "json", jsonc: "json", json5: "json", jsonl: "json", webmanifest: "json",
  md: "markdown", mdx: "markdown", markdown: "markdown", mdown: "markdown", mkdn: "markdown",
  html: "html", htm: "html", xhtml: "html",
  css: "css", scss: "css", sass: "css", less: "css", styl: "css",
  yml: "config", yaml: "config", toml: "config", ini: "config", conf: "config",
  cfg: "config", properties: "config", editorconfig: "config", proto: "config",
  graphql: "config", gql: "config", xml: "config", xsl: "config", xslt: "config",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image",
  ico: "image", avif: "image", tif: "image", tiff: "image", svg: "image",
  mp4: "video", mov: "video", mkv: "video", webm: "video", avi: "video", flv: "video", wmv: "video", m4v: "video",
  mp3: "audio", wav: "audio", ogg: "audio", oga: "audio", flac: "audio", m4a: "audio", aac: "audio", opus: "audio",
  zip: "archive", tar: "archive", gz: "archive", tgz: "archive", bz2: "archive", xz: "archive",
  "7z": "archive", rar: "archive", iso: "archive", tbz: "archive",
  xls: "excel", xlsx: "excel", xlsm: "excel", ods: "excel",
  csv: "sheet", tsv: "sheet",
  ppt: "slides", pptx: "slides", odp: "slides",
  doc: "word", docx: "word", odt: "word", rtf: "word",
  pdf: "pdf",
  txt: "text", log: "text", nfo: "text",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell", ps1: "shell", bat: "shell", cmd: "shell", command: "shell",
  pem: "secret", key: "secret", crt: "secret", cer: "secret", p12: "secret", pfx: "secret",
};

/** Whole-name rules checked before the extension table (case-insensitive). */
const WHOLE_NAME_RULES: Array<{ re: RegExp; category: FileIconCategory }> = [
  { re: /^dockerfile/i, category: "docker" },
  { re: /^docker-compose/i, category: "docker" },
  { re: /^\.dockerignore$/i, category: "docker" },
  { re: /^\.git/i, category: "git" },
  { re: /^\.env/i, category: "secret" },
  { re: /^makefile/i, category: "shell" },
  { re: /\.ppt\.html$/i, category: "deck" },
  { re: /^scene\.json$/i, category: "scene" },
  { re: /^package-lock\.json$/i, category: "lock" },
  { re: /^pnpm-lock\.yaml$/i, category: "lock" },
  { re: /^composer\.lock$/i, category: "lock" },
  { re: /\.(lock|pid)$/i, category: "lock" },
];

/** Category for a file name (last segment only; extension wins over whole-name rules
 *  is NOT the case — whole-name rules run first, e.g. pnpm-lock.yaml is a lockfile
 *  despite the .yaml extension). Unknown names fall back to "default". */
export function fileIconCategory(fileName: string, dir = false): FileIconCategory {
  if (dir) return "folder";
  const name = trimTrailingSeparators(fileName || "");
  if (!name) return "default";
  for (const rule of WHOLE_NAME_RULES) {
    if (rule.re.test(name)) return rule.category;
  }
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
  return EXT_CATEGORY[ext] ?? "default";
}

const NEUTRAL_STROKE = "var(--text-dim)";

/** Resolve nodes + stroke color for a file name (shared by the React and decl flavors). */
function resolveIcon(fileName: string, opts?: { dir?: boolean; tint?: boolean }): { nodes: DockIconNode[]; stroke: string } {
  const category = fileIconCategory(fileName, opts?.dir);
  const tintOn = opts?.tint !== false;
  const color = FILE_ICON_TINT[category];
  const stroke = tintOn && color ? color : NEUTRAL_STROKE;
  return { nodes: FILE_TYPE_ICON_NODES[category], stroke };
}

/** React flavor: inline svg element (h-based; consumer jsx-runtime not required). */
export function FileTypeIcon(props: { name: string; size?: number; dir?: boolean; tint?: boolean }): unknown {
  const size = props.size ?? 13;
  const { nodes, stroke } = resolveIcon(props.name, { dir: props.dir, tint: props.tint });
  return h("svg", {
    width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke,
    strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
    "aria-hidden": true, style: { flexShrink: 0, display: "block" },
  }, nodes.map((n, i) => h(n.tag, { key: i, ...dockIconReactAttrs(n.attrs) })));
}

/** Declarative flavor ({ svg: markup }) for meta.icon / DockBody icon — the host and
 *  DockBody render it as a currentColor line icon; tinted nodes carry an explicit
 *  stroke so they keep their category color. */
export function fileTypeIconDecl(fileName: string, opts?: { dir?: boolean; tint?: boolean }): { svg: string } {
  const { nodes, stroke } = resolveIcon(fileName, { dir: opts?.dir, tint: opts?.tint });
  const svg = nodes
    .map((n) => {
      const attrs = Object.entries(n.attrs).map(([k, v]) => `${k}="${v}"`).join(" ");
      return `<${n.tag} stroke="${stroke}" ${attrs} />`;
    })
    .join("");
  return { svg };
}
