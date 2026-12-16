/**
 * media-notes · shared pure functions for media/file notes: anchor normalization, numbering,
 * text formatting and marker geometry.
 *
 * Used by clients and viewers; no DOM/Node dependency, so it is unit-testable.
 * Anchors are normalized to 0..1 (in the orientation the user sees); renderers convert to pixels.
 */

export type NotesAnchor =
  | { kind: "image-point"; x: number; y: number }
  | { kind: "image-box"; x: number; y: number; w: number; h: number }
  | { kind: "media-time"; seconds: number; x?: number; y?: number }
  | { kind: "text-range"; startLine: number; endLine: number }
  | { kind: "page"; page: number }
  | { kind: "plain" };

export type MediaNote = {
  id: string;
  /** 1-based display number; kept in sync by renumber(). */
  n: number;
  anchor: NotesAnchor;
  text: string;
};

export type NotesKind =
  | "image"
  | "video"
  | "audio"
  | "text"
  | "pdf"
  | "html"
  | "archive"
  | "other";

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; w: number; h: number };

export const NOTE_TEXT_MAX = 2000;
export const NOTES_TOTAL_MAX = 50;

export function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** Pixel offset -> normalized point (0 when width/height is 0). */
export function normalizePoint(offsetX: number, offsetY: number, width: number, height: number): Point {
  return {
    x: width > 0 ? clamp01(offsetX / width) : 0,
    y: height > 0 ? clamp01(offsetY / height) : 0
  };
}

/** Drag start/end -> normalized box (corners ordered, size non-negative). */
export function normalizeBox(start: Point, end: Point): Box {
  const x = clamp01(Math.min(start.x, end.x));
  const y = clamp01(Math.min(start.y, end.y));
  return {
    x,
    y,
    w: clamp01(Math.max(start.x, end.x)) - x,
    h: clamp01(Math.max(start.y, end.y)) - y
  };
}

/** A tiny drag is a click (null), so an accidental drag never creates an invisible box. */
export function boxFromDrag(start: Point, end: Point, minSize = 0.01): Box | null {
  const box = normalizeBox(start, end);
  return box.w >= minSize && box.h >= minSize ? box : null;
}

/** Renumber 1..n after a delete or reorder, keeping every other field. */
export function renumber(notes: readonly MediaNote[]): MediaNote[] {
  return notes.map((note, index) => (note.n === index + 1 ? note : { ...note, n: index + 1 }));
}

/** Append one numbered note; returns the array unchanged at the cap. */
export function appendNote(
  notes: readonly MediaNote[],
  anchor: NotesAnchor,
  text: string,
  id: string
): MediaNote[] {
  if (notes.length >= NOTES_TOTAL_MAX) return [...notes];
  return renumber([...notes, { id, n: notes.length + 1, anchor, text: text.slice(0, NOTE_TEXT_MAX) }]);
}

export function updateNote(
  notes: readonly MediaNote[],
  id: string,
  text: string
): MediaNote[] {
  return notes.map((note) =>
    note.id === id ? { ...note, text: text.slice(0, NOTE_TEXT_MAX) } : note
  );
}

export function removeNote(notes: readonly MediaNote[], id: string): MediaNote[] {
  return renumber(notes.filter((note) => note.id !== id));
}

/** Seconds -> mm:ss (h:mm:ss from one hour). */
export function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function pct(value: number): string {
  return `${Math.round(clamp01(value) * 100)}%`;
}

/** One compact, language-neutral line describing an anchor. */
export function describeAnchor(anchor: NotesAnchor): string {
  switch (anchor.kind) {
    case "image-point":
      return `(${pct(anchor.x)}, ${pct(anchor.y)})`;
    case "image-box":
      return `(box ${pct(anchor.x)},${pct(anchor.y)} → ${pct(anchor.x + anchor.w)},${pct(anchor.y + anchor.h)})`;
    case "media-time": {
      const at = `[${formatTime(anchor.seconds)}]`;
      return anchor.x === undefined || anchor.y === undefined
        ? at
        : `${at} (${pct(anchor.x)}, ${pct(anchor.y)})`;
    }
    case "text-range":
      return anchor.startLine === anchor.endLine
        ? `L${anchor.startLine}`
        : `L${anchor.startLine}-L${anchor.endLine}`;
    case "page":
      return `p.${anchor.page}`;
    case "plain":
      return "";
  }
}

const DEFAULT_KIND_LABELS: Record<NotesKind, string> = {
  image: "Image notes",
  video: "Video notes",
  audio: "Audio notes",
  text: "Text notes",
  pdf: "PDF notes",
  html: "Page notes",
  archive: "Archive notes",
  other: "Notes"
};

export type FormatNotesOptions = {
  kind: NotesKind;
  /** File/media name for display. */
  title?: string;
  /** Overrides the kind label (i18n). */
  label?: string;
};

/** The numbered text block: a header plus `n. anchor text` rows; empty notes give "". */
export function formatNotesBlock(
  notes: readonly MediaNote[],
  { kind, title, label }: FormatNotesOptions
): string {
  const rows = notes.filter((note) => note.text.trim());
  if (!rows.length) return "";
  const name = title?.trim();
  const header = [
    label ?? DEFAULT_KIND_LABELS[kind],
    ...(name ? [`· ${name}`] : []),
    `· ${rows.length}`
  ].join(" ");
  const lines = rows.map((note) => {
    const where = describeAnchor(note.anchor);
    const text = note.text.trim().replace(/\s+/g, " ");
    return `${note.n}.${where ? ` ${where}` : ""}${text ? ` ${text}` : ""}`;
  });
  return [`[${header}]`, ...lines].join("\n");
}

/** Pixel position of a numbered badge on a canvas (natural-size coordinates). */
export function markerPixel(anchor: NotesAnchor, width: number, height: number): Point | null {
  if (anchor.kind === "image-point") {
    return { x: clamp01(anchor.x) * width, y: clamp01(anchor.y) * height };
  }
  if (anchor.kind === "media-time" && anchor.x !== undefined && anchor.y !== undefined) {
    return { x: clamp01(anchor.x) * width, y: clamp01(anchor.y) * height };
  }
  if (anchor.kind === "image-box") {
    return { x: (anchor.x + anchor.w / 2) * width, y: (anchor.y + anchor.h / 2) * height };
  }
  return null;
}

/** Pixel rect of a box on a canvas (natural-size coordinates). */
export function boxPixel(anchor: NotesAnchor, width: number, height: number): { x: number; y: number; w: number; h: number } | null {
  if (anchor.kind !== "image-box") return null;
  return {
    x: anchor.x * width,
    y: anchor.y * height,
    w: anchor.w * width,
    h: anchor.h * height
  };
}
