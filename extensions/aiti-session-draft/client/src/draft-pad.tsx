/**
 * The editor itself: text + pasted/dropped screenshots, rendered once for the float
 * and the docked faces (the host draft is the single source of truth; this component
 * never keeps a second long-lived copy).
 */
import { useRef, useState } from "react";
import type { CSSProperties, ClipboardEvent, DragEvent } from "react";
import { t } from "./host-shim";
import { hostDraft, useHostDraft } from "./host-draft";
import type { DraftImage } from "./types";

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalInput(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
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

/** Next 5-minute mark, so the native picker starts somewhere useful. */
function defaultDelayedAt(): number {
  const step = 5 * 60 * 1000;
  return Math.ceil((Date.now() + step) / step) * step;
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
  service.write({ images: [...current.images, ...images].slice(0, MAX_IMAGES), rev: current.rev });
}

function removeImage(index: number): void {
  const service = hostDraft();
  const current = service?.get();
  if (!service || !current) return;
  service.write({ images: current.images.filter((_, i) => i !== index), rev: current.rev });
}

export function DraftPad({ compact = false }: { compact?: boolean }) {
  const snapshot = useHostDraft();
  const service = hostDraft();
  const caps = service?.capabilities?.() ?? { openFullPage: false, sendAndSwitch: false, sendInBackground: false };
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [delayedAt, setDelayedAt] = useState<number | null>(null);
  const [sent, setSent] = useState<{ ok: boolean; sessionId?: string; scheduledAt?: number; error?: string } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const text = snapshot?.text ?? "";
  const images = snapshot?.images ?? [];
  const hasContent = Boolean(text.trim()) || images.length > 0;
  const runSend = async (mode: "stay" | "switch"): Promise<void> => {
    if (!service || !hasContent) return;
    if (mode === "switch") { service.sendAndSwitch(); return; }
    if (commandLike) return;
    setBusy(true);
    try {
      const result = await service.sendInBackground({ delayedAt });
      setSent(result);
      // A scheduled send consumed the time: the next draft starts unscheduled.
      if (result.ok && result.scheduledAt) setDelayedAt(null);
    } finally { setBusy(false); }
  };
  const target = snapshot?.cwd ?? "";
  const commandLike = /^\s*[/!]/.test(text);
  const model = snapshot?.choices?.model;
  const reasoning = snapshot?.choices?.thinkingLevel;
  // Bottom line: what will apply to the new session. Read-only here; a click opens
  // the full page where every option can be changed.
  const optionText = [
    model ? t("pad.optModel", { value: `${model.provider}/${model.modelId}` }) : null,
    reasoning ? t("pad.optReasoning", { value: reasoning }) : null,
    snapshot?.backend ? t("pad.optBackend", { value: snapshot.backend }) : null,
    snapshot?.toolPreset ? t("pad.optTools", { value: snapshot.toolPreset }) : null,
    snapshot?.permissionMode ? t("pad.optPermission", { value: snapshot.permissionMode }) : null,
  ].filter(Boolean).join(" · ");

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
      {target ? (
        <button
          type="button"
          onClick={() => service?.openFullPage()}
          title={t("pad.target") + " · " + t("pad.fullPage")}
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
                style={{ width: 42, height: 42, objectFit: "cover", borderRadius: 5, border: "1px solid var(--border, #e0e0e0)" }}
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

      <textarea
        ref={textareaRef}
        data-chat-input="1"
        value={text}
        placeholder={snapshot ? t("pad.pasteHint") : t("pad.empty")}
        onChange={(event) => {
          if (!snapshot) return;
          if (sent) setSent(null);
          service?.write({ text: event.target.value, rev: snapshot.rev });
        }}
        onPaste={onPaste}
        onKeyDown={(event) => {
          if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return;
          event.preventDefault();
          void runSend(event.shiftKey ? "switch" : "stay");
        }}
        style={{
          flex: 1, minHeight: compact ? 64 : 96, resize: "none", padding: "7px 8px",
          borderRadius: 7, border: "1px solid var(--border, #ddd)", background: "var(--bg, #fff)",
          color: "var(--text, #222)", fontSize: 12.5, lineHeight: 1.45, fontFamily: "inherit",
          outline: "none", boxSizing: "border-box",
        }}
      />
      {/* Composer-surface marker for aiti-ai-input: its suggestion bar and ghost text
          anchor to the focused [data-chat-input] inside the nearest surface. */}
      <div data-ac-bar="1" style={{ display: "none", width: "100%" }} />

      <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => setDelayedAt((current) => current === null ? defaultDelayedAt() : null)}
          title={t("pad.delay")}
          aria-pressed={delayedAt !== null}
          style={{
            ...btn(false),
            color: delayedAt !== null ? "var(--accent, #2563eb)" : "var(--text-muted, #777)",
            borderColor: delayedAt !== null ? "var(--accent, #2563eb)" : "var(--border, #e0e0e0)",
          }}
        >
          ⏰ {delayedAt !== null ? formatTarget(delayedAt) : t("pad.delay")}
        </button>
        {delayedAt !== null ? (
          <>
            <input
              type="datetime-local"
              aria-label={t("pad.delay")}
              value={toLocalInput(delayedAt)}
              onChange={(event) => { const next = fromLocalInput(event.target.value); if (next !== null) setDelayedAt(next); }}
              style={{ fontSize: 11, padding: "2px 4px", borderRadius: 5, border: "1px solid var(--border, #e0e0e0)", background: "var(--bg, #fff)", color: "var(--text, #222)", fontFamily: "inherit" }}
            />
            <button type="button" onClick={() => setDelayedAt(null)} aria-label={t("pad.delayClear")} title={t("pad.delayClear")} style={btn(false)}>✕</button>
          </>
        ) : null}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 3, flexShrink: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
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
          {t("pad.fullPage")}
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
        <button type="button" style={btn(!caps.sendAndSwitch || busy || !hasContent || delayedAt !== null)} disabled={!caps.sendAndSwitch || busy || !hasContent || delayedAt !== null} title={delayedAt !== null ? t("pad.delayNoSwitch") : undefined} onClick={() => { void runSend("switch"); }}>
          {t("pad.sendSwitch")}
        </button>
      </div>
      <button
        type="button"
        onClick={() => service?.openFullPage()}
        title={t("pad.options") + " · " + t("pad.fullPage")}
        style={{
          alignSelf: "flex-start", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis",
          whiteSpace: "nowrap", background: "none", border: "none", padding: 0, cursor: "pointer",
          color: "var(--text-muted, #777)", fontSize: 10.5, fontFamily: "inherit", textAlign: "left",
        }}
      >
        {optionText || t("pad.optionsHint")}
      </button>
      </div>
    </div>
  );
}
