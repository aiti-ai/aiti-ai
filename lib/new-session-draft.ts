/**
 * New-session draft bridge: the parked fresh-composer draft as one first-class object.
 *
 * Why: a fresh composer's draft is parked as `parked-new:<cwd>` whenever the page
 * leaves it. The draft-pad extension edits that same slot while the user reads an
 * old session, so the slot stays the single source of truth (crash recovery, the
 * next fresh composer and the pad all read/write it) instead of a second copy.
 *
 * This module owns:
 *  - the snapshot store and its subscribers (the `pi-web.newSessionDraft` client service),
 *  - merge rules for text/images collected from another surface (msg-smart),
 *  - a revision number so a late write from a closed pad cannot resurrect a draft
 *    that was already restored into the composer.
 *
 * AppShell supplies the page-level delegates (open the full new-session page, send);
 * all slot I/O goes through the draft keeper's intent API. Pure store, no React.
 */

import {
  applyDraftIntent,
  getDraftApi,
  type ChatDraftImage,
  type DraftSnapshot,
} from "./composer/draft-api.ts";
import { parkedNewSessionDraftKey } from "@/lib/draft-store";
import { MAX_ATTACHED_IMAGES, isBase64ImageWithinLimits } from "./image-attachments.ts";
import type { DelayedSendValue } from "./delayed-send.ts";
import { getChatOptions, subscribeChatOptions, type ChatOptionsSnapshot } from "./chat-options-store.ts";
import { getBrowserStorage } from "./browser-storage.ts";
import { getNewSessionWorkspaceOptions, subscribeNewSessionWorkspaceOptions } from "./new-session-workspace-store.ts";

export interface NewSessionDraftChoices {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
}

export interface NewSessionDraftSnapshot {
  /** The draft slot this snapshot is a view over (`parked-new:<cwd>`). */
  key: string;
  cwd: string;
  text: string;
  images: ChatDraftImage[];
  /** The fresh composer's / draft pad's model/reasoning picks. */
  choices: NewSessionDraftChoices | null;
  backend: string | null;
  toolPreset: string | null;
  /** Permission mode the fresh composer reported (null until a backend declares one). */
  permissionMode: string | null;
  /** Detach pick of the draft (null = fall back to the saved preference). */
  detach: boolean | null;
  /** True once the draft pad edited an option: the fields above are authoritative. */
  optionsExplicit: boolean;
  /** Bumped on every park/restore/write: a writer holding an older rev is stale. */
  rev: number;
  updatedAt: number;
}

export interface NewSessionDraftPatch {
  text?: string;
  images?: ChatDraftImage[];
  /** Move the draft (and its slot) to another workspace directory. */
  cwd?: string;
  choices?: NewSessionDraftChoices | null;
  backend?: string | null;
  toolPreset?: string | null;
  permissionMode?: string | null;
  detach?: boolean | null;
  optionsExplicit?: boolean;
  /** The rev the writer last saw; a mismatch drops the write (stale pad flush). */
  rev?: number;
}

export interface NewSessionDraftMetaInput {
  choices?: NewSessionDraftChoices | null;
  backend?: string | null;
  toolPreset?: string | null;
  permissionMode?: string | null;
  detach?: boolean | null;
  optionsExplicit?: boolean;
}

interface NewSessionDraftMeta {
  choices: NewSessionDraftChoices | null;
  backend: string | null;
  toolPreset: string | null;
  permissionMode: string | null;
  detach: boolean | null;
  optionsExplicit: boolean;
}

export interface NewSessionDraftService {
  get(): NewSessionDraftSnapshot | null;
  /** Workspace candidates for the draft pad's top dropdown (same list as the welcome page). */
  getWorkspaces(): Array<{ key: string; root: string }>;
  subscribeWorkspaces(cb: () => void): () => void;
  write(patch: NewSessionDraftPatch): boolean;
  /** Append collected content; starts a draft in `cwd` when none exists. */
  add(payload: { text?: string; images?: ChatDraftImage[]; cwd?: string }): boolean;
  /** Reattach after a refresh: read the parked slot of `cwd`; create:true starts an empty draft when there is none. */
  openAt(cwd: string, opts?: { create?: boolean }): boolean;
  clear(): void;
  subscribe(cb: (snapshot: NewSessionDraftSnapshot | null) => void): () => void;
  openFullPage(): void;
  sendAndSwitch(): void;
  sendInBackground(options?: { delayed?: DelayedSendValue | null }): Promise<NewSessionSendResult>;
  /** Live options of the chat on screen (the pad inherits them for display). */
  getOptions(): ChatOptionsSnapshot;
  subscribeOptions(cb: () => void): () => void;
  /** What this host/page can actually do (an older host or an unset delegate disables a button). */
  capabilities(): NewSessionDraftCapabilities;
}

export interface NewSessionSendResult {
  ok: boolean;
  sessionId?: string;
  /** Set when the send was scheduled instead of started now. */
  scheduledAt?: number;
  error?: string;
}

export interface NewSessionDraftCapabilities {
  openFullPage: boolean;
  sendAndSwitch: boolean;
  sendInBackground: boolean;
}

export interface NewSessionDraftDelegates {
  openFullPage?: () => void;
  sendAndSwitch?: () => void;
  sendInBackground?: (options?: { delayed?: DelayedSendValue | null }) => Promise<NewSessionSendResult>;
}

const PARKED_PREFIX = "parked-new:";
const META_STORAGE_PREFIX = "pi-web:new-session-draft-meta:";

function normalizeChoices(input: NewSessionDraftChoices | null | undefined): NewSessionDraftChoices | null {
  if (!input || typeof input !== "object") return null;
  const model = input.model && typeof input.model === "object"
    && typeof input.model.provider === "string" && typeof input.model.modelId === "string"
    ? { provider: input.model.provider, modelId: input.model.modelId }
    : null;
  const thinkingLevel = typeof input.thinkingLevel === "string" && input.thinkingLevel
    ? input.thinkingLevel
    : null;
  return { model, thinkingLevel };
}

function normalizeMeta(meta: NewSessionDraftMetaInput | null | undefined): NewSessionDraftMeta {
  const src = meta && typeof meta === "object" ? meta : {};
  return {
    choices: normalizeChoices(src.choices),
    backend: typeof src.backend === "string" && src.backend ? src.backend : null,
    toolPreset: typeof src.toolPreset === "string" && src.toolPreset ? src.toolPreset : null,
    permissionMode: typeof src.permissionMode === "string" && src.permissionMode ? src.permissionMode : null,
    detach: typeof src.detach === "boolean" ? src.detach : null,
    optionsExplicit: Boolean(src.optionsExplicit),
  };
}

function emptyMeta(): NewSessionDraftMeta {
  return normalizeMeta({});
}

function metaOf(snapshot: NewSessionDraftSnapshot): NewSessionDraftMeta {
  return {
    choices: snapshot.choices,
    backend: snapshot.backend,
    toolPreset: snapshot.toolPreset,
    permissionMode: snapshot.permissionMode,
    detach: snapshot.detach,
    optionsExplicit: snapshot.optionsExplicit,
  };
}

function metaStorageKey(key: string): string {
  return `${META_STORAGE_PREFIX}${key}`;
}

function readStoredMeta(key: string): NewSessionDraftMeta {
  const storage = getBrowserStorage();
  if (!storage) return emptyMeta();
  try {
    const raw = storage.getItem(metaStorageKey(key));
    if (!raw) return emptyMeta();
    return normalizeMeta(JSON.parse(raw) as NewSessionDraftMetaInput);
  } catch {
    return emptyMeta();
  }
}

function storeMeta(key: string, meta: NewSessionDraftMeta): void {
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    storage.setItem(metaStorageKey(key), JSON.stringify(meta));
  } catch {
    // storage unavailable/full: the in-memory snapshot still holds the options
  }
}

function clearStoredMeta(key: string): void {
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    storage.removeItem(metaStorageKey(key));
  } catch {
    // ignore
  }
}

let snapshot: NewSessionDraftSnapshot | null = null;
let revCounter = 0;
let notifyQueued = false;
const listeners = new Set<(snapshot: NewSessionDraftSnapshot | null) => void>();
const delegates: NewSessionDraftDelegates = {};

function notify(): void {
  // One microtask per burst: park+restore in the same handler only delivers the
  // final state, so the pad never flashes between them.
  if (notifyQueued) return;
  notifyQueued = true;
  queueMicrotask(() => {
    notifyQueued = false;
    const current = snapshot;
    for (const listener of [...listeners]) {
      try { listener(current); } catch { /* a subscriber must not break the store */ }
    }
  });
}

function setSnapshot(next: NewSessionDraftSnapshot | null): void {
  snapshot = next;
  notify();
}

/** `parked-new:<cwd>` → cwd (null for any other key). */
export function cwdOfParkedKey(key: string): string | null {
  return key.startsWith(PARKED_PREFIX) && key.length > PARKED_PREFIX.length
    ? key.slice(PARKED_PREFIX.length)
    : null;
}

/** Append collected text, keeping one blank line between blocks and skipping an exact repeat. */
export function mergeDraftText(current: string, added: string): string {
  const next = added.trim();
  if (!next) return current;
  if (!current.trim()) return next;
  if (current.includes(next)) return current;
  return `${current}\n\n${next}`;
}

/**
 * Detach flag for a session the pad creates: the composer's own preference, or
 * detached when the session the pad was opened over is hosted detached. Reading
 * a survive-restart session should not silently create a web-hosted one; the
 * reverse direction is not inherited (an in-process session keeps the preference).
 */
export function resolveNewSessionDetach(preference: boolean, hostingMode: string | null | undefined): boolean {
  return preference || hostingMode === "subprocess-detached";
}

/** Append valid images, de-duplicated by content and capped like the composer. */
export function mergeDraftImages(current: ChatDraftImage[], added: ChatDraftImage[]): ChatDraftImage[] {
  const out = current.slice(0, MAX_ATTACHED_IMAGES).map((image) => ({ ...image }));
  const seen = new Set(out.map((image) => `${image.mimeType}:${image.data}`));
  for (const image of added) {
    if (out.length >= MAX_ATTACHED_IMAGES) break;
    if (!isBase64ImageWithinLimits(image)) continue;
    const key = `${image.mimeType}:${image.data}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ data: image.data, mimeType: image.mimeType });
  }
  return out;
}

function sanitizeImages(images: readonly ChatDraftImage[] | undefined): ChatDraftImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map((image) => ({ data: image.data, mimeType: image.mimeType }));
}

/** Read the parked slot into a snapshot (null when empty). */
export function readParkedNewSessionDraft(
  cwd: string,
  meta?: NewSessionDraftMetaInput,
): NewSessionDraftSnapshot | null {
  const key = parkedNewSessionDraftKey(cwd);
  const draft = getDraftApi()?.getDraft(key);
  if (!draft) return null;
  const text = draft.value ?? "";
  const images = sanitizeImages(draft.images);
  if (!text.trim() && images.length === 0) return null;
  const resolved = meta !== undefined ? normalizeMeta(meta) : readStoredMeta(key);
  if (meta !== undefined) storeMeta(key, resolved);
  return {
    key,
    cwd,
    text,
    images,
    choices: resolved.choices,
    backend: resolved.backend,
    toolPreset: resolved.toolPreset,
    permissionMode: resolved.permissionMode,
    detach: resolved.detach,
    optionsExplicit: resolved.optionsExplicit,
    rev: ++revCounter,
    updatedAt: Date.now(),
  };
}

/** The fresh composer's draft was just parked: publish it for the pad. */
export function publishParkedNewSessionDraft(
  cwd: string,
  meta?: NewSessionDraftMetaInput,
): void {
  setSnapshot(readParkedNewSessionDraft(cwd, meta));
}

/** The parked draft was restored into the live composer: the pad must let go. */
export function publishRestoredNewSessionDraft(): void {
  revCounter += 1;
  if (snapshot) clearStoredMeta(snapshot.key);
  setSnapshot(null);
}

/** Current snapshot (synchronous; the `pi-web.newSessionDraft` service reads this). */
export function getNewSessionDraft(): NewSessionDraftSnapshot | null {
  return snapshot;
}

function writeDraft(key: string, draft: DraftSnapshot | null): void {
  applyDraftIntent({ type: "write", key, draft });
}

/** Replace the fields given (the pad's own edits). Returns false when the snapshot moved on. */
export function writeNewSessionDraft(patch: NewSessionDraftPatch): boolean {
  const current = snapshot;
  if (!current) return false;
  if (patch.rev !== undefined && patch.rev !== current.rev) return false;
  let text = patch.text !== undefined ? patch.text : current.text;
  let images = patch.images !== undefined ? sanitizeImages(patch.images) : current.images;
  let key = current.key;
  let cwd = current.cwd;
  let moved = false;
  if (patch.cwd !== undefined && patch.cwd && patch.cwd !== current.cwd) {
    const nextKey = parkedNewSessionDraftKey(patch.cwd);
    const hadContent = Boolean(current.text.trim()) || current.images.length > 0;
    const api = getDraftApi();
    if (hadContent) {
      if (api?.rekeyDraft) {
        // Make sure the old slot holds the latest edits before the keeper merges rekey.
        if (text !== current.text || images !== current.images) {
          writeDraft(current.key, { value: text, images });
        }
        api.rekeyDraft(current.key, nextKey);
        const merged = api.getDraft?.(nextKey);
        if (merged) {
          text = merged.value ?? text;
          images = sanitizeImages(merged.images);
        }
      } else {
        writeDraft(current.key, null);
        if (text.trim() || images.length > 0) writeDraft(nextKey, { value: text, images });
      }
    } else {
      writeDraft(current.key, null);
    }
    clearStoredMeta(current.key);
    key = nextKey;
    cwd = patch.cwd;
    moved = true;
  }
  const meta = metaOf(current);
  const optionsTouched = "choices" in patch || "backend" in patch || "toolPreset" in patch
    || "permissionMode" in patch || "detach" in patch || "optionsExplicit" in patch;
  if ("choices" in patch) meta.choices = normalizeChoices(patch.choices);
  if ("backend" in patch) meta.backend = typeof patch.backend === "string" && patch.backend ? patch.backend : null;
  if ("toolPreset" in patch) meta.toolPreset = typeof patch.toolPreset === "string" && patch.toolPreset ? patch.toolPreset : null;
  if ("permissionMode" in patch) meta.permissionMode = typeof patch.permissionMode === "string" && patch.permissionMode ? patch.permissionMode : null;
  if ("detach" in patch) meta.detach = typeof patch.detach === "boolean" ? patch.detach : null;
  if ("optionsExplicit" in patch) meta.optionsExplicit = Boolean(patch.optionsExplicit);
  // An empty text+images draft clears the parked slot instead of leaving stale content behind.
  writeDraft(key, text.trim() || images.length > 0 ? { value: text, images } : null);
  setSnapshot({
    ...current,
    key,
    cwd,
    text,
    images,
    ...meta,
    rev: ++revCounter,
    updatedAt: Date.now(),
  });
  if (moved || optionsTouched) storeMeta(key, meta);
  return true;
}

/** Append content collected elsewhere (msg-smart, another surface). Starts a draft when none exists. */
export function addToNewSessionDraft(payload: { text?: string; images?: ChatDraftImage[]; cwd?: string }): boolean {
  let current = snapshot;
  if (!current) {
    if (!payload.cwd) return false;
    current = readParkedNewSessionDraft(payload.cwd)
      ?? {
        key: parkedNewSessionDraftKey(payload.cwd),
        cwd: payload.cwd,
        text: "",
        images: [],
        choices: null,
        backend: null,
        toolPreset: null,
        permissionMode: null,
        detach: null,
        optionsExplicit: false,
        rev: ++revCounter,
        updatedAt: Date.now(),
      };
  }
  const text = mergeDraftText(current.text, payload.text ?? "");
  const images = mergeDraftImages(current.images, payload.images ?? []);
  if (text === current.text && images.length === current.images.length) return false;
  writeDraft(current.key, { value: text, images });
  setSnapshot({ ...current, text, images, rev: ++revCounter, updatedAt: Date.now() });
  return true;
}

/** Reattach to a cwd's parked draft (refresh recovery); create:true starts an empty draft. */
export function openNewSessionDraftAt(cwd: string, opts: { create?: boolean } = {}): boolean {
  if (snapshot) return true;
  const parked = readParkedNewSessionDraft(cwd);
  if (parked) { setSnapshot(parked); return true; }
  if (!opts.create) return false;
  setSnapshot({
    key: parkedNewSessionDraftKey(cwd),
    cwd,
    text: "",
    images: [],
    choices: null,
    backend: null,
    toolPreset: null,
    permissionMode: null,
    detach: null,
    optionsExplicit: false,
    rev: ++revCounter,
    updatedAt: Date.now(),
  });
  return true;
}

/** Drop the parked draft and hide the pad. */
export function clearNewSessionDraft(): void {
  const current = snapshot;
  if (!current) return;
  writeDraft(current.key, null);
  clearStoredMeta(current.key);
  revCounter += 1;
  setSnapshot(null);
}

export function subscribeNewSessionDraft(cb: (snapshot: NewSessionDraftSnapshot | null) => void): () => void {
  listeners.add(cb);
  cb(snapshot);
  return () => { listeners.delete(cb); };
}

/** AppShell installs the page-level actions; the service forwards to the newest closures. */
export function setNewSessionDraftDelegates(next: NewSessionDraftDelegates): void {
  Object.assign(delegates, next);
}

/** Test-only: clear the store between cases (never call from production code). */
export function resetNewSessionDraftForTests(): void {
  snapshot = null;
  revCounter = 0;
  notifyQueued = false;
  listeners.clear();
  for (const key of Object.keys(delegates) as (keyof NewSessionDraftDelegates)[]) delete delegates[key];
}

export const newSessionDraftService: NewSessionDraftService = {
  get: getNewSessionDraft,
  getWorkspaces: getNewSessionWorkspaceOptions,
  subscribeWorkspaces: subscribeNewSessionWorkspaceOptions,
  write: writeNewSessionDraft,
  add: addToNewSessionDraft,
  openAt: openNewSessionDraftAt,
  clear: clearNewSessionDraft,
  subscribe: subscribeNewSessionDraft,
  openFullPage: () => delegates.openFullPage?.(),
  sendAndSwitch: () => delegates.sendAndSwitch?.(),
  sendInBackground: (options) => delegates.sendInBackground?.(options) ?? Promise.resolve({ ok: false, error: "unsupported" }),
  getOptions: getChatOptions,
  subscribeOptions: subscribeChatOptions,
  capabilities: () => ({
    openFullPage: Boolean(delegates.openFullPage),
    sendAndSwitch: Boolean(delegates.sendAndSwitch),
    sendInBackground: Boolean(delegates.sendInBackground),
  }),
};
