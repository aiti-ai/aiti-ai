"use client";

import { useSyncExternalStore, useState } from "react";
import { getToasts, subscribeToasts, dismissToast, pauseToast, resumeToast, type HostToastItem, type HostToastTone } from "@/lib/pi-web-toast-store";
import { useI18n } from "@/hooks/useI18n";

/**
 * Host-level toast rendering (top-right queue, non-modal, auto-dismiss).
 * Consumers = the host itself plus messages shown by extensions via the
 * `pi-web.toast` service. Two layouts:
 *   - plain text (legacy): one line with a generic ℹ glyph — what simple
 *     `show(text, { ms })` callers have always got;
 *   - structured (`detail`/`note`/`tone` set): a tone icon, the status line,
 *     the session name on its own line, an optional muted note, and a
 *     countdown bar along the bottom. Hovering or focusing a toast pauses
 *     its countdown (store-side) and freezes the bar with it.
 * Supports multiple concurrent toasts (each timed independently); each can
 * be dismissed manually with the ✕ button.
 */

/** The card follows the theme now, so the tones are the theme's status tokens. */
const TONE_COLOR: Record<HostToastTone, string> = {
  success: "var(--ok)",
  error: "var(--danger)",
  warn: "var(--warn)",
  info: "var(--accent)",
};

function ToneIcon({ tone }: { tone: HostToastTone }) {
  const color = "currentColor";
  if (tone === "success") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }}>
        <circle cx="8" cy="8" r="7" fill="none" stroke={color} strokeWidth="1.4" />
        <path d="M4.8 8.2l2.2 2.2 4.2-4.6" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (tone === "error") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }}>
        <circle cx="8" cy="8" r="7" fill="none" stroke={color} strokeWidth="1.4" />
        <path d="M8 4.4v4.4" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="8" cy="11.4" r="0.9" fill={color} />
      </svg>
    );
  }
  if (tone === "warn") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }}>
        <path d="M8 1.9 14.9 14H1.1z" fill="none" stroke={color} strokeWidth="1.3" strokeLinejoin="round" />
        <path d="M8 6v3.6" stroke={color} strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="8" cy="11.7" r="0.9" fill={color} />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }}>
      <circle cx="8" cy="8" r="7" fill="none" stroke={color} strokeWidth="1.4" />
      <path d="M8 7.2v4" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="8" cy="4.6" r="0.9" fill={color} />
    </svg>
  );
}

function HostToastCard({ toast, closeLabel }: { toast: HostToastItem; closeLabel: string }) {
  // Hover/focus pauses the store's countdown and freezes the bar where it
  // stands; resuming restarts the timer in full, so the bar remounts (its
  // `resumes` key) and animates from full again — the two stay in sync.
  const [paused, setPaused] = useState(false);
  const [resumes, setResumes] = useState(0);
  const pause = () => { setPaused(true); pauseToast(toast.id); };
  const resume = () => { setPaused(false); setResumes((n) => n + 1); resumeToast(toast.id); };

  if (!toast.structured) {
    return (
      <div className="host-toast" role="status">
        <span className="host-toast-glyph" aria-hidden="true">ℹ</span>
        <span className="host-toast-body">{toast.text}</span>
        <button
          type="button"
          aria-label={closeLabel}
          title={closeLabel}
          className="host-toast-close"
          onClick={() => dismissToast(toast.id)}
        >✕</button>
      </div>
    );
  }

  const tone: HostToastTone = toast.tone ?? "info";
  return (
    <div
      className="host-toast host-toast-structured"
      role="status"
      onPointerEnter={(e) => { if (e.pointerType === "mouse") pause(); }}
      onPointerLeave={resume}
      onFocus={pause}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) resume(); }}
    >
      <span className="host-toast-icon" style={{ color: TONE_COLOR[tone] }}><ToneIcon tone={tone} /></span>
      <span className="host-toast-body">
        <span className="host-toast-message" dir="auto" style={{ color: tone === "info" ? undefined : TONE_COLOR[tone] }}>{toast.text}</span>
        {toast.detail !== undefined && <span className="host-toast-detail" dir="auto" title={toast.detail}>{toast.detail}</span>}
        {toast.note !== undefined && <span className="host-toast-note" dir="auto">{toast.note}</span>}
      </span>
      {toast.actions !== undefined && toast.actions.length > 0 && (
        <span className="host-toast-actions">
          {toast.actions.map((action) => (
            <button
              key={action.id}
              type="button"
              className="host-toast-action"
              onClick={() => { dismissToast(toast.id); action.onClick(); }}
            >{action.label}</button>
          ))}
        </span>
      )}
      <button
        type="button"
        aria-label={closeLabel}
        title={closeLabel}
        className="host-toast-close"
        onClick={() => dismissToast(toast.id)}
      >✕</button>
      {toast.ms > 0 && (
        <span
          key={resumes}
          className={`host-toast-progress${paused ? " is-paused" : ""}`}
          style={{ animationDuration: `${toast.ms}ms`, color: TONE_COLOR[tone] }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function HostToastHost() {
  const toasts = useSyncExternalStore(subscribeToasts, getToasts, getToasts);
  const { t } = useI18n();
  if (toasts.length === 0) return null;
  return (
    <div className="host-toast-stack">
      {toasts.map((toast) => (
        <HostToastCard key={toast.id} toast={toast} closeLabel={t("common.close")} />
      ))}
    </div>
  );
}
