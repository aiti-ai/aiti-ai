/**
 * aiti-editor · media notes state and local drafts.
 *
 * Notes live only in the viewer and localStorage until sent; drafts are keyed by file
 * identity (path, else a src hash)
 * and hold text + anchors, never images. Send, clear or a source change deletes the draft.
 */
import { useEffect, useMemo, useState } from "react";
import {
  NOTES_TOTAL_MAX,
  appendNote,
  removeNote,
  updateNote,
  type MediaNote,
  type NotesAnchor
} from "@aiti-ai/ext-shared/media-notes";

const DRAFT_PREFIX = "aiti-editor:notes:";
const DELIVERY_KEY = "aiti-editor:notes-delivery";
const MAX_DRAFTS = 20;
const MAX_DRAFT_BYTES = 32 * 1024;

export type NotesDelivery = "attach" | "mention";

/** FNV-1a: even a long data URL leaves a short key. */
function hashKey(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function notesDraftKey(identity: string): string {
  return DRAFT_PREFIX + hashKey(identity);
}

let noteSeq = 0;
export function nextNoteId(): string {
  noteSeq += 1;
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `n${noteSeq}-${rand}`;
}

function isAnchor(value: unknown): value is NotesAnchor {
  if (!value || typeof value !== "object") return false;
  const a = value as Record<string, unknown>;
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  switch (a.kind) {
    case "image-point": return num(a.x) && num(a.y);
    case "image-box": return num(a.x) && num(a.y) && num(a.w) && num(a.h);
    case "media-time": return num(a.seconds) && (a.x === undefined || num(a.x)) && (a.y === undefined || num(a.y));
    case "text-range": return num(a.startLine) && num(a.endLine);
    case "page": return num(a.page);
    case "plain": return true;
    default: return false;
  }
}

function readDraft(key: string): MediaNote[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > MAX_DRAFT_BYTES) return [];
    const parsed = JSON.parse(raw) as { notes?: unknown } | null;
    const rows = Array.isArray(parsed?.notes) ? parsed.notes : [];
    return rows.flatMap((row): MediaNote[] => {
      if (!row || typeof row !== "object") return [];
      const n = row as Record<string, unknown>;
      if (typeof n.id !== "string" || typeof n.text !== "string" || !isAnchor(n.anchor)) return [];
      return [{ id: n.id, n: 0, anchor: n.anchor, text: n.text }];
    }).slice(0, NOTES_TOTAL_MAX).map((note, index) => ({ ...note, n: index + 1 }));
  } catch {
    return [];
  }
}

function writeDraft(key: string, notes: readonly MediaNote[]): void {
  try {
    if (!notes.length) {
      localStorage.removeItem(key);
      return;
    }
    const raw = JSON.stringify({ notes, updatedAt: Date.now() });
    if (raw.length > MAX_DRAFT_BYTES) return;
    localStorage.setItem(key, raw);
    pruneDrafts(key);
  } catch {
    /* quota / private mode: the draft is a convenience, never a blocker */
  }
}

/** Keep the newest MAX_DRAFTS note drafts; other localStorage entries are untouched. */
function pruneDrafts(keep: string): void {
  try {
    const rows: { key: string; at: number }[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(DRAFT_PREFIX) || k === keep) continue;
      let at = 0;
      try { at = Number((JSON.parse(localStorage.getItem(k) || "{}") as { updatedAt?: number }).updatedAt) || 0; } catch { /* 0 */ }
      rows.push({ key: k, at });
    }
    rows.sort((a, b) => a.at - b.at).slice(0, Math.max(0, rows.length - MAX_DRAFTS + 1))
      .forEach((row) => localStorage.removeItem(row.key));
  } catch { /* ignore */ }
}

export function readDelivery(): NotesDelivery {
  try {
    return localStorage.getItem(DELIVERY_KEY) === "mention" ? "mention" : "attach";
  } catch {
    return "attach";
  }
}

export function writeDelivery(value: NotesDelivery): void {
  try { localStorage.setItem(DELIVERY_KEY, value); } catch { /* ignore */ }
}

export type MediaNotesState = {
  notes: MediaNote[];
  add: (anchor: NotesAnchor, text?: string) => string | null;
  edit: (id: string, text: string) => void;
  remove: (id: string) => void;
  clear: () => void;
  delivery: NotesDelivery;
  setDelivery: (value: NotesDelivery) => void;
};

type NotesDraft = { key: string; notes: MediaNote[] };

/** Notes of one media identity; switching identity loads that identity's draft. */
export function useMediaNotes(identity: string): MediaNotesState {
  const key = useMemo(() => notesDraftKey(identity), [identity]);
  const [draft, setDraft] = useState<NotesDraft>(() => ({ key, notes: readDraft(key) }));
  const [delivery, setDeliveryState] = useState<NotesDelivery>(() => readDelivery());
  // A draft belongs to the identity it was read for: after a switch, the old notes are never
  // written under the new key (the read below supplies the new identity's notes instead).
  const notes = draft.key === key ? draft.notes : readDraft(key);
  // Functional updates: two edits batched into one render must not lose the first.
  const mutate = (change: (current: MediaNote[]) => MediaNote[]) =>
    setDraft((prev) => ({ key, notes: change(prev.key === key ? prev.notes : readDraft(key)) }));

  useEffect(() => {
    if (draft.key === key) writeDraft(key, draft.notes);
  }, [key, draft]);

  return {
    notes,
    add: (anchor, text = "") => {
      if (notes.length >= NOTES_TOTAL_MAX) return null;
      const id = nextNoteId();
      mutate((current) => current.length >= NOTES_TOTAL_MAX
        ? current
        : appendNote(current, anchor, text.trim() || " ", id));
      return id;
    },
    edit: (id, text) => mutate((current) => updateNote(current, id, text)),
    remove: (id) => mutate((current) => removeNote(current, id)),
    clear: () => mutate(() => []),
    delivery,
    setDelivery: (value) => { setDeliveryState(value); writeDelivery(value); }
  };
}
