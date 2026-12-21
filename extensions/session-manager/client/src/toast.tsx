/**
 * toast — lightweight non-modal notice (ToastHost + showToast).
 *
 * For "the operation degraded but the user must know why" moments (bridge busy,
 * auto-naming unavailable): a card floats at the top right and dismisses itself,
 * without interrupting the flow (unlike confirm-dialog's modal).
 *
 * Structured since 2026-12-22: showToast's second argument takes an opts object
 * (detail/note/tone/ms). A structured toast renders as a status line plus the
 * session name on its own line plus an optional muted note, with a success/error
 * icon and a countdown bar along the bottom (hovering pauses it); plain-text
 * legacy calls keep the one-line 3s behavior.
 *
 * Module-level state + resident host (same as confirm-dialog / tag-popover): any
 * component calls showToast; ToastHost mounts once in entry.tsx dialogs slot. A
 * new toast replaces the old one; timeouts are guarded by id so a later toast is
 * never cleared early.
 */
import { useEffect, useState, type CSSProperties } from "react";
import { getCtx } from "./host-shim";

export type ToastTone = "success" | "error" | "info";

export interface ToastOptions {
  /** Auto-dismiss delay in ms; 0 keeps it until dismissed via ✕. */
  ms?: number;
  /** Second line: the session name (or the cause), cut with an ellipsis when too long. */
  detail?: string;
  /** Optional third line: a muted aside (grace-period note, skipped count). */
  note?: string;
  /** Picks the icon and the status color. */
  tone?: ToastTone;
}

interface ToastEntry {
  id: number;
  text: string;
  ms: number;
  detail?: string;
  note?: string;
  tone?: ToastTone;
}

const toastState = {
  current: null as null | ToastEntry,
  subs: new Set<() => void>(),
};
function notify() { for (const l of toastState.subs) l(); }

let toastSeq = 0;
let hideTimer: ReturnType<typeof setTimeout> | null = null;

/** Plain-text toasts keep the old 3s; structured ones stay long enough to read (errors longer). */
const PLAIN_DEFAULT_MS = 3000;
const STRUCTURED_DEFAULT_MS = 15000;
const STRUCTURED_ERROR_MS = 20000;

function clearHideTimer() {
  if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null; }
}

/**
 * Show a non-modal notice (top right). The second argument is backward
 * compatible: a number = the duration in ms; an object = a structured
 * { ms?, detail?, note?, tone? } toast.
 * Prefers the host's unified `pi-web.toast` service (one renderer, extensions
 * coexist without stacking); an old host without it falls back to the local
 * ToastHost (fallback, still usable).
 */
export function showToast(text: string, opts?: number | ToastOptions): void {
  const o = typeof opts === "number" ? { ms: opts } : opts;
  const structured = o?.detail !== undefined || o?.note !== undefined || !!o?.tone;
  const ms = o?.ms ?? (structured ? (o?.tone === "error" ? STRUCTURED_ERROR_MS : STRUCTURED_DEFAULT_MS) : PLAIN_DEFAULT_MS);
  const host = ((getCtx() as { getExtService?: (key: string) => unknown } | null)?.getExtService?.("pi-web.toast")) as
    { show?: (t: string, o?: ToastOptions) => unknown } | undefined;
  if (host?.show) {
    try { host.show(text, { ...(o ?? {}), ms }); return; } catch { /* fall back to local */ }
  }
  toastSeq += 1;
  toastState.current = { id: toastSeq, text, ms, detail: o?.detail, note: o?.note, tone: o?.tone };
  notify();
  clearHideTimer();
  if (ms > 0) {
    hideTimer = setTimeout(() => {
      if (toastState.current?.id === toastSeq) { toastState.current = null; notify(); }
    }, ms);
  }
}

/** Hover/focus pauses the countdown (full restart on resume, same as the host's toasts). */
function pauseToast() { clearHideTimer(); }
function resumeToast(id: number, ms: number) {
  if (toastState.current?.id !== id || ms <= 0) return;
  clearHideTimer();
  hideTimer = setTimeout(() => {
    if (toastState.current?.id === id) { toastState.current = null; notify(); }
  }, ms);
}

/** The tone icon (inline SVG, currentColor — the wrapper span decides the color). */
function ToneIcon({ tone }: { tone: ToastTone }) {
  if (tone === "success") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M4.8 8.2l2.2 2.2 4.2-4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (tone === "error") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M8 4.4v4.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="8" cy="11.4" r="0.9" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 7.2v4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="8" cy="4.6" r="0.9" fill="currentColor" />
    </svg>
  );
}

const TONE_COLOR: Record<ToastTone, string> = {
  success: "#4ade80",
  error: "#f87171",
  info: "#93c5fd",
};

/** Countdown-bar keyframes, injected once (inline styles cannot declare @keyframes). */
let progressStyleInjected = false;
function ensureProgressStyle() {
  if (progressStyleInjected || typeof document === "undefined") return;
  progressStyleInjected = true;
  const style = document.createElement("style");
  style.textContent = [
    "@keyframes sm-toast-countdown { from { transform: scaleX(1); } to { transform: scaleX(0); } }",
    "@media (prefers-reduced-motion: reduce) { .sm-toast-progress { display: none; } }",
  ].join("\n");
  document.head.appendChild(style);
}

export function ToastHost() {
  const [cur, setCur] = useState(toastState.current);
  const [paused, setPaused] = useState(false);
  const [resumes, setResumes] = useState(0);
  useEffect(() => {
    const l = () => setCur(toastState.current);
    toastState.subs.add(l);
    return () => { toastState.subs.delete(l); };
  }, []);
  if (!cur) return null;
  const structured = cur.detail !== undefined || cur.note !== undefined || !!cur.tone;
  const tone = cur.tone ?? "info";
  const pause = () => { setPaused(true); pauseToast(); };
  const resume = () => { setPaused(false); setResumes((n) => n + 1); resumeToast(cur.id, cur.ms); };
  const baseStyle: CSSProperties = {
    position: "fixed", top: 14, right: 14, zIndex: 2147483700,
    display: "flex", gap: 8,
    maxWidth: "min(420px, calc(100vw - 28px))",
    background: "rgba(24,24,27,0.95)", border: "1px solid rgba(255,255,255,0.14)",
    borderRadius: 10, boxShadow: "0 10px 32px rgba(0,0,0,0.4)",
    padding: structured ? "10px 12px 12px" : "9px 12px", fontSize: 12, color: "rgba(255,255,255,0.95)",
    lineHeight: 1.45, cursor: "default", overflow: "hidden",
  };
  const close = (
    <button
      aria-label="close"
      title="关闭"
      onClick={(e) => { e.stopPropagation(); clearHideTimer(); toastState.current = null; notify(); }}
      style={{
        background: "none", border: "none", color: "rgba(255,255,255,0.6)",
        cursor: "pointer", fontSize: 13, lineHeight: 1, padding: "2px 4px", flexShrink: 0,
      }}
    >✕</button>
  );
  if (!structured) {
    return (
      <div
        role="status"
        style={{ ...baseStyle, alignItems: "center" }}
        onClick={(e) => e.stopPropagation()}
      >
        <span style={{ fontSize: 13, flexShrink: 0 }}>ℹ</span>
        <span style={{ minWidth: 0 }}>{cur.text}</span>
        {close}
      </div>
    );
  }
  ensureProgressStyle();
  return (
    <div
      role="status"
      style={{ ...baseStyle, alignItems: "flex-start" }}
      onClick={(e) => e.stopPropagation()}
      onPointerEnter={(e) => { if (e.pointerType === "mouse") pause(); }}
      onPointerLeave={resume}
    >
      <span style={{ color: TONE_COLOR[tone], display: "flex", flexShrink: 0, marginTop: 1 }}><ToneIcon tone={tone} /></span>
      <span style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 1, flex: 1 }}>
        <span dir="auto" style={{ fontWeight: 600, color: tone === "info" ? undefined : TONE_COLOR[tone] }}>{cur.text}</span>
        {cur.detail !== undefined && (
          <span dir="auto" title={cur.detail} style={{ color: "rgba(255,255,255,0.72)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cur.detail}</span>
        )}
        {cur.note !== undefined && (
          <span style={{ color: "rgba(255,255,255,0.55)", fontSize: 11, lineHeight: 1.4 }}>{cur.note}</span>
        )}
      </span>
      {close}
      {cur.ms > 0 && (
        <span
          key={resumes}
          className={`sm-toast-progress${paused ? " sm-toast-progress-paused" : ""}`}
          style={{
            position: "absolute", right: 0, bottom: 0, left: 0, height: 2,
            background: TONE_COLOR[tone], opacity: 0.45, transformOrigin: "left",
            animation: `sm-toast-countdown ${cur.ms}ms linear forwards`,
            animationPlayState: paused ? "paused" : "running",
          }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
