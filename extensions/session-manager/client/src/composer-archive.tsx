/**
 * ComposerArchiveButton — composerTools slot entry (control row under the input; mobile: the
 * "+" panel bottom action area, same registration).
 *
 * Click semantics (unified with the sidebar's 📦 ArchiveMenu, 2026-12-21):
 *   - pending entry         → click cancels it (the only non-menu action: it is the toggle);
 *   - everything else       → open the shared archive options menu on this session:
 *       idle pi               → resolved / unresolved / direct archive / delete;
 *       running pi            → the three archive items only (no delete), where tags apply
 *                               immediately and the archive becomes a pending archive;
 *       external-source row   → its remove / true-archive menu.
 *   Desktop right click opens the same menu.
 *
 * Slot extra carries data only (sessionId/cwd/streaming); every action goes through the
 * extension's own store helpers, its own API and host client services.
 */
import { useEffect, useRef, useState } from "react";
import { t } from "./host-shim";
import { SIc, ensureReadability } from "./helpers";
import { beginOptimisticRemoval, hideExtSession, store, useStore } from "./store";
import { showToast } from "./toast";
import { composerArchiveAction, isRunningId } from "./composer-archive.pure";
import { noteChatSession } from "./chat-session-binding";
import {
  cancelPending, canonicalId, resetViewIfArchived, usePendingArchive,
} from "./pending-archive-state";

/** Lazy archive-menu chunk (same split as the sidebar's row trigger: the popover stays out of
 *  the main bundle until the user asks for it). */
const archiveChunk = () => import("./archive-menu");
function openMenu(sessionId: string, trigger: HTMLElement | null, running: boolean): void {
  // Capture the geometry synchronously: on phones the "+" panel (and the trigger with it)
  // can unmount as soon as the click lands; a later zero rect would park the popover in
  // the top-left corner (the lazy chunk resolves after the click).
  const rect = trigger ? trigger.getBoundingClientRect() : null;
  void archiveChunk()
    .then((m) => m.openArchiveMenuAt(sessionId, rect, { running }))
    .catch(() => { /* chunk load failed */ });
}

interface SlotProps {
  sessionId?: string | null;
  cwd?: string | null;
  streaming?: boolean;
  isMobile?: boolean;
  [key: string]: unknown;
}

function rowOf(bare: string): Record<string, unknown> | undefined {
  const lists = [store.sessions ?? [], store.archived ?? []] as Array<Array<Record<string, unknown>>>;
  for (const list of lists) {
    const hit = list.find((r) => canonicalId(String(r.id ?? "")) === bare);
    if (hit) return hit;
  }
  return undefined;
}

export function ComposerArchiveButton(props: SlotProps) {
  useStore();
  const pendingState = usePendingArchive();
  const [busy, setBusy] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  const rawId = typeof props.sessionId === "string" ? props.sessionId : "";
  const bare = canonicalId(rawId);
  // Publish the visible session so long-lived popovers (archive menu) can close when the
  // user switches sessions — see chat-session-binding.ts for the incident this prevents.
  // Must stay above the early return: hooks cannot be skipped on a later render
  // (React #310 "Rendered more hooks than during the previous render").
  useEffect(() => { if (bare) noteChatSession(bare); }, [bare]);
  if (!rawId) return null;
  const row = rowOf(bare);
  // pi ids may carry a "pi:" prefix (still a pi session); only other ":"-ids are external.
  const isExt = (rawId.includes(":") && !rawId.startsWith("pi:"))
    || (typeof row?.agent === "string" && row.agent !== "pi");
  const rowId = typeof row?.id === "string" ? row.id : rawId;
  const running = props.streaming === true || isRunningId(store.running, rawId);
  const pending = pendingState.items.some((i) => i.sessionId === bare);
  const action = composerArchiveAction({ pending, running, kind: isExt ? "ext" : "pi" });
  const title = isExt
    ? t("sm.composerArchiveExt")
    : pending
      ? t("sm.composerArchivePending")
      : t("sm.composerArchive");

  /** Right click on an external row whose row is gone from the store: remove it directly. */
  const removeExtRow = async (): Promise<void> => {
    const liveRow = rowOf(bare);
    const rollback = beginOptimisticRemoval([{
      id: rowId,
      bucket: "live" as const,
      ...(liveRow ? { row: liveRow, to: "archived" as const } : {}),
    }]);
    const r = await hideExtSession(rowId, true);
    if (!r.ok) {
      rollback();
      showToast(r.error ? `${t("sm.archiveFailed")}：${r.error}` : t("sm.archiveFailed"), { tone: "error" });
      return;
    }
    resetViewIfArchived(bare, typeof liveRow?.cwd === "string" ? liveRow.cwd : props.cwd ?? undefined);
  };

  const onClick = async () => {
    if (busy) return;
    if (action === "cancel") {
      setBusy(true);
      try {
        const r = await cancelPending(bare);
        // "ok": the button flipping out of its pending state is the feedback — no toast
        // (the server event stays silent client-side too). "gone": already settled
        // elsewhere → the store already dropped it, stay quiet. Only a failure talks.
        if (r === "error") showToast(t("sm.archiveFailed"), { tone: "error" });
      } finally { setBusy(false); }
      return;
    }
    openMenu(rowId, btnRef.current, running);
  };

  return (
    <button
      ref={btnRef}
      type="button"
      data-sm-composer-archive="1"
      data-pending={pending ? "1" : "0"}
      onClick={() => void onClick()}
      onContextMenu={(e) => {
        e.preventDefault();
        if (row || !isExt) openMenu(rowId, btnRef.current, running);
        else void removeExtRow();
      }}
      title={title}
      aria-label={title}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
        width: 24, height: 28, padding: 0,
        background: pending ? "color-mix(in srgb, var(--accent) 16%, transparent)" : "none",
        border: "none", borderRadius: 9,
        color: pending ? ensureReadability("var(--accent)") : "var(--text-muted)",
        cursor: busy ? "default" : "pointer",
        opacity: busy ? 0.55 : 1,
        transition: "background 0.12s, color 0.12s",
      }}
      onMouseEnter={(e) => {
        if (busy) return;
        e.currentTarget.style.background = pending
          ? "color-mix(in srgb, var(--accent) 24%, transparent)"
          : "var(--bg-hover)";
        e.currentTarget.style.color = "var(--text)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = pending ? "color-mix(in srgb, var(--accent) 16%, transparent)" : "none";
        e.currentTarget.style.color = pending ? ensureReadability("var(--accent)") : "var(--text-muted)";
      }}
    >
      <SIc name={pending ? "clock" : "archive"} size={15} />
    </button>
  );
}
