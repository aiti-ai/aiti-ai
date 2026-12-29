"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { getHostConfirm, settleHostConfirm, subscribeHostConfirm, type HostConfirmRequest } from "@/lib/host-confirm";
import { registerModalEscapeHandler } from "@/lib/modal-keyboard-nav";

/**
 * The host's single in-page confirm dialog, mounted once at the app root.
 * `hostConfirm()` in `lib/host-confirm.ts` feeds it through a module store.
 */
export function HostConfirmDialog() {
  const { t } = useI18n();
  const [pending, setPending] = useState<HostConfirmRequest | null>(getHostConfirm);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => subscribeHostConfirm(() => setPending(getHostConfirm())), []);

  const open = pending !== null;
  useEffect(() => {
    if (!open) return;
    // Escape closes only this dialog: capture phase + stop, above any panel below.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      settleHostConfirm(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    const panel = panelRef.current;
    const unregister = panel ? registerModalEscapeHandler(panel, () => settleHostConfirm(false)) : () => {};
    // Container initial focus: navigation keys enter the controls; a stray Enter
    // never confirms a destructive action by accident.
    const focusId = window.setTimeout(() => {
      panelRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => {
      unregister();
      document.removeEventListener("keydown", onKeyDown, true);
      window.clearTimeout(focusId);
    };
  }, [open]);

  if (!pending) return null;

  const confirmLabel = pending.confirmText ?? t("common.confirm");
  const cancelLabel = pending.cancelText ?? t("common.cancel");
  const title = pending.title ?? t("common.confirmTitle");

  return (
    <div
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) settleHostConfirm(false);
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
        background: "rgba(0, 0, 0, 0.4)",
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="host-confirm-title"
        aria-describedby="host-confirm-message"
        tabIndex={-1}
        style={{
          width: "min(420px, 100%)",
          background: "var(--bg-panel)",
          border: "1px solid var(--border)",
          borderRadius: 12,
          boxShadow: "0 20px 60px rgba(0, 0, 0, 0.35)",
          padding: "16px 18px",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 700, color: "var(--text)" }}>
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke={pending.danger ? "var(--danger)" : "var(--accent)"}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ flexShrink: 0 }}
          >
            {pending.danger ? (
              <>
                <path d="M12 3 22 20H2Z" />
                <line x1="12" y1="9.5" x2="12" y2="14" />
                <line x1="12" y1="16.8" x2="12" y2="16.9" />
              </>
            ) : (
              <>
                <circle cx="12" cy="12" r="9" />
                <path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.4" />
                <line x1="12" y1="16.8" x2="12" y2="16.9" />
              </>
            )}
          </svg>
          <span id="host-confirm-title" style={{ flex: 1, minWidth: 0 }}>{title}</span>
        </div>
        <div
          id="host-confirm-message"
          style={{ fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}
        >
          {pending.message}
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button
            type="button"
            onClick={() => settleHostConfirm(false)}
            style={{
              padding: "6px 14px",
              fontSize: 12,
              borderRadius: 8,
              border: "1px solid var(--border)",
              background: "transparent",
              color: "var(--text-muted)",
              cursor: "pointer",
            }}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            data-host-confirm-primary=""
            onClick={() => settleHostConfirm(true)}
            style={{
              padding: "6px 14px",
              fontSize: 12,
              fontWeight: 600,
              borderRadius: 8,
              border: "none",
              background: pending.danger ? "var(--danger)" : "var(--accent)",
              color: "#fff",
              cursor: "pointer",
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
