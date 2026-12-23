"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AlertIcon, CheckIcon, CloseIcon, DotOutlineIcon } from "./SidebarIcons.tsx";

/**
 * The session sidebar's toast: a tone icon, the status line and the session
 * name on its own line ("✓ Archived / Very long session name…") with Undo
 * and View, or a failed save in red. One at a time; a new one (a new `id`)
 * replaces the last. It sits at the bottom of the sidebar, inside it (the
 * sidebar root is `position: relative`), not portaled: it belongs to the
 * sidebar and closes with the mobile drawer.
 */

export type SidebarToastTone = "success" | "error" | "info";

export interface SidebarToastAction {
  id: string;
  label: string;
  onClick: () => void;
}

export interface SidebarToastData {
  id: number;
  /** The status line: what happened ("Archived", "Couldn't save"). */
  message: string;
  /**
   * The second line: a session name, an error's cause, a fork's full title —
   * cut with an ellipsis when too long (`tail` stays in view after it).
   */
  detail?: string;
  /**
   * Text after `detail` that stays in view when the line is too long: only
   * the detail is cut (a fork's name before its suffix, the name then
   * " · 3f9a").
   */
  tail?: string;
  /** Picks the icon and the status color: a green check, a red alert, a plain dot. */
  tone?: SidebarToastTone;
  actions: SidebarToastAction[];
  /** Stays until answered or dismissed: a question (an upload's Replace or Skip), not a notice. */
  sticky?: boolean;
}

export interface SidebarToastProps {
  toast: SidebarToastData | null;
  onDismiss: () => void;
  /** The × button's accessible name. */
  dismissLabel: string;
  /** How long the toast stays while nobody points at or focuses it. Defaults by tone (errors linger longer). */
  durationMs?: number;
  /** Where it sits: the sessions' bottom by default; the files panel's own (`sidebar-files-toast-region`). */
  regionClassName?: string;
}

/** Long enough to read the message and reach Undo; hovering or focusing it pauses the countdown. */
const DEFAULT_TOAST_DURATION_MS = 15_000;
/** A failure needs more time to read (and its cause is on the second line). */
const ERROR_TOAST_DURATION_MS = 20_000;

const TONE_ICON: Record<NonNullable<SidebarToastData["tone"]>, ReactNode> = {
  success: <CheckIcon size={14} />,
  error: <AlertIcon size={14} />,
  info: <DotOutlineIcon size={14} />,
};

interface ToastCardProps {
  toast: SidebarToastData;
  dismissLabel: string;
  durationMs: number;
  onDismissRef: { readonly current: () => void };
}

/**
 * One toast. Keyed by its id, so a new toast is a new element: its entrance
 * animation and its timer start once, and a re-render of the same toast
 * restarts neither.
 */
function SidebarToastCard({ toast, dismissLabel, durationMs, onDismissRef }: ToastCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  // Resuming restarts the timer in full; the countdown bar remounts (this
  // counter is its key) so its animation restarts with the timer.
  const [resumes, setResumes] = useState(0);

  // A toast that replaces another under a still mouse gets no pointerenter
  // until the mouse moves; it is hovered all the same. (A touch screen keeps
  // `:hover` on whatever was tapped last, so it does not count there.)
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (card && window.matchMedia?.("(hover: hover)").matches && card.matches(":hover")) setHovered(true);
  }, []);

  // The countdown starts over whenever the pointer or focus leaves.
  useEffect(() => {
    if (paused || toast.sticky) return;
    const timer = window.setTimeout(() => onDismissRef.current(), durationMs);
    return () => window.clearTimeout(timer);
  }, [paused, toast.sticky, durationMs, onDismissRef]);

  const hasDetail = toast.detail !== undefined || toast.tail !== undefined;
  const tone = toast.tone ?? "info";

  return (
    <div
      ref={cardRef}
      className={`sidebar-toast is-${tone}`}
      // Only a mouse pauses it: a tap would leave it "hovered" until the next
      // tap elsewhere, and the toast would never go.
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <span className="sidebar-toast-tone" aria-hidden="true">{TONE_ICON[tone]}</span>
      <span className="sidebar-toast-body">
        <span className="sidebar-toast-message" dir="auto" title={toast.message}>{toast.message}</span>
        {hasDetail && (
          <span className="sidebar-toast-detail has-tail" title={(toast.detail ?? "") + (toast.tail ?? "")}>
            <span className="sidebar-toast-detail-name" dir="auto">{toast.detail ?? ""}</span>
            {toast.tail !== undefined && <span className="sidebar-toast-detail-tail">{toast.tail}</span>}
          </span>
        )}
      </span>
      {/* The buttons stay together on the right: two-row toasts center them
          against the status line, and a files toast's wrapped message puts
          them below it as a group. */}
      <span className="sidebar-toast-buttons">
        {toast.actions.map((action) => (
          <button
            key={action.id}
            type="button"
            className="sidebar-toast-action"
            onClick={() => {
              // Dismissed first, so a toast the action shows itself (Undo
              // failed) replaces this one instead of being dismissed with it.
              onDismissRef.current();
              action.onClick();
            }}
          >
            {action.label}
          </button>
        ))}
        <button
          type="button"
          className="sidebar-toast-dismiss"
          aria-label={dismissLabel}
          title={dismissLabel}
          onClick={() => onDismissRef.current()}
        >
          <CloseIcon size={12} />
        </button>
      </span>
      {!toast.sticky && (
        <span
          key={resumes}
          className={`sidebar-toast-progress${paused ? " is-paused" : ""}`}
          style={{ animationDuration: `${durationMs}ms` }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function SidebarToast({ toast, onDismiss, dismissLabel, durationMs, regionClassName = "sidebar-toast-region" }: SidebarToastProps): ReactNode {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const effectiveDuration = durationMs ?? (toast?.tone === "error" ? ERROR_TOAST_DURATION_MS : DEFAULT_TOAST_DURATION_MS);

  // The live region stays on the page while empty, so a screen reader is
  // already watching it when a toast appears in it.
  return (
    <div className={regionClassName} role="status" aria-live="polite">
      {toast ? (
        <SidebarToastCard
          key={toast.id}
          toast={toast}
          dismissLabel={dismissLabel}
          durationMs={effectiveDuration}
          onDismissRef={onDismissRef}
        />
      ) : null}
    </div>
  );
}
