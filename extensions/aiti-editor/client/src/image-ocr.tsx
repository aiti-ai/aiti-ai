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

let statusPromise: Promise<OcrStatus> | null = null;

/** Availability probe (cached for the page lifetime — the server set changes on reload). */
export function ocrStatus(): Promise<OcrStatus> {
  if (!statusPromise) {
    statusPromise = fetch(apiUrl("/api/extensions/aiti-editor/ocr/status"), { cache: "no-store" })
      .then((r) => r.json() as Promise<OcrStatus>)
      .catch(() => ({ available: false, provider: "none", langs: [], mcpConfigured: false, maxBytes: 0 }));
  }
  return statusPromise;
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
 * Separators matter for the clipboard: Latin words get a space (the spans are otherwise
 * fused: "HelloWorld"), CJK neighbours do not, and each line ends with a <br> so a
 * multi-line drag copies as multiple lines.
 */
export function OcrTextLayer(props: {
  words: OcrWord[];
  width: number;
  height: number;
  pos: { x: number; y: number };
  rot: number;
  scale: number;
  interactive: boolean;
}) {
  const { words, width, height, pos, rot, scale, interactive } = props;
  const stop = (e: any) => { if (interactive) e.stopPropagation(); };
  const lines = groupLines(words);
  const children: any[] = [];
  lines.forEach((line, li) => {
    line.forEach((w, wi) => {
      const next = line[wi + 1];
      const needSpace = next ? needsSpace(w.text, next.text) : false;
      children.push(
        <span
          key={"w" + li + "-" + wi}
          data-ocr-word={li + "-" + wi}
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
      }}
      onPointerDown={stop}
      onPointerMove={stop}
      onPointerUp={stop}
      onPointerCancel={stop}
      onDoubleClick={stop}
    >
      {children}
    </div>
  );
}
