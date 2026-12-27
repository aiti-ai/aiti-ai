/**
 * step-sheet — human-editable step-description spreadsheets (xlsx/csv).
 *
 * Export flattens scene steps into a description table (Chinese headers, one row
 * per step) so non-technical authors can review/edit the flow in Excel/WPS.
 * Import runs the parsed table through the host AI channel (index.ts
 * scene/import-sheet) to produce real scene steps; this module only builds the
 * prompt, extracts the AI's JSON and grafts the steps onto the scene.
 *
 * xlsx is handled without a spreadsheet library: yazl writes a minimal OOXML
 * package (inline strings, no sharedStrings/styles beyond a stub), yauzl +
 * small regex parsers read it back. CSV stays plain UTF-8 (BOM added at serve time).
 */
import { createRequire } from "node:module";
import { createWriteStream } from "node:fs";
import { ACTIONS, FX_TYPES, OVERLAY_BLOCKS, OVERLAY_TYPES, type DemoScene, type SceneStep } from "./scene.ts";

const require_ = createRequire(import.meta.url);
const yazl = require_("yazl");
const yauzl = require_("yauzl");

/** Upload/size guard for the import endpoint. */
export const SHEET_MAX_BYTES = 20 * 1024 * 1024;
/** Row cap (header + steps) accepted by the import endpoint. */
export const SHEET_MAX_ROWS = 400;
/** Decompression guards: a small zip can expand hugely (zip bomb). */
const XLSX_ENTRY_MAX_BYTES = 16 * 1024 * 1024;
const XLSX_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
/** Parse guards for hostile worksheets (huge cell refs would allocate huge arrays). */
const SHEET_PARSE_MAX_ROWS = 5000;
const SHEET_PARSE_MAX_COLS = 512;

export const SHEET_HEADERS = ["步骤", "动作", "说明", "旁白", "目标", "覆盖层", "运镜", "特效", "时长ms", "备注"] as const;

/** Column widths for the generated xlsx (reader convenience only). */
const XLSX_COL_WIDTHS = [7, 14, 22, 58, 30, 42, 28, 18, 10, 40];

type SheetMode = "merge" | "append" | "replace";

// ── export: scene → table ────────────────────────────────────────────────────

/** Human-readable one-liner for an overlay cue. */
function overlayCell(overlay: Record<string, unknown> | undefined): string {
  if (!overlay || typeof overlay !== "object") return "";
  const ov = overlay as Record<string, unknown>;
  const head = [ov.type, ov.block].filter(Boolean).join("/");
  const place = ov.placement ? ` @${ov.placement}` : "";
  const text = [ov.text, ov.title, ov.label, ov.body, ov.kicker].filter(Boolean).join(" | ");
  const extra = ov.src ? ` src=${ov.src}` : "";
  const props = ov.props && typeof ov.props === "object" ? ` props=${JSON.stringify(ov.props)}` : "";
  return `${head}${place}${text ? `: ${text}` : ""}${extra}${props}`;
}

/** Compact JSON of the leftover per-action fields that the fixed columns don't show. */
const RENDERED_STEP_KEYS = new Set(["action", "id", "name", "narration", "narrationI18n", "overlay", "fx", "camera", "ms", "durationMs"]);

function targetKeyOf(step: Record<string, unknown>): string | null {
  for (const k of ["url", "selector", "module", "src", "project", "app", "title", "at", "key", "fn", "prompt"]) {
    const v = step[k];
    if (typeof v === "string" && v) return k;
    if (k === "at" && v) return k;
    if (k === "fn" && typeof v === "string" && v) return k;
  }
  for (const k of ["from", "to"]) if (step[k]) return "path";
  return null;
}

function targetCell(step: Record<string, unknown>): string {
  const k = targetKeyOf(step);
  if (!k || k === "path") {
    const from = step.from, to = step.to;
    return from || to ? `${JSON.stringify(from)} → ${JSON.stringify(to)}` : "";
  }
  const v = step[k];
  if (k === "prompt" && typeof v === "string" && v.length > 60) return `${v.slice(0, 57)}…`;
  return String(v ?? "");
}

function notesCell(step: Record<string, unknown>, targetKey: string | null): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(step)) {
    if (v === undefined || v === null || v === "") continue;
    if (RENDERED_STEP_KEYS.has(k)) continue;
    if (targetKey && k === targetKey) continue;
    if (targetKey === "path" && (k === "from" || k === "to")) continue;
    out[k] = v;
  }
  return Object.keys(out).length ? JSON.stringify(out) : "";
}

/** Flatten a scene into [header, ...step rows] of string cells. */
export function sceneToSheetRows(scene: DemoScene): string[][] {
  const rows: string[][] = [[...SHEET_HEADERS]];
  (scene.steps || []).forEach((raw, i) => {
    const step = (raw || {}) as Record<string, unknown>;
    const fx = Array.isArray(step.fx) ? step.fx : [];
    const fxTypes = fx.map((f) => String((f as Record<string, unknown>)?.type || "")).filter(Boolean).join(",");
    const camera = step.camera && typeof step.camera === "object" ? JSON.stringify(step.camera) : "";
    const targetKey = targetKeyOf(step);
    const ms = step.ms ?? step.durationMs;
    rows.push([
      String(i + 1),
      String(step.action || ""),
      String(step.name || ""),
      String(step.narration || ""),
      targetCell(step),
      overlayCell(step.overlay as Record<string, unknown> | undefined),
      camera,
      fxTypes,
      ms === undefined || ms === null ? "" : String(ms),
      notesCell(step, targetKey),
    ]);
  });
  return rows;
}

// ── csv ──────────────────────────────────────────────────────────────────────

function csvField(v: string): string {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Serialize table rows as UTF-8 CSV (no BOM; endpoint adds it). */
export function rowsToCsv(rows: string[][]): string {
  return rows.map((r) => r.map((c) => csvField(String(c ?? ""))).join(",")).join("\r\n") + "\r\n";
}

/** RFC4180-ish CSV parser (quotes, escaped quotes, CRLF/LF, optional BOM). */
export function parseSheetCsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, "");
  const out: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const pushField = () => { row.push(field); field = ""; };
  const pushRow = () => { pushField(); out.push(row); row = []; };
  while (i < s.length) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "") { inQuotes = true; i++; continue; }
    if (ch === ",") { pushField(); i++; continue; }
    if (ch === "\r") { if (s[i + 1] === "\n") i++; pushRow(); i++; continue; }
    if (ch === "\n") { pushRow(); i++; continue; }
    field += ch; i++;
  }
  if (field !== "" || row.length) pushRow();
  return out.filter((r) => r.some((c) => String(c).trim() !== ""));
}

// ── xlsx write (minimal OOXML via yazl, inline strings) ──────────────────────

function xmlEscape(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function colLetter(n: number): string {
  let s = "";
  for (let i = n; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

const WORKBOOK_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Steps" sheetId="1" r:id="rId1"/></sheets></workbook>`;

const WORKBOOK_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`;

function sheetXml(rows: string[][]): string {
  const cols = XLSX_COL_WIDTHS.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  const body = rows.map((row, r) => {
    const cells = row
      .map((v, c) => ({ v: String(v ?? ""), c: c + 1 }))
      .filter(({ v }) => v !== "")
      .map(({ v, c }) => `<c r="${colLetter(c)}${r + 1}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`)
      .join("");
    return `<row r="${r + 1}">${cells}</row>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`;
}

/** Write table rows as an .xlsx file. Returns the absolute path written. */
export function writeSheetXlsx(rows: string[][], outPath: string): Promise<string> {
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from(CONTENT_TYPES_XML, "utf8"), "[Content_Types].xml");
  zip.addBuffer(Buffer.from(ROOT_RELS_XML, "utf8"), "_rels/.rels");
  zip.addBuffer(Buffer.from(WORKBOOK_XML, "utf8"), "xl/workbook.xml");
  zip.addBuffer(Buffer.from(WORKBOOK_RELS_XML, "utf8"), "xl/_rels/workbook.xml.rels");
  zip.addBuffer(Buffer.from(STYLES_XML, "utf8"), "xl/styles.xml");
  zip.addBuffer(Buffer.from(sheetXml(rows), "utf8"), "xl/worksheets/sheet1.xml");
  zip.end();
  return new Promise((resolvePromise, reject) => {
    zip.outputStream.pipe(createWriteStream(outPath)).on("close", () => resolvePromise(outPath)).on("error", reject);
  });
}

// ── xlsx read (yauzl + regex XML parsing) ────────────────────────────────────

function xmlDecode(s: string): string {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function attrOf(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? m[1] : null;
}

function colIndexFromRef(ref: string | null, fallback: number): number {
  const letters = ref ? /^([A-Z]+)/.exec(ref)?.[1] : null;
  if (!letters) return fallback;
  let idx = 0;
  for (const ch of letters) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx;
}

function textRunsXml(chunk: string): string {
  let out = "";
  const re = /<t\b[^>]*\/>|<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(chunk))) out += m[1] ? xmlDecode(m[1]) : "";
  return out;
}

interface SheetParts { shared: string[]; workbook: string | null; rels: string | null; worksheets: Record<string, string> }

/**
 * Collect the interesting xlsx parts. Entry order is not guaranteed (rels may
 * come after workbook.xml), so everything is gathered first and the first
 * worksheet is resolved afterwards via workbook r:id → rels target.
 */
function readSheetXml(buffer: Buffer): Promise<SheetParts> {
  return new Promise((resolve, reject) => {
    // callback-style fromBuffer works on yauzl 2.x (shared webRoot) and 3.x (dev)
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err: Error | null, zip: any) => {
      if (err || !zip) { reject(err || new Error("cannot open xlsx")); return; }
      const parts: SheetParts = { shared: [], workbook: null, rels: null, worksheets: {} };
      let totalUncompressed = 0;
      const finish = () => {
        try { zip.close(); } catch { /* best effort */ }
        resolve(parts);
      };
      zip.on("error", (e: Error) => reject(e));
      zip.on("end", finish);
      zip.on("entry", (entry: any) => {
        const name = String(entry.fileName || "");
        const uncompressed = Number(entry.uncompressedSize) || 0;
        totalUncompressed += uncompressed;
        const want =
          totalUncompressed > XLSX_TOTAL_MAX_BYTES || uncompressed > XLSX_ENTRY_MAX_BYTES ? null :
          name === "xl/workbook.xml" ? "workbook" :
          name === "xl/_rels/workbook.xml.rels" ? "rels" :
          name === "xl/sharedStrings.xml" ? "shared" :
          /^xl\/worksheets\/[^/]+\.xml$/.test(name) ? "sheet" : null;
        if (!want) { zip.readEntry(); return; }
        zip.openReadStream(entry, (readErr: Error | null, stream: any) => {
          if (readErr || !stream) { reject(readErr || new Error(`cannot read xlsx entry: ${name}`)); return; }
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("end", () => {
            const xmlText = Buffer.concat(chunks).toString("utf8");
            if (want === "workbook") parts.workbook = xmlText;
            else if (want === "rels") parts.rels = xmlText;
            else if (want === "shared") {
              const re = /<si\b[^>]*\/>|<si\b[^>]*>([\s\S]*?)<\/si>/g;
              let m: RegExpExecArray | null;
              while ((m = re.exec(xmlText))) parts.shared.push(m[1] ? textRunsXml(m[1]) : "");
            } else parts.worksheets[name] = xmlText;
            zip.readEntry();
          });
          stream.on("error", (e: Error) => reject(e));
        });
      });
      zip.readEntry();
    });
  });
}

/** Pick the first worksheet using workbook.xml + its rels (fall back to sheet1.xml). */
function pickWorksheet(parts: SheetParts): string {
  const normalizeTarget = (t: string): string => {
    const x = t.replace(/^\//, "");
    return x.startsWith("xl/") ? x : `xl/${x}`;
  };
  let target = "xl/worksheets/sheet1.xml";
  const relsXml = parts.rels || "";
  const relMap: Record<string, string> = {};
  const reRels = /<Relationship\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = reRels.exec(relsXml))) {
    const id = attrOf(m[0], "Id");
    const tgt = attrOf(m[0], "Target");
    if (id && tgt) relMap[id] = tgt;
  }
  const sheetTag = (parts.workbook || "").match(/<sheet\b[^>]*>/)?.[0] || "";
  const rid = attrOf(sheetTag, "r:id") || attrOf(sheetTag, "r:Id");
  if (rid && relMap[rid]) target = normalizeTarget(relMap[rid]);
  return parts.worksheets[target] || parts.worksheets["xl/worksheets/sheet1.xml"] || Object.values(parts.worksheets)[0] || "";
}

function parseWorksheet(xmlText: string, shared: string[]): string[][] {
  const grid: string[][] = [];
  const rowRe = /<row\b[^>]*\/>|<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rowM: RegExpExecArray | null;
  while ((rowM = rowRe.exec(xmlText))) {
    if (grid.length >= SHEET_PARSE_MAX_ROWS) break; // hostile/absurd sheet — parse what we have
    if (!rowM[2]) continue; // self-closing empty row
    const cells: string[] = [];
    let cursor = 0;
    const cellRe = /<c\b([^>]*?)\/>|<c\b([^>]*?)>([\s\S]*?)<\/c>/g;
    let cellM: RegExpExecArray | null;
    while ((cellM = cellRe.exec(rowM[2]))) {
      const attrs = cellM[1] ?? cellM[2] ?? "";
      const inner = cellM[3] ?? "";
      const ref = attrOf(attrs, "r");
      const type = attrOf(attrs, "t");
      const idx = colIndexFromRef(ref, cursor + 1) - 1;
      if (idx < 0 || idx >= SHEET_PARSE_MAX_COLS) continue; // absurd cell ref — skip, don't allocate
      while (cells.length < idx) cells.push("");
      let value = "";
      if (type === "inlineStr") {
        value = textRunsXml(inner);
      } else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        const raw = v !== undefined ? xmlDecode(v) : "";
        if (type === "s") value = shared[Number(raw)] ?? "";
        else value = raw;
      }
      cells[idx] = value;
      cursor = idx + 1;
    }
    grid.push(cells);
  }
  // trim trailing empty columns / rows
  let width = 0;
  for (const r of grid) {
    for (let c = r.length - 1; c >= 0; c--) {
      if (String(r[c] ?? "").trim() !== "") { width = Math.max(width, c + 1); break; }
    }
  }
  const trimmed = grid.map((r) => (r.length < width ? [...r, ...new Array(width - r.length).fill("")] : r.slice(0, width)));
  while (trimmed.length && trimmed[trimmed.length - 1].every((c) => String(c ?? "").trim() === "")) trimmed.pop();
  return trimmed;
}

/** Parse an .xlsx buffer into a table (first worksheet). */
export async function parseSheetXlsx(buffer: Buffer): Promise<string[][]> {
  const parts = await readSheetXml(buffer);
  const worksheet = pickWorksheet(parts);
  if (!worksheet) throw new Error("xlsx has no worksheet");
  const rows = parseWorksheet(worksheet, parts.shared);
  if (!rows.length) throw new Error("xlsx worksheet is empty");
  return rows;
}

/** "PK" magic → xlsx; anything else is treated as csv text. */
export function sniffSheetFormat(buffer: Buffer): "xlsx" | "csv" {
  return buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b ? "xlsx" : "csv";
}

// ── AI conversion (prompt building + output extraction) ──────────────────────

function tableToTsv(rows: string[][]): string {
  return rows.map((r) => r.map((c) => String(c ?? "").replace(/[\t\n\r]+/g, " ")).join("\t")).join("\n");
}

const MODE_INSTRUCTIONS: Record<SheetMode, string> = {
  replace: "Rebuild the whole flow from the table only: the returned steps array replaces the scene's steps.",
  append: "Keep every existing step unchanged and append steps derived from the table rows, in table order, after the existing steps.",
  merge: "Integrate the table into the existing steps: a row that clearly describes an existing step (match by name/说明 or narration/旁白 wording, or by position when the flows are identical) updates that step in place; rows that describe something new become new steps inserted at the position that best matches the table's flow.",
};

/** Build the AI conversion prompt for one sheet import. */
export function buildSheetAiPrompt(rows: string[][], scene: DemoScene, mode: SheetMode): { system: string; user: string } {
  const actionLines = Object.entries(ACTIONS)
    .map(([k, v]) => `- ${k}: ${v.desc}${v.req.length ? ` (required: ${v.req.join(", ")})` : ""}`)
    .join("\n");
  const system = [
    "You convert a human-written step-description spreadsheet into the `steps` array of a Video Studio scene.json (a deterministic UI-demo video script).",
    'Output ONLY a JSON object of the shape {"steps":[...]} — no prose, no markdown fences.',
    "",
    "Known actions:",
    actionLines,
    "",
    "Common optional fields on every step: id (short slug), name (short human label), narration (voice-over text, may be empty), voice, playbackSpeed, when, dependsOn, ms, overlay, fx, camera, guard, expect, checks.",
    `Overlay cue: { type: ${OVERLAY_TYPES.join("|")}, placement: top-left|top-right|bottom-left|bottom-right|bottom-center|center, motion: none|fade-in|slide-in, text/title/kicker/body/src/label/color/direction/size, block: ${OVERLAY_BLOCKS.join("|")}, props }.`,
    `Fx items: ${FX_TYPES.join("|")} (optional selector/dim/ms). Camera: { selector?, scale?, durationMs?, holdMs? }.`,
    "",
    "Spreadsheet columns: 步骤=row number (informational), 动作=action, 说明=step name/label (→ name), 旁白=voice-over text (→ narration, keep verbatim), 目标=target (selector / URL / window title / app / key / expression), 覆盖层=overlay cue description (parse type/placement/text), 运镜=camera JSON, 特效=fx type names (comma-separated), 时长ms=duration milliseconds, 备注=extra step fields as JSON (merge these keys into the step).",
    "Rules:",
    "- Choose the closest real action from the list; never invent actions. A row that only carries narration/overlay with no operation becomes a `wait` step (ms = 时长ms, or ~1500 when narration exists).",
    "- Preserve the table's row order.",
    "- Fill each action's required fields from 目标/备注; drop empty/unknown columns.",
    "- guard/expect are execution gates (arrays of {kind, ...}; kinds: text, selector, gone, count, attribute, title, url, fn, idle, script, status; desktop: window, script, status). Preserve any guard/expect/checks found in 备注 verbatim. When 旁白 claims a state was reached, add a matching expect (e.g. {kind:\"text\", any:[\"saved\",\"已保存\"]}); when a row depends on the UI being ready, add a guard (e.g. {kind:\"selector\", selector:\"#dialog\", state:\"visible\"} or {kind:\"idle\"}).",
  ].join("\n");
  const steps = Array.isArray(scene?.steps) ? scene.steps : [];
  const digest = steps.slice(0, 80).map((s: SceneStep, i) => {
    const bit = [s.action, s.id ? `id=${s.id}` : "", s.name ? `name=${s.name}` : "", s.narration ? `narration=${String(s.narration).slice(0, 80)}` : ""].filter(Boolean).join(" ");
    return `${i + 1}. ${bit}`;
  }).join("\n");
  const meta = scene ? { name: scene.name, url: scene.target?.url, surface: scene.surface, voice: scene.tts?.voice, language: scene.subtitle?.lang } : {};
  const user = [
    `Mode: ${mode}`,
    MODE_INSTRUCTIONS[mode],
    "",
    `Current scene (for context${mode === "replace" ? " only" : "/integration"}): ${JSON.stringify(meta)}`,
    mode === "replace" ? "" : `Existing steps (${steps.length}):\n${digest || "(none)"}`,
    "",
    "Spreadsheet (TSV, first row = headers):",
    tableToTsv(rows),
    "",
    'Return {"steps":[...]} only.',
  ].filter((l) => l !== undefined).join("\n");
  return { system, user };
}

/** Extract {"steps":[...]} from an AI answer (tolerates fences/prose). */
export function extractStepsFromAiText(text: string): { steps: Record<string, unknown>[] } | null {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)?.[1]?.trim();
  if (fenced) candidates.push(fenced);
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  const firstArr = raw.indexOf("[");
  const lastArr = raw.lastIndexOf("]");
  if (!candidates.length && firstArr >= 0 && lastArr > firstArr) candidates.push(raw.slice(firstArr, lastArr + 1));
  candidates.push(raw);
  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand) as unknown;
      const steps = Array.isArray(obj)
        ? obj
        : obj && typeof obj === "object" && Array.isArray((obj as { steps?: unknown }).steps)
          ? (obj as { steps: unknown[] }).steps
          : null;
      if (!steps) continue;
      const clean = steps.filter((s) => s && typeof s === "object" && !Array.isArray(s)) as Record<string, unknown>[];
      if (clean.length) return { steps: clean };
    } catch { /* try next candidate */ }
  }
  return null;
}

/** Graft AI-produced steps onto a scene (scene-level fields are kept). */
export function applySheetSteps(scene: DemoScene, steps: Record<string, unknown>[]): DemoScene {
  return { ...scene, steps: JSON.parse(JSON.stringify(steps)) } as DemoScene;
}
