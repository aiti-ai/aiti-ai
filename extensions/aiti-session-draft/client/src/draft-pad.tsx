/**
 * The editor itself: text + pasted/dropped screenshots, rendered once for the float
 * and the docked faces (the host draft is the single source of truth; this component
 * never keeps a second long-lived copy).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChangeEvent, CSSProperties, ClipboardEvent, DragEvent, ReactNode } from "react";
import { extSvc, hostCtx, createPortal, apiUrl, t } from "./host-shim";
import { hostDraft, useChatOptions, useHostDraft, useWorkspaceOptions } from "./host-draft";
import {
  applyNewSessionDraftOptionDelta,
  readNewSessionDetachPreference,
  resolveNewSessionDraftOptions,
  type NewSessionDraftOptionDelta,
  type NewSessionDraftOptionsHostProps,
  type NewSessionWorkspaceSelectHostProps,
} from "@aiti-ai/ext-shared/new-session-draft-options";
import { isDraftModeEnabled, setDraftMode, subscribeDraftMode } from "./draft-mode";
import { insertAtSelection, mergePadImages } from "./pad-content";
import type { DelayedValue, DraftImage } from "./types";

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Parity with lib/composer-keys.ts: Enter just after an IME composition ends
 *  still belongs to it (Safari sends it after `compositionend`). */
const COMPOSITION_END_ENTER_GRACE_MS = 100;

/**
 * Write a textarea value through the native setter AND resync React's internal
 * value tracker (_valueTracker). The pad editor is uncontrolled (`defaultValue`,
 * same pattern as the host composer), so programmatic writes that bypass the
 * tracker leave it stale and React's ChangeEventPlugin then treats the next real
 * user edit landing on the tracked value as "no change", silently swallowing
 * onChange (a cleared draft would resurrect from the store).
 */
function writeTextareaValue(ta: HTMLTextAreaElement, nextValue: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  if (descriptor?.set) descriptor.set.call(ta, nextValue);
  else ta.value = nextValue;
  const tracker = (ta as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker;
  tracker?.setValue(nextValue);
  try { window.dispatchEvent(new CustomEvent("pi-web:composer-value-written")); } catch { /* ignore */ }
}

/**
 * Give the uncontrolled textarea its dirty value flag the way a real keystroke
 * does. React rewrites `defaultValue` on every commit while that flag is clear,
 * re-applying the mount-time default and collapsing the selection — a pad that
 * received its draft purely through a programmatic write would look frozen
 * (ignores clicks, cannot select) until one real keystroke. Two native-setter
 * writes (a different value, then the real one) set the flag invisibly.
 */
function markTextareaDirty(ta: HTMLTextAreaElement): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  const setValue = descriptor?.set;
  if (!setValue) return;
  const value = ta.value;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const scrollTop = ta.scrollTop;
  setValue.call(ta, `${value}\u200b`);
  setValue.call(ta, value);
  ta.scrollTop = scrollTop;
  if (document.activeElement === ta && start !== null && end !== null) {
    try { ta.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length)); } catch { /* ignore */ }
  }
}

/**
 * Fallback viewer for when the aiti-editor extension (the unified image viewer's
 * owner) is absent or fails to materialize: a plain fixed lightbox. It portals to
 * document.body on purpose — the pad itself lives inside float/dock panels whose
 * transform ancestors would clip or counter-zoom a fixed child.
 */
function ImageLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: "fixed", inset: 0, zIndex: 2147483000, background: "rgba(0,0,0,0.82)",
        display: "flex", alignItems: "center", justifyContent: "center", cursor: "zoom-out",
      }}
    >
      <img
        src={src}
        alt={alt}
        onClick={(event) => event.stopPropagation()}
        style={{ maxWidth: "92vw", maxHeight: "92vh", objectFit: "contain", borderRadius: 6, cursor: "default" }}
      />
      <button
        type="button"
        aria-label={t("pad.close")}
        title={t("pad.close")}
        onClick={onClose}
        style={{
          position: "absolute", top: 12, right: 16, width: 30, height: 30, borderRadius: "50%",
          border: "none", background: "rgba(255,255,255,0.12)", color: "#fff", fontSize: 18,
          lineHeight: "30px", padding: 0, cursor: "pointer",
        }}
      >
        ×
      </button>
    </div>,
    document.body,
  );
}

function formatTarget(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}



function fileToImage(file: File): Promise<DraftImage | null> {
  if (!file.type.startsWith("image/") || file.size > MAX_IMAGE_BYTES) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || "");
      const comma = url.indexOf(",");
      resolve(comma > 0 ? { data: url.slice(comma + 1), mimeType: file.type } : null);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

async function imagesFromFiles(files: File[]): Promise<DraftImage[]> {
  const images = await Promise.all(files.map(fileToImage));
  return images.filter((image): image is DraftImage => image !== null);
}

function addImages(images: DraftImage[]): void {
  const service = hostDraft();
  const current = service?.get();
  if (!service || !current || images.length === 0) return;
  const merged = mergePadImages(current.images, images, MAX_IMAGES);
  if (merged === current.images) return;
  service.write({ images: merged, rev: current.rev });
}

function removeImage(index: number): void {
  const service = hostDraft();
  const current = service?.get();
  if (!service || !current) return;
  service.write({ images: current.images.filter((_, i) => i !== index), rev: current.rev });
}

interface UploadResponse {
  uploaded?: string[];
  skipped?: string[];
  errors?: Array<{ name: string; error: string }>;
  error?: string;
}

/**
 * Upload picked attachments into `<cwd>/.pi-attachments` (the same place the
 * composer's 📎 uses) so they come back as @file mentions in the draft text.
 */
async function uploadAttachments(files: File[], cwd: string): Promise<UploadResponse> {
  const form = new FormData();
  for (const file of files) form.append("files", file, file.name);
  for (const file of files) form.append("paths", file.name);
  // The target directory travels in the body, not the URL (access logs keep URLs).
  form.append("directory", `${cwd.replace(/[\\/]+$/, "")}/.pi-attachments`);
  const response = await fetch(apiUrl("/api/files/upload?conflict=skip&ensure=1"), { method: "POST", body: form });
  const data = (await response.json().catch(() => null)) as UploadResponse | null;
  if (response.status !== 200 && response.status !== 207) {
    throw new Error(data?.error ?? `HTTP ${response.status}`);
  }
  return data ?? {};
}

/** One @file token, quoted like the composer's when the path needs it. */
function atMentionText(path: string): string {
  const text = path.startsWith("!") ? `./${path}` : path;
  return (/\s/.test(text) || /^\/[^/]+$/.test(text) ? `"${text}"` : text) + " ";
}

/**
 * Draft-mode switch: mirrors the ExtMan feature (the canonical store) and writes
 * back through ExtMan's ops API. The floating face mounts it in the titlebar; the
 * compact dock faces keep it beside their actions.
 */
export function DraftModeToggle({ showLabel = false }: { showLabel?: boolean }) {
  const [enabled, setEnabled] = useState(() => isDraftModeEnabled());
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const off = subscribeDraftMode(() => setEnabled(isDraftModeEnabled()));
    return off;
  }, []);
  useEffect(() => {
    if (!failed) return;
    const timer = setTimeout(() => setFailed(false), 5000);
    return () => clearTimeout(timer);
  }, [failed]);

  const toggle = (next: boolean): void => {
    setEnabled(next); // optimistic; the feature-change event confirms
    setFailed(false);
    void setDraftMode(next).then((ok) => {
      if (ok) return;
      setEnabled(isDraftModeEnabled());
      setFailed(true);
    });
  };

  return (
    <label
      title={failed ? t("pad.draftModeFailed") : t("pad.draftModeHint")}
      style={{
        display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0,
        fontSize: 11, whiteSpace: "nowrap", cursor: "pointer", userSelect: "none",
        color: failed ? "var(--danger, #d9534f)" : "var(--text-muted, #777)",
      }}
    >
      <input
        type="checkbox"
        checked={enabled}
        onChange={(event) => toggle(event.target.checked)}
        style={{ margin: 0 }}
      />
      {showLabel ? t("pad.draftMode") : null}
      {failed ? <span aria-hidden="true">⚠</span> : null}
    </label>
  );
}

export function DraftPad({ compact = false }: { compact?: boolean }) {
  const snapshot = useHostDraft();
  const service = hostDraft();
  const caps = service?.capabilities?.() ?? { openFullPage: false, sendAndSwitch: false, sendInBackground: false };
  const live = useChatOptions();
  const hostWorkspaces = useWorkspaceOptions();
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [delayed, setDelayed] = useState<DelayedValue | null>(null);
  const [sent, setSent] = useState<{ ok: boolean; sessionId?: string; scheduledAt?: number; error?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // True between compositionstart/compositionend: an IME composition owns the
  // textarea content (pre-edit pinyin lives in the DOM, not yet in the store).
  const isComposingRef = useRef(false);
  // The Enter right after a composition end still belongs to the IME (Safari
  // delivers it after compositionend) — same grace window as the composer's
  // lib/composer-keys.ts COMPOSITION_END_ENTER_GRACE_MS.
  const lastCompositionEndAtRef = useRef(0);

  // Notices are one-off feedback (unsupported file, clipboard refused): let them fade.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const text = snapshot?.text ?? "";
  const images = snapshot?.images ?? [];

  // External text changes (reattach, clear, msg-smart merge, another face's
  // edit) are written back into the uncontrolled DOM box here. Skipped during
  // IME composition: writing the textarea while the input method holds a
  // composition aborts it and commits the raw pinyin as plain text (the box
  // must never be a controlled `value={text}` — React's restore-after-render
  // does exactly that mid-composition; the composer solved this the same way).
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta || isComposingRef.current || ta.value === text) return;
    const wasFocused = ta === document.activeElement;
    const caretBefore = ta.selectionStart;
    const lenBefore = ta.value.length;
    writeTextareaValue(ta, text);
    markTextareaDirty(ta);
    if (wasFocused && caretBefore !== null && caretBefore < lenBefore) {
      const pos = Math.min(caretBefore, ta.value.length);
      ta.setSelectionRange(pos, pos);
    }
  }, [text]);
  const hasContent = Boolean(text.trim()) || images.length > 0;
  const renderDelayedSend = extSvc<{ get?: (name: string) => unknown }>("pi-web.ui")
    ?.get?.("renderDelayedSend") as ((props: { value: DelayedValue | null; onChange: (value: DelayedValue | null) => void }) => ReactNode) | undefined;
  // The AI-input voice affix, embedded from its own extension (same element as the
  // main composer's mic) instead of a second speech implementation.
  const renderVoiceAffix = extSvc<{ renderAffix?: () => unknown }>("aiti-ai-input.voice")?.renderAffix;
  const clearDraft = () => {
    const current = hostDraft()?.get();
    if (!current) return;
    hostDraft()?.write({ text: "", images: [], rev: current.rev });
    setSent(null);
    setNotice(null);
  };
  /** Insert text at the caret (or replace the selection) and put the caret after it. */
  const insertText = (insert: string): void => {
    if (!insert) return;
    const current = hostDraft()?.get();
    if (!current) return;
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? current.text.length;
    const end = textarea?.selectionEnd ?? start;
    const next = insertAtSelection(current.text, start, end, insert);
    // Write the DOM synchronously (native setter + synced tracker) BEFORE the
    // store: React's commit of the store echo is asynchronously scheduled and
    // an rAF-only caret placement can run before it — setSelectionRange then
    // gets clamped to the old length and the caret never lands behind the
    // inserted text (the composer's appendText lesson). When the DOM already
    // holds the new value, the layout-effect sync sees DOM === store and skips.
    if (textarea && !isComposingRef.current && textarea.value !== next.text) {
      writeTextareaValue(textarea, next.text);
      markTextareaDirty(textarea);
    }
    hostDraft()?.write({ text: next.text, rev: current.rev });
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };
  /**
   * Open a draft image full-size: prefer the aiti-editor unified viewer (lazily
   * materialized once, 1.5s cap — same semantics as the host bridge in
   * components/editor-image-preview.ts); fall back to the built-in lightbox.
   */
  const openPreview = async (src: string, alt: string): Promise<void> => {
    type PreviewSvc = { open?: (src: string, opts?: { alt?: string }) => boolean };
    const tryOpen = (): boolean => {
      const open = extSvc<PreviewSvc>("aiti-editor.image-preview")?.open;
      return typeof open === "function" && open(src, { alt }) !== false;
    };
    if (tryOpen()) return;
    const ensure = (hostCtx() as { ensureMaterialized?: (id: string) => Promise<boolean> } | null)?.ensureMaterialized;
    if (typeof ensure === "function") {
      try {
        await Promise.race([ensure("aiti-editor"), new Promise((resolve) => setTimeout(resolve, 1500))]);
      } catch { /* extension unavailable → fall back */ }
      if (tryOpen()) return;
    }
    setLightbox({ src, alt });
  };
  const onImagePick = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;
    setNotice(null);
    void imagesFromFiles(files).then(addImages);
  };
  const onFilePick = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;
    setNotice(null);
    // Follow the composer: images ride as images, every other file is uploaded
    // into .pi-attachments and comes back as an @file mention in the draft.
    const picked = files.filter((file) => file.type.startsWith("image/"));
    const docs = files.filter((file) => !file.type.startsWith("image/"));
    void (async () => {
      if (picked.length > 0) {
        const images = await imagesFromFiles(picked);
        if (images.length < picked.length) setNotice(t("pad.imageSkipped"));
        addImages(images);
      }
      if (docs.length === 0) return;
      const current = hostDraft()?.get();
      if (!current) { setNotice(t("pad.uploadNoTarget")); return; }
      try {
        const result = await uploadAttachments(docs, current.cwd);
        const names = [...(result.uploaded ?? []), ...(result.skipped ?? [])];
        if (names.length > 0) insertText(names.map((name) => atMentionText(`.pi-attachments/${name}`)).join(""));
        const errors = result.errors ?? [];
        if (errors.length > 0) setNotice(t("pad.uploadFailed", { message: errors.map((e) => `${e.name}: ${e.error}`).join(", ") }));
      } catch (error) {
        setNotice(t("pad.uploadFailed", { message: error instanceof Error ? error.message : String(error) }));
      }
    })();
  };
  // Reads the real clipboard: the pad's paste path must not be keyboard-only
  // (phones have no Ctrl+V, and a desktop user may not know the shortcut).
  const pasteFromClipboard = async (): Promise<void> => {
    setNotice(null);
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard) { setNotice(t("pad.pasteBlocked")); return; }
    try {
      if (typeof clipboard.read === "function") {
        const items = await clipboard.read();
        const images: DraftImage[] = [];
        const texts: string[] = [];
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith("image/")) {
              const blob = await item.getType(type);
              const image = await fileToImage(new File([blob], "clipboard-image", { type }));
              if (image) images.push(image);
            } else if (type === "text/plain") {
              texts.push(await (await item.getType(type)).text());
            }
          }
        }
        if (images.length > 0) addImages(images);
        if (texts.length > 0) insertText(texts.join("\n"));
        return;
      }
      if (typeof clipboard.readText === "function") {
        const text = await clipboard.readText();
        if (text) insertText(text);
        return;
      }
      setNotice(t("pad.pasteBlocked"));
    } catch {
      // Permission denied / insecure context / unsupported clipboard type.
      setNotice(t("pad.pasteBlocked"));
    }
  };
  const runSend = async (mode: "stay" | "switch"): Promise<void> => {
    if (!service || !hasContent) return;
    if (mode === "switch") { service.sendAndSwitch(); return; }
    if (commandLike) return;
    setBusy(true);
    try {
      const result = await service.sendInBackground({ delayed });
      setSent(result);
      // A scheduled send consumed the time: the next draft starts unscheduled.
      if (result.ok && result.scheduledAt) setDelayed(null);
    } finally { setBusy(false); }
  };
  const target = snapshot?.cwd ?? "";
  const commandLike = /^\s*[/!]/.test(text);
  // Effective options of the next new session: explicit draft picks (shared resolver
  // with the host) else the live chat / saved preference.
  const detachPreference = readNewSessionDetachPreference();
  const resolved = resolveNewSessionDraftOptions(snapshot, live, detachPreference);
  const agent = live?.agentLabel ?? snapshot?.backend;
  const tools = resolved.toolPreset;
  const permission = resolved.permissionMode;
  const optionText = [
    resolved.model ? t("pad.optModel", { value: `${resolved.model.provider}/${resolved.model.modelId}` }) : null,
    resolved.thinkingLevel ? t("pad.optReasoning", { value: resolved.thinkingLevel }) : null,
    permission ? t("pad.optPermission", { value: permission }) : null,
    agent ? t("pad.optAgent", { value: agent }) : null,
    tools ? t("pad.optTools", { value: tools }) : null,
  ].filter(Boolean).join(" · ");
  const hostUi = extSvc<{ get?: (name: string) => unknown }>("pi-web.ui");
  const renderWorkspaceSelect = hostUi?.get?.("renderNewSessionWorkspaceSelect") as
    | ((props: NewSessionWorkspaceSelectHostProps) => ReactNode)
    | undefined;
  // Another extension's surface (session-manager): its workspace picker (project list,
  // filter, pins, default directory, browse) rendered through the shared host React via a
  // client service — no copied menu here. Falls back to the host's native select when the
  // provider is absent/disabled.
  const renderWorkspacePicker = extSvc<{
    render?: (props: {
      cwd: string | null;
      selected: string | null;
      isMobile?: boolean;
      onPick?: (path: string) => void;
      showActions?: boolean;
      overlayZIndex?: number;
      triggerMaxWidth?: string;
    }) => ReactNode;
  }>("session-manager.workspacePicker")?.render;
  const renderDraftOptions = hostUi?.get?.("renderNewSessionDraftOptions") as
    | ((props: NewSessionDraftOptionsHostProps) => ReactNode)
    | undefined;
  // The draft's workspace dropdown offers the welcome page's candidates plus a
  // missing current cwd (a fresh --cwd folder has no sessions yet).
  const workspaceOptions = (() => {
    const list = hostWorkspaces.map((option) => ({ key: option.key, root: option.root }));
    if (target && !list.some((option) => option.root === target)) list.unshift({ key: target, root: target });
    return list;
  })();
  const commitWorkspace = (cwd: string): void => {
    const current = hostDraft()?.get();
    if (!current || !cwd || cwd === current.cwd) return;
    hostDraft()?.write({ rev: current.rev, cwd });
  };
  const commitOptions = (delta: NewSessionDraftOptionDelta): void => {
    const current = hostDraft()?.get();
    if (!current) return;
    const patch = applyNewSessionDraftOptionDelta(current, live, readNewSessionDetachPreference(), delta);
    hostDraft()?.write({ rev: current.rev, ...patch });
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(event.clipboardData?.items ?? [])) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file && file.type.startsWith("image/")) files.push(file);
    }
    if (files.length === 0) return; // plain text: the textarea handles it
    event.preventDefault();
    void imagesFromFiles(files).then(addImages);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith("image/"));
    if (files.length > 0) {
      void imagesFromFiles(files).then(addImages);
      return;
    }
    const dropped = event.dataTransfer?.getData("text/plain") ?? "";
    if (dropped && snapshot) service?.write({ text: text ? `${text}\n\n${dropped}` : dropped, rev: snapshot.rev });
  };

  const pad = compact ? 8 : 10;
  const cornerButton = (label: string, onClick: () => void, icon: ReactNode, disabled = false) => (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      style={{
        width: 24, height: 24, display: "flex", alignItems: "center", justifyContent: "center",
        padding: 0, background: "none", border: "none", borderRadius: 6, lineHeight: 1,
        color: disabled ? "var(--text-dim, #aaa)" : "var(--text-muted, #777)",
        cursor: disabled ? "default" : "pointer",
      }}
    >
      {icon}
    </button>
  );
  const btn = (disabled: boolean): CSSProperties => ({
    padding: "4px 9px",
    borderRadius: 6,
    border: "1px solid var(--border, #e0e0e0)",
    background: disabled ? "transparent" : "var(--bg-subtle, #f5f5f5)",
    color: disabled ? "var(--text-muted, #999)" : "var(--text, #222)",
    fontSize: 11.5,
    cursor: disabled ? "not-allowed" : "pointer",
    fontFamily: "inherit",
    whiteSpace: "nowrap",
  });

  return (
    <div
      data-composer-surface="aiti-session-draft"
      onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
      style={{
        display: "flex", flexDirection: "column", gap: 6, minHeight: 0, flex: 1,
        outline: dragOver ? "1px dashed var(--accent, #2563eb)" : "none", outlineOffset: -2,
      }}
    >
      {target && snapshot && (renderWorkspacePicker || renderWorkspaceSelect) ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, alignSelf: "stretch", minWidth: 0, flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 12 }}>
          <span style={{ color: "var(--text-muted, #777)", flexShrink: 0 }}>{t("pad.workspace")}</span>
          <div style={{ minWidth: 0, display: "flex", flex: 1 }}>
            {renderWorkspacePicker
              ? renderWorkspacePicker({
                  cwd: target,
                  selected: target,
                  onPick: commitWorkspace,
                  // Keep this a plain workspace selector: no upload/manage/get footer.
                  showActions: false,
                  // Portaled menu must clear the aiti-float panel it is launched from.
                  overlayZIndex: 2147483400,
                  triggerMaxWidth: "100%",
                })
              : renderWorkspaceSelect
                ? renderWorkspaceSelect({ options: workspaceOptions, value: target, onChange: commitWorkspace })
                : null}
          </div>
        </div>
      ) : target ? (
        <button
          type="button"
          onClick={() => service?.openFullPage()}
          title={t("pad.target") + " · " + t("pad.home")}
          style={{
            alignSelf: "flex-start", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis",
            whiteSpace: "nowrap", background: "none", border: "none", padding: 0, cursor: "pointer",
            color: "var(--text-muted, #777)", fontSize: 11, fontFamily: "inherit",
          }}
        >
          {target}
        </button>
      ) : null}

      {images.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 5, flexShrink: 0 }}>
          {images.map((image, index) => (
            <span key={image.mimeType + index} style={{ position: "relative", display: "inline-flex" }}>
              <img
                src={`data:${image.mimeType};base64,${image.data}`}
                alt={t("pad.images") + " " + (index + 1)}
                title={t("pad.previewImage")}
                onClick={() => { void openPreview(`data:${image.mimeType};base64,${image.data}`, `${t("pad.images")} ${index + 1}`); }}
                style={{ width: 42, height: 42, objectFit: "cover", borderRadius: 5, border: "1px solid var(--border, #e0e0e0)", cursor: "zoom-in" }}
              />
              <button
                type="button"
                aria-label={t("pad.removeImage")}
                title={t("pad.removeImage")}
                onClick={() => removeImage(index)}
                style={{
                  position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%",
                  border: "none", background: "var(--bg-panel, #fff)", color: "var(--text-muted, #666)",
                  boxShadow: "0 0 0 1px var(--border, #ddd)", fontSize: 10, lineHeight: "15px", padding: 0, cursor: "pointer",
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <div style={{ position: "relative", display: "flex", flex: 1, minHeight: compact ? 64 : 96 }}>
        <textarea
          ref={textareaRef}
          data-chat-input="1"
          defaultValue={snapshot?.text ?? ""}
          placeholder={snapshot ? t("pad.pasteHint") : t("pad.empty")}
          onChange={(event) => {
            if (sent) setSent(null);
            // Fresh rev per event: a closure-captured rev goes stale within one
            // burst of composition keystrokes (each write bumps it) and the
            // rejected writes leave the store lagging the DOM.
            const current = hostDraft()?.get();
            if (!current) return;
            service?.write({ text: event.target.value, rev: current.rev });
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            isComposingRef.current = false;
            lastCompositionEndAtRef.current = Date.now();
            // Fold the IME's final committed value back into the store, so the
            // snapshot never lags what the DOM actually holds. If an external
            // write landed mid-composition the DOM wins here (rare; the old
            // controlled behavior killed the composition outright instead).
            const el = event.currentTarget;
            const current = hostDraft()?.get();
            if (!current || current.text === el.value) return;
            service?.write({ text: el.value, rev: current.rev });
          }}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return;
            // An IME composition owns the send shortcut: while composing let the
            // event through untouched; the Enter right after a composition end
            // still belongs to the IME (Safari delivers it after compositionend)
            // — swallow it for one grace window (composer-keys parity).
            const native = event.nativeEvent;
            if (native.isComposing || native.keyCode === 229 || isComposingRef.current) return;
            if (Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS) {
              event.preventDefault();
              return;
            }
            event.preventDefault();
            void runSend(event.shiftKey ? "switch" : "stay");
          }}
          style={{
            flex: 1, width: "100%", minHeight: 0, resize: "none", padding: "7px 8px 30px",
            borderRadius: 7, border: "1px solid var(--border, #ddd)", background: "var(--bg, #fff)",
            color: "var(--text, #222)", fontSize: 12.5, lineHeight: 1.45, fontFamily: "inherit",
            outline: "none", boxSizing: "border-box",
          }}
        />
        {/* Composer-style corner actions: clear, the embedded voice affix, then
            image / attachment / clipboard paste (paste must not be keyboard-only). */}
        <div style={{ position: "absolute", right: 4, bottom: 4, display: "flex", alignItems: "center", gap: 2 }}>
          {cornerButton(t("pad.clearInput"), clearDraft, <span style={{ fontSize: 14 }}>×</span>, !hasContent)}
          {renderVoiceAffix ? (renderVoiceAffix() as ReactNode) : null}
          {cornerButton(
            t("pad.addImage"),
            () => imageInputRef.current?.click(),
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" /></svg>,
          )}
          {cornerButton(
            t("pad.attachFile"),
            () => fileInputRef.current?.click(),
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21.4 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>,
          )}
          {cornerButton(
            t("pad.paste"),
            () => { void pasteFromClipboard(); },
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /></svg>,
          )}
        </div>
      </div>
      {notice ? (
        <div role="status" style={{ fontSize: 10.5, color: "var(--text-muted, #888)", flexShrink: 0 }}>{notice}</div>
      ) : null}
      {lightbox ? (
        <ImageLightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />
      ) : null}

      <input ref={imageInputRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={onImagePick} />
      <input ref={fileInputRef} type="file" multiple style={{ display: "none" }} onChange={onFilePick} />
      {/* Composer-surface marker for aiti-ai-input: its suggestion bar and ghost text
          anchor to the focused [data-chat-input] inside the nearest surface. */}
      <div data-ac-bar="1" style={{ display: "none", width: "100%" }} />

      <div style={{ display: "flex", flexDirection: "column", gap: 3, flexShrink: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
        {/* The host's own delayed-send control sits inline with the pad actions. */}
        {renderDelayedSend ? renderDelayedSend({ value: delayed, onChange: setDelayed }) : null}
        <span style={{ fontSize: 10.5, color: "var(--text-muted, #888)", marginRight: "auto", whiteSpace: "nowrap" }}>
          {t("pad.count", { images: images.length, chars: text.length })}
        </span>
        {sent?.ok && !text.trim() && images.length === 0 ? (
          <span aria-live="polite" style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--ok, #10b981)" }}>
            ✓ {sent.scheduledAt ? t("pad.scheduled", { time: formatTarget(sent.scheduledAt) }) : t("pad.sent")}
            {sent.sessionId ? (
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent("pi-web:open-session", { detail: { id: sent.sessionId } }))}
                style={{ ...btn(false), padding: "1px 6px" }}
              >
                {t("pad.openSent")}
              </button>
            ) : null}
          </span>
        ) : null}
        {sent && !sent.ok && sent.error ? (
          <span role="alert" title={sent.error} style={{ fontSize: 10.5, color: "var(--danger, #d9534f)", maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {sent.error}
          </span>
        ) : null}
        <button type="button" style={btn(!caps.openFullPage || !snapshot)} disabled={!caps.openFullPage || !snapshot} onClick={() => service?.openFullPage()}>
          {t("pad.home")}
        </button>
        <button
          type="button"
          style={btn(!caps.sendInBackground || busy || commandLike || !hasContent)}
          disabled={!caps.sendInBackground || busy || commandLike || !hasContent}
          title={commandLike ? t("pad.commandOnly") : undefined}
          onClick={() => { void runSend("stay"); }}
        >
          {busy ? "…" : t("pad.sendStay")}
        </button>
        <button type="button" style={btn(!caps.sendAndSwitch || busy || !hasContent || delayed !== null)} disabled={!caps.sendAndSwitch || busy || !hasContent || delayed !== null} title={delayed !== null ? t("pad.delayNoSwitch") : undefined} onClick={() => { void runSend("switch"); }}>
          {t("pad.sendSwitch")}
        </button>
        {/* The floating face carries the toggle in its titlebar; docked faces have no
            titlebar of their own, so the compact editor keeps it beside the actions. */}
        {compact ? <DraftModeToggle showLabel /> : null}
      </div>
      {renderDraftOptions && snapshot ? (
        <div style={{ flexShrink: 0, minWidth: 0 }}>
          {renderDraftOptions({
            cwd: snapshot.cwd,
            model: resolved.model,
            thinkingLevel: resolved.thinkingLevel,
            backend: resolved.backend,
            toolPreset: resolved.toolPreset,
            permissionMode: resolved.permissionMode,
            detach: resolved.detach,
            onPick: commitOptions,
          })}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => service?.openFullPage()}
          title={t("pad.options") + " · " + t("pad.home")}
          style={{
            alignSelf: "flex-start", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis",
            whiteSpace: "nowrap", background: "none", border: "none", padding: 0, cursor: "pointer",
            color: "var(--text-muted, #777)", fontSize: 10.5, fontFamily: "inherit", textAlign: "left",
          }}
        >
          {optionText || t("pad.optionsHint")}
        </button>
      )}
      </div>
    </div>
  );
}
