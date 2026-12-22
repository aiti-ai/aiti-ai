/**
 * aiti-editor · Pure utilities/constants (ported verbatim from the handwritten version; no ctx/base dependencies).
 */
import { t } from "./host-shim.ts";

// ── Language table (aligned with core lib/file-types) ──
export const LANG_EXT: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", css: "css", scss: "scss", less: "less", html: "html", htm: "html", vue: "html",
  md: "markdown", markdown: "markdown", yml: "yaml", yaml: "yaml", xml: "xml", svg: "xml",
  py: "python", pyw: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", php: "php",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell",
  sql: "sql", toml: "toml", ini: "ini", conf: "ini", cfg: "ini",
  env: "env", dotenv: "env", properties: "env",
  log: "log", logs: "log",
  csv: "csv", tsv: "csv",
  dockerfile: "dockerfile", makefile: "makefile", groovy: "groovy", lua: "lua", pl: "perl",
  r: "r", dart: "dart", coffee: "coffeescript", ps1: "powershell",
};

export const BINARY_EXT = new Set<string>([
  "png","jpg","jpeg","gif","webp","bmp","ico","avif","heic","svg",
  "mp3","wav","ogg","flac","m4a","aac","opus","mid","mp4","webm","avi","mov","mkv",
  "pdf","docx","doc","xls","xlsx","xlsm","xlsb","ppt","pptx","odt","ods","odp",
  "zip","gz","tar","7z","rar","bz2","xz","zst",
  "bin","iso","img","class","jar","war","so","dll","exe","dylib",
  "ttf","woff","woff2","eot","otf",
  "db","sqlite","sqlite3","pyc","pyo","o","a","lib","obj",
]);

/** Browser-renderable binary file extensions (image/video/audio/PDF) */
export const VIEWABLE_BINARY_EXT = new Set<string>([
  "png","jpg","jpeg","gif","webp","bmp","ico","avif","heic","svg",
  "mp3","wav","ogg","flac","m4a","aac","opus","mid","mp4","webm","avi","mov","mkv",
  "pdf",
  "zip","tar","tgz","gz","bz2","xz","zst","7z","rar","cab","iso","wim","dmg",
]);

/** File type detection: text / image / video / audio / pdf / archive */
export function detectFileType(fp: string): string {
  const ext = fp.split(".").pop()?.toLowerCase() || "";
  const name = fp.split("/").pop()?.toLowerCase() || "";
  if (["png","jpg","jpeg","gif","webp","bmp","ico","avif","heic","svg"].includes(ext)) return "image";
  if (["mp4","webm","avi","mov","mkv"].includes(ext)) return "video";
  if (["mp3","wav","ogg","flac","m4a","aac","opus","mid"].includes(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  // Archive files: zip/tar/tgz/tar.gz/tar.bz2/tar.xz/tar.zst/7z/rar
  if (["zip","tar","tgz","7z","rar","cab","iso","wim","dmg"].includes(ext) || /^tar\.(gz|bz2|xz|zst)$/.test(name) || ext === "gz" || ext === "bz2" || ext === "xz" || ext === "zst") return "archive";
  return "text";
}

/** Browser-renderable binary (image/video/audio/PDF) → true; otherwise false (zip/exe etc. fall back to core) */
export function isViewableBinary(fp: string): boolean {
  const ext = fp.split(".").pop()?.toLowerCase() || "";
  return VIEWABLE_BINARY_EXT.has(ext);
}

export function isTextFile(fp: string): boolean {
  const ext = fp.split(".").pop()?.toLowerCase() || "";
  return !BINARY_EXT.has(ext);
}

// Simple glob matching (* → [^/]*, ** → .*, comma-separated)
export function matchSelector(fp: string, sel: any): boolean {
  if (typeof sel === "string") {
    const p = sel.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "___DOUBLESTAR___").replace(/\*/g, "[^/]*").replace(/___DOUBLESTAR___/g, ".*");
    return new RegExp("^" + p + "$", "i").test(fp);
  }
  if (sel.extensions) return sel.extensions.some((e: string) => fp.endsWith(e));
  if (sel.filename) return fp.split("/").pop() === sel.filename;
  if (sel.pattern) return matchSelector(fp, sel.pattern);
  if (sel.mime) return false; // needs MIME parsing, M3+
  return false;
}
export function matches(filePath: string, selectors: any): boolean {
  if (!selectors) return false;
  // A single selector object (e.g. { extensions: [".zip"] }, the BINARY_PROVIDERS shape) and arrays are both supported —
  // the legacy resolve short-circuited with find and never evaluated object selectors; the M0 arbitration filter evaluates all, so both shapes must work
  if (Array.isArray(selectors)) return selectors.some((s: any) => matchSelector(filePath, s));
  return matchSelector(filePath, selectors);
}

// CSV rainbow column decoration colors
export const CSV_RAINBOW = [
  'rgba(255,99,71,0.2)', 'rgba(60,179,113,0.2)', 'rgba(70,130,180,0.2)',
  'rgba(218,165,32,0.2)', 'rgba(147,112,219,0.2)', 'rgba(255,140,0,0.2)',
  'rgba(0,128,128,0.2)', 'rgba(220,20,60,0.2)', 'rgba(46,139,87,0.2)',
  'rgba(100,149,237,0.2)', 'rgba(210,105,30,0.2)', 'rgba(72,61,139,0.2)',
];

export function detectDelimiter(line: string): string {
  const scores: Record<string, number> = { ',': 0, '\t': 0, ';': 0, '|': 0 };
  for (const ch of line) { if (ch in scores) scores[ch]++; }
  let best = ','; let bestN = 0;
  for (const [k, v] of Object.entries(scores)) { if (v > bestN) { bestN = v; best = k; } }
  return best;
}

export function parseCsvLine(line: string, delim: string): string[] {
  const fields: string[] = []; let cur = ''; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && i + 1 < line.length && line[i + 1] === '"') { cur += '"'; i++; continue; }
      inQ = !inQ; continue;
    }
    if (c === delim && !inQ) { fields.push(cur); cur = ''; continue; }
    cur += c;
  }
  fields.push(cur);
  return fields;
}

// TOML formatting — normalize `key = value` spacing only, conservatively.
// Comments, blank lines, table headers, indentation and multi-line string
// blocks are preserved verbatim; any line we cannot split with confidence
// stays untouched. Editors must never rewrite what they cannot round-trip
// (a load/dump formatter would drop comments — that is why this is line-based).
export function formatToml(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let ml: string | null = null; // active multi-line string delimiter ('"""' / "'''")
  for (const line of lines) {
    if (ml) {
      out.push(line); // inside a multi-line string: raw content, never touch
      if (countOccurrences(line, ml) % 2 === 1) ml = null;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) { out.push(line); continue; }
    const eq = firstUnquotedEq(trimmed);
    if (eq < 0) { out.push(line); continue; } // not an assignment line (array continuation, plain scalar…)
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!key || !value) { out.push(line); continue; }
    // value opening a multi-line string → track it so following lines stay raw
    if (countOccurrences(value, '"""') % 2 === 1) ml = '"""';
    else if (countOccurrences(value, "'''") % 2 === 1) ml = "'''";
    const indent = line.slice(0, line.length - line.trimStart().length);
    out.push(indent + key + ' = ' + value);
  }
  return out.join('\n');
}

// index of the first '=' outside single/double quotes (quoted keys may contain '='); -1 if none
function firstUnquotedEq(line: string): number {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\') i++; // basic string escape; harmless if a literal string holds a lone backslash
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '=') return i;
  }
  return -1;
}

function countOccurrences(hay: string, needle: string): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0) { n++; i = hay.indexOf(needle, i + needle.length); }
  return n;
}

// Heading slug (unified algorithm for TOC anchors / heading ids / scroll sync; aligned with marked GitHub style)
export function mdSlug(text: string): string {
  return String(text).toLowerCase().replace(/[^\w\u4e00-\u9fff]+/g, "-").replace(/^-|-$/g, "") || "section";
}

// Preview iframe selected text → source line numbers (for @ mentions; null when not found)
export function sourceLinesForText(source: string, text: string): { start: number; end: number } | null {
  const t = String(text || "").trim();
  if (!source || !t) return null;
  const srcLines = source.split("\n");
  const selLines = t.split("\n");
  const first = (selLines[0] || "").trim();
  let idx = -1;
  if (first) {
    idx = source.indexOf(first);
    if (idx < 0) {
      // Markdown rendering may collapse whitespace: retry against whitespace-folded text
      const kw = first.replace(/\s+/g, " ").slice(0, 60);
      if (kw) idx = source.indexOf(kw);
    }
  }
  if (idx < 0) return null;
  let start = 1;
  for (let i = 0; i < idx; i++) if (source[i] === "\n") start++;
  const end = start + Math.max(1, selLines.length) - 1;
  if (end > srcLines.length) return null;
  return { start, end };
}

export function isDarkTheme(): boolean {
  // Decide from the host's actual rendered colors: compute relative luminance (ITU-R BT.709) of the body/html background,
  // naturally covering every host theme (light/dark/mist/rose/pine). The old `html.dark ||
  // prefers-color-scheme` misjudged light host theme + dark OS, and collapsed 5 themes into a binary.
  for (const el of [document.body, document.documentElement]) {
    try {
      const bg = getComputedStyle(el).backgroundColor;
      const m = bg.match(/^rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\)$/);
      if (!m) continue;
      const alpha = m[4] === undefined ? 1 : +m[4];
      if (alpha < 0.5) continue; // transparent backgrounds don't count; look at the layer above
      const lum = (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255;
      return lum < 0.5;
    } catch { /* no getComputedStyle → fall back to class names */ }
  }
  return document.documentElement.classList.contains("dark");
}

// Encoding list (VS Code semantics: display / reopen with encoding / save with encoding)
export const ENCODINGS = [
  { id: "auto", label: "\u81EA\u52A8\u68C0\u6D4B" },
  { id: "utf-8", label: "UTF-8" },
  { id: "utf-8-bom", label: "UTF-8 with BOM" },
  { id: "utf-16le", label: "UTF-16 LE" },
  { id: "utf-16be", label: "UTF-16 BE" },
  { id: "gbk", label: "GBK / GB2312" },
  { id: "latin1", label: "Latin-1" },
];

export const encDisplay = (enc: string, hasBOM?: boolean): string => {
  if (enc === "utf-16le") return "UTF-16 LE";
  if (enc === "utf-16be") return "UTF-16 BE";
  if (enc === "gbk") return "GBK";
  if (enc === "latin1") return "Latin-1";
  return hasBOM ? "UTF-8 BOM" : "UTF-8";
};

export function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

/** Guess the extension from an image src (data URL mime / URL path tail) — fallback display/download name for message images without a filename.
 *  Returns the lowercase bare extension (no dot); "" when undeterminable. */
export function guessImageExt(src: string): string {
  if (!src) return "";
  if (src.startsWith("data:")) {
    const semi = src.indexOf(";");
    const mime = src.slice(5, semi > 0 ? semi : undefined).split("+")[0];
    return (mime.split("/")[1] || "").toLowerCase();
  }
  const path = src.split(/[?#]/)[0];
  const last = path.split("/").pop() || "";
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
}

/** Estimate the byte size of a data URL base64 payload (info panel "Size" display; undefined for non-base64 data URLs) */
export function estimateDataUrlBytes(src: string): number | undefined {
  const m = /^data:[^;,]*;base64,([\s\S]*)$/.exec(src || "");
  if (!m) return undefined;
  const b64 = m[1].replace(/\s+/g, "");
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/**
 * Neighbour index for ‹ › stepping over a sibling list (files, or images within them).
 *
 * `found` = index of the current entry in the list (-1 when it is not listed: the walk was
 * truncated at MAX_SIBLINGS, or the tab's path form drifted from the server's path.join form).
 * `insert` = path-order insertion point for that case. Found → wrap around the real position;
 * not found → next is the entry at the insertion point and prev the one before it (the plain
 * `insert + delta` would skip an entry). Returns -1 when there is nowhere to go.
 */
export function stepIndex(n: number, found: number, insert: number, delta: number): number {
  if (!Number.isFinite(n) || n <= 0) return -1;
  if (found >= 0 && found < n) return ((found + delta) % n + n) % n;
  if (insert < 0) return -1;
  return delta > 0 ? insert % n : ((insert - 1) % n + n) % n;
}

// ── Vendor library loader (fetch + controlled execution) ──
// Cannot inject via <script>: when a Monaco AMD loader (window.define.amd) exists on the page,
// UMD libraries register as anonymous AMD modules instead of mounting globals → window.jsyaml etc. never appear.
// Controlled execution shadows exports/module/define, forcing the globalThis mount branch.
const _vendorPromises: Record<string, Promise<any>> = {};
export function loadVendorGlobal(url: string, globalName: string, factory?: (g: any) => any): Promise<any> {
  // Vendor bundles are first-party assets served from this origin: refuse anything else so a
  // mis-set/compromised caller cannot turn this into a cross-origin remote-code loader.
  try {
    if (new URL(url, window.location.href).origin !== window.location.origin) {
      return Promise.reject(new Error(t("vendor 加载失败：{url}", { url })));
    }
  } catch {
    return Promise.reject(new Error(t("vendor 加载失败：{url}", { url })));
  }
  const w = window as any;
  if (w[globalName]) return Promise.resolve(w[globalName]);
  const key = globalName + '|' + url;
  if (_vendorPromises[key]) return _vendorPromises[key];
  const p = new Promise((resolve, reject) => {
    fetch(url, { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error(t("vendor 加载失败：{url}", { url })); return r.text(); })
      .then((code) => {
        // Controlled execution as a blob script (no new Function/eval): the IIFE
        // shadows the UMD probes, forcing the globalThis mount branch.
        const blobUrl = URL.createObjectURL(new Blob([
          '(function(){var exports=void 0,module=void 0,define=void 0;\n' + code + '\n})();',
        ], { type: 'text/javascript' }));
        const script = document.createElement('script');
        const done = () => { URL.revokeObjectURL(blobUrl); script.remove(); };
        script.src = blobUrl;
        script.onload = () => {
          done();
          if (w[globalName]) resolve(factory ? factory(w[globalName]) : w[globalName]);
          else reject(new Error(t("vendor 全局未挂载：{name}", { name: globalName })));
        };
        script.onerror = () => { done(); reject(new Error(t("vendor 加载失败：{url}", { url }))); };
        document.head.appendChild(script);
      })
      .catch(reject);
  });
  // Don't cache failures permanently: the next call may retry
  p.catch(() => { delete _vendorPromises[key]; });
  return p;
}

// ── Monaco load error humanization ──
// On script load failure the vscode AMD loader String()s the raw Event into Error.message
// ("[object Event]"), losing the URL and every other detail (observed live on 2026-09-25). This converts that
// shape into readable text; regular Errors pass their message through; bare Events get the failed src extracted when possible.
export function describeMonacoError(err: unknown): string {
  const e = err as any;
  const src = e && typeof e === "object" && e.target && (e.target.src || e.target.href);
  if (typeof Event !== "undefined" && e instanceof Event) {
    return t("脚本加载失败：{src}", { src: src ? String(src).slice(-140) : t("（网络中断 / 404 / 被拦截）") });
  }
  const msg = e && typeof e.message === "string" ? e.message : (typeof err === "string" ? err : "");
  if (/\[object Event\]/.test(msg)) {
    // loader stringified the Event into Error.message, URL lost → generic text + self-help guidance
    return t("脚本加载失败（网络中断 / 404 / 被拦截），已自动清除加载缓存，可重试；若仍失败请刷新页面");
  }
  if (msg) return msg;
  if (src) return t("脚本加载失败：{src}", { src: String(src).slice(-140) });
  return String(err ?? t("未知错误"));
}
