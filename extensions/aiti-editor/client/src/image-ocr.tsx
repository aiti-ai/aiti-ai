/**
 * aiti-editor · image OCR client (viewer text-selection layer).
 *
 * The engine runs on the server (`POST /api/extensions/aiti-editor/ocr`): images already
 * live on the backend and the result is cached per image, so opening the same screenshot
 * twice costs nothing. This module only:
 *   - probes availability (`/ocr/status`) so the toolbar button hides when nothing can OCR;
 *   - turns the viewer's `src` into a request (data URL, or `filePath` when we have one);
 *   - renders the transparent text layer that makes the image's words draggable-selectable.
 *
 * The layer is laid out in *image pixel* coordinates and receives the exact same transform
 * as the `<img>` (translate/rotate/scale), so boxes stay aligned at any zoom level without
 * re-measuring anything.
 */
import { apiUrl } from "./host-shim.ts";
import { useRef } from "react";
import { groupLines, needsSpace, wordsToText, type OcrWord } from "./image-ocr-text.ts";

export { groupLines, wordsToText } from "./image-ocr-text.ts";
export type { OcrWord } from "./image-ocr-text.ts";

export interface OcrResponse {
  ok: boolean;
  provider?: string;
  width?: number;
  height?: number;
  words?: OcrWord[];
  /** Text-only provider (MCP): no geometry, show a copyable panel instead of a layer. */
  plain?: boolean;
  text?: string;
  cached?: boolean;
  ms?: number;
  error?: string;
}

export interface OcrStatus {
  available: boolean;
  provider: string;
  langs: string[];
  mcpConfigured: boolean;
  maxBytes: number;
  /** Resolved engine binary (diagnostics; also how a Windows install outside PATH shows up). */
  bin?: string | null;
}

/** One NDJSON event from POST /ocr/install (server streams the install job). */
export interface OcrInstallEvent {
  type: "open" | "log" | "step" | "done";
  line?: string;
  id?: string;
  label?: string;
  ok?: boolean;
  error?: string | null;
  status?: OcrStatus;
  ms?: number;
}

let statusPromise: Promise<OcrStatus> | null = null;

/** Availability probe. `force` re-probes after an install (the page-lifetime cache would
 *  otherwise keep the pre-install answer forever). */
export function ocrStatus(force = false): Promise<OcrStatus> {
  if (force) statusPromise = null;
  if (!statusPromise) {
    statusPromise = fetch(apiUrl("/api/extensions/aiti-editor/ocr/status"), { cache: "no-store" })
      .then((r) => r.json() as Promise<OcrStatus>)
      .catch(() => ({ available: false, provider: "none", langs: [], mcpConfigured: false, maxBytes: 0 }));
  }
  return statusPromise;
}

/**
 * Run (or attach to) the server-side OCR install and stream its progress as NDJSON.
 * Resolves with the terminal `done` event; throws on an HTTP-level failure.
 */
export async function installOcr(
  onEvent: (ev: OcrInstallEvent) => void,
  signal?: AbortSignal,
): Promise<OcrInstallEvent | null> {
  const res = await fetch(apiUrl("/api/extensions/aiti-editor/ocr/install"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
    signal,
  });
  if (!res.ok) {
    let detail = "HTTP " + res.status;
    try {
      const d = await res.json() as { error?: string } | null;
      if (d?.error) detail = String(d.error);
    } catch { /* non-JSON error body */ }
    throw new Error(detail);
  }
  if (!res.body) throw new Error("empty install stream");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let terminal: OcrInstallEvent | null = null;
  const handle = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    let ev: OcrInstallEvent;
    try { ev = JSON.parse(line) as OcrInstallEvent; } catch { return; }
    if (ev.type === "done") terminal = ev;
    onEvent(ev);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) handle(line);
  }
  if (buf.trim()) handle(buf);
  return terminal;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * OCR one viewer image. `filePath` (disk image) is preferred: the server reads the file
 * itself. Otherwise the client fetches `src` (data URL or same-origin URL) and posts the
 * bytes as a base64 data URL.
 */
export async function requestOcr(
  src: string,
  opts: { filePath?: string; langs?: string; refresh?: boolean; signal?: AbortSignal } = {},
): Promise<OcrResponse> {
  const body: Record<string, unknown> = {};
  if (opts.filePath) body.filePath = opts.filePath;
  else if (src.startsWith("data:")) body.src = src;
  else {
    try {
      const res = await fetch(src, { signal: opts.signal });
      if (!res.ok) return { ok: false, error: "image fetch failed: HTTP " + res.status };
      body.src = await blobToDataUrl(await res.blob());
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message || e) };
    }
  }
  if (opts.langs) body.langs = opts.langs;
  if (opts.refresh) body.refresh = true;

  try {
    const res = await fetch(apiUrl("/api/extensions/aiti-editor/ocr"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    const data = await res.json().catch(() => null) as OcrResponse | null;
    if (!data) return { ok: false, error: "HTTP " + res.status };
    return data;
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) };
  }
}

/**
 * Transparent text layer over the image. Every word is an absolutely positioned span in
 * image-pixel space; the container carries the image's own transform so zoom/rotate need
 * no recomputation. `interactive` switches between "select text" and "pan the image".
 *
 * Selection is a pointer drag, not native text selection: on a phone the layer is scaled
 * down with the image (a word is a few pixels tall), so the browser's own selection needs
 * a long-press plus handle dragging and mostly misses. Instead every pointer move hits the
 * nearest word within a finger-sized tolerance and the range is painted as a coloured block
 * — same gesture on touch and mouse, no system selection handles in the way.
 *
 * Separators matter for the clipboard: Latin words get a space (the spans are otherwise
 * fused: "HelloWorld"), CJK neighbours do not, and each line ends with a <br> so a
 * multi-line selection copies as multiple lines.
 */
export function OcrTextLayer(props: {
  words: OcrWord[];
  width: number;
  height: number;
  pos: { x: number; y: number };
  rot: number;
  scale: number;
  interactive: boolean;
  /** Screen point → image-pixel point (the viewer owns the transform math). */
  toLocal?: (clientX: number, clientY: number) => { x: number; y: number } | null;
  /** Word-index range currently selected (inclusive); null = nothing selected. */
  selection?: { a: number; b: number } | null;
  /** Reports the range dragged over (null clears it). */
  onSelectionChange?: (range: { a: number; b: number } | null) => void;
}) {
  const { words, width, height, pos, rot, scale, interactive, toLocal, selection, onSelectionChange } = props;
  const stop = (e: any) => { if (interactive) e.stopPropagation(); };
  // Anchor index of the drag in progress (null = not dragging)
  const anchorRef = useRef<number | null>(null);

  /** Nearest word within `tolPx` screen pixels (finger-sized); tolerance scales with zoom. */
  const hitWord = (clientX: number, clientY: number, tolPx = 18): number | null => {
    const p = toLocal?.(clientX, clientY);
    if (!p) return null;
    const tol = tolPx / Math.max(scale, 0.01);
    let best: number | null = null;
    let bestD = Infinity;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const dx = Math.max(w.left - p.x, 0, p.x - (w.left + w.width));
      const dy = Math.max(w.top - p.y, 0, p.y - (w.top + w.height));
      const d = Math.hypot(dx, dy);
      if (d <= tol && d < bestD) { bestD = d; best = i; }
    }
    return best;
  };

  const onDown = (e: any) => {
    if (!interactive) return;
    e.stopPropagation();
    e.preventDefault();
    const i = hitWord(e.clientX, e.clientY);
    if (i == null) { anchorRef.current = null; onSelectionChange?.(null); return; }
    anchorRef.current = i;
    try { (e.currentTarget as Element).setPointerCapture?.(e.pointerId); } catch { /* pointer may already be gone */ }
    onSelectionChange?.({ a: i, b: i });
  };
  const onMove = (e: any) => {
    if (!interactive || anchorRef.current == null) return;
    e.stopPropagation();
    const i = hitWord(e.clientX, e.clientY);
    if (i == null) return;
    const a = Math.min(anchorRef.current, i), b = Math.max(anchorRef.current, i);
    if (!selection || selection.a !== a || selection.b !== b) onSelectionChange?.({ a, b });
  };
  const onUp = (e: any) => {
    if (!interactive) return;
    e.stopPropagation();
    anchorRef.current = null;
  };

  // Word index per rendered span (groupLines reorders into lines; the original index is what
  // the selection range refers to).
  const indexOf = new Map<OcrWord, number>();
  words.forEach((w, i) => indexOf.set(w, i));
  const lines = groupLines(words);
  const children: any[] = [];
  lines.forEach((line, li) => {
    line.forEach((w, wi) => {
      const next = line[wi + 1];
      const needSpace = next ? needsSpace(w.text, next.text) : false;
      const idx = indexOf.get(w) ?? -1;
      const selected = !!selection && idx >= selection.a && idx <= selection.b;
      children.push(
        <span
          key={"w" + li + "-" + wi}
          data-ocr-word={li + "-" + wi}
          data-ocr-index={idx}
          data-ocr-selected={selected ? "1" : undefined}
          style={{
            position: "absolute",
            left: w.left,
            top: w.top,
            width: w.width + Math.max(2, w.width * 0.04),
            height: w.height,
            fontSize: Math.max(w.height * 0.82, 1),
            lineHeight: w.height + "px",
            fontFamily: "sans-serif",
            color: "transparent",
            whiteSpace: "pre",
            overflow: "hidden",
            userSelect: "text",
            cursor: "text",
            background: selected ? "rgba(59,130,246,0.35)" : undefined,
            borderRadius: selected ? 2 : undefined,
          }}
        >
          {needSpace ? w.text + " " : w.text}
        </span>,
      );
    });
    // Line break for the clipboard: absolutely positioned spans contribute no flow content,
    // so the <br> is what makes a multi-line drag copy as separate lines.
    children.push(<br key={"br" + li} />);
  });
  return (
    <div
      data-aiti-ocr-layer="1"
      style={{
        position: "absolute",
        left: "50%",
        top: "50%",
        width: width || 1,
        height: height || 1,
        transform: `translate(-50%,-50%) translate(${pos.x}px,${pos.y}px) rotate(${rot}deg) scale(${scale})`,
        transformOrigin: "center center",
        zIndex: 3,
        overflow: "hidden",
        // Selection needs real pointer events; in pan mode the layer steps out of the way.
        pointerEvents: interactive ? "auto" : "none",
        userSelect: interactive ? "text" : "none",
        cursor: interactive ? "text" : "inherit",
        touchAction: "none",
      }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onDoubleClick={stop}
    >
      {children}
    </div>
  );
}
