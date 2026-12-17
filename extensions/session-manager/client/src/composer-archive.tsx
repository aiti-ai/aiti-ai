/**
 * ComposerArchiveButton — composerTools slot entry (control row under the input; mobile: the
 * "+" panel bottom action area, same registration).
 *
 * Semantics (mirrors the session-manager sidebar archive):
 *   - idle pi session        → archive now (one light confirmation, then the same pipeline the
 *                              sidebar's "archive directly" item uses);
 *   - running pi session     → confirm, then arm a pending archive (server archives it 3 minutes
 *                              after the run finishes normally; errors/stops cancel it automatically);
 *   - pending entry          → click cancels it;
 *   - external-source row    → open the sidebar's archive menu (no pending: the run is outside
 *                              this process, so there is no terminal event to watch);
 *   - desktop right click    → the full archive menu (resolved/unresolved/delete...).
 *
 * Slot extra carries data only (sessionId/cwd/streaming); every action goes through the
 * extension's own store helpers, its own API and host client services.
 */
import { useRef, useState } from "react";
import { getFeatures, t } from "./host-shim";
import { SIc, ensureReadability } from "./helpers";
import {
  archiveSessions, beginOptimisticRemoval, collectSubtreeIds, hideExtSession, store, useStore,
} from "./store";
import { showConfirm } from "./confirm-dialog";
import { showToast } from "./toast";
import { composerArchiveAction, isRunningId, type ComposerArchiveKind } from "./composer-archive.pure";
import {
  armPending, cancelPending, canonicalId, resetViewIfArchived, usePendingArchive,
} from "./pending-archive-state";

/** Lazy archive-menu chunk (same split as the sidebar's row trigger: the popover stays out of
 *  the main bundle until the user asks for it). */
const archiveChunk = () => import("./archive-menu");
function openMenu(sessionId: string, trigger: HTMLElement | null): void {
  void archiveChunk().then((m) => m.openArchiveMenuAt(sessionId, trigger)).catch(() => { /* chunk load failed */ });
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

/** Descendants that can go through the pi archive pipeline (fork / subagent chains, leaves
 *  first as returned by collectSubtreeIds). External-source children are removed through their
 *  own hide pipeline, so they are neither counted nor archived here; running children cannot be
 *  archived (the server guard would skip them) and are reported separately so the confirmation
 *  can say so instead of optimistically hiding a live row. */
function subtreeChildren(rootId: string): { archivable: string[]; running: number } {
  const archivable: string[] = [];
  let running = 0;
  for (const id of collectSubtreeIds(store.sessions ?? [], rootId)) {
    const child = rowOf(canonicalId(id));
    if (child && typeof child.agent === "string" && child.agent !== "pi") continue;
    if (isRunningId(store.running, id)) { running += 1; continue; }
    archivable.push(id);
  }
  return { archivable, running };
}

/** Grace minutes from the extman feature (string, fractions allowed) for the arm toast. */
function graceMinutes(): string {
  const raw = getFeatures()["behavior.pending-archive-grace"];
  const n = typeof raw === "string" ? Number(raw) : Number(raw ?? 3);
  if (!Number.isFinite(n) || n < 0) return "3";
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

export function ComposerArchiveButton(props: SlotProps) {
  useStore();
  const pendingState = usePendingArchive();
  const [busy, setBusy] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  const rawId = typeof props.sessionId === "string" ? props.sessionId : "";
  if (!rawId) return null;
  const bare = canonicalId(rawId);
  const row = rowOf(bare);
  // pi ids may carry a "pi:" prefix (still a pi session); only other ":"-ids are external.
  const isExt = (rawId.includes(":") && !rawId.startsWith("pi:"))
    || (typeof row?.agent === "string" && row.agent !== "pi");
  const kind: ComposerArchiveKind = isExt ? "ext" : "pi";
  const rowId = typeof row?.id === "string" ? row.id : rawId;
  const running = props.streaming === true || isRunningId(store.running, rawId);
  const pending = pendingState.items.some((i) => i.sessionId === bare);
  const action = composerArchiveAction({ pending, running, kind });
  const title = kind === "ext"
    ? t("sm.composerArchiveExt")
    : pending
      ? t("sm.composerArchivePending")
      : running
        ? t("sm.composerArm")
        : t("sm.composerArchive");

  /** Archive now through the sidebar's exact pipeline (optimistic removal + same error copy).
   *  `ids` may include the whole fork/subagent subtree; the main row is first. */
  const archiveNow = async (ids: string[]): Promise<void> => {
    const targets = [...new Set(ids.length ? ids : [rowId])];
    const snapshotOf = (id: string) => ([...(store.sessions ?? []), ...(store.archived ?? [])] as Array<Record<string, unknown>>)
      .find((r) => String(r.id) === String(id));
    // One rollback per row: a partially skipped batch must restore only the skipped rows.
    const rollbacks = new Map<string, () => void>();
    for (const id of targets) {
      const rowSnapshot = snapshotOf(id);
      rollbacks.set(id, beginOptimisticRemoval([{
        id,
        bucket: "live" as const,
        ...(rowSnapshot ? { row: rowSnapshot, to: "archived" as const } : {}),
      }]));
    }
    const r = await archiveSessions(targets);
    if (!r.ok) {
      for (const rollback of rollbacks.values()) rollback();
      showToast(r.skippedIds.length
        ? `${t("sm.archiveFailed")}：${t("sm.archiveSkipped", { count: r.skippedIds.length })}`
        : t("sm.archiveFailed"));
      return;
    }
    // The server may answer with another spelling of the same id ("pi:x" vs "x"): match on the
    // canonical id so a skipped row is never left optimistically hidden.
    const skipped = new Set(r.skippedIds.map((id) => canonicalId(id)));
    for (const [id, rollback] of [...rollbacks]) {
      if (!skipped.has(canonicalId(id))) continue;
      rollback();
      rollbacks.delete(id);
    }
    if (skipped.size) showToast(t("sm.archiveSkipped", { count: skipped.size }));
    // The archived session may be the one on screen: hand the view back to a fresh composer.
    // A skipped main row is still live, so keep the current view in that case.
    if (!skipped.has(canonicalId(rowId))) {
      const liveRow = rowOf(bare);
      resetViewIfArchived(bare, typeof liveRow?.cwd === "string" ? liveRow.cwd : props.cwd ?? undefined);
    }
  };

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
      showToast(r.error ? `${t("sm.archiveFailed")}：${r.error}` : t("sm.archiveFailed"));
      return;
    }
    resetViewIfArchived(bare, typeof liveRow?.cwd === "string" ? liveRow.cwd : props.cwd ?? undefined);
  };

  /** Arm after the user confirmed: server-side this never archives on its own. */
  const armNow = async (minutes: string, childIds: string[]): Promise<void> => {
    setBusy(true);
    try {
      const title = typeof row?.name === "string" && row.name
        ? row.name
        : typeof row?.firstMessage === "string" ? row.firstMessage.slice(0, 60) : undefined;
      const r = await armPending(bare, props.cwd ?? undefined, title, childIds);
      if (r.mode === "pending") {
        showToast(minutes === "3" ? t("sm.pendingArmed") : t("sm.pendingArmedGrace", { minutes }));
      } else {
        // Scheduler unavailable (old server): fall back to the sidebar menu.
        openMenu(rowId, btnRef.current);
      }
    } finally { setBusy(false); }
  };

  const onClick = async () => {
    if (busy) return;
    if (action === "cancel") {
      setBusy(true);
      try {
        const r = await cancelPending(bare);
        if (r === "ok") showToast(t("sm.pendingCancelledUser"));
        else if (r === "error") showToast(t("sm.archiveFailed"));
        // "gone": archived/cancelled elsewhere → the store already dropped it, stay quiet.
      } finally { setBusy(false); }
      return;
    }
    if (action === "menu") {
      openMenu(rowId, btnRef.current);
      return;
    }
    const { archivable: childIds, running: runningChildren } = row ? subtreeChildren(String(row.id)) : { archivable: [], running: 0 };
    if (action === "arm") {
      // Every click confirms first: arming schedules an automatic archive on its own.
      const minutes = graceMinutes();
      if (childIds.length) {
        showConfirm({
          title: t("sm.pendingArmConfirmTitle"),
          message: t("sm.pendingArmChildrenConfirmBody", { minutes, count: childIds.length }),
          confirmLabel: t("sm.pendingArmTogether", { count: childIds.length }),
          actions: [{ label: t("sm.pendingArmOnly"), onConfirm: async () => { await armNow(minutes, []); } }],
          onConfirm: async () => { await armNow(minutes, childIds); },
        });
        return;
      }
      showConfirm({
        title: t("sm.pendingArmConfirmTitle"),
        message: minutes === "3" ? t("sm.pendingArmConfirmBody") : t("sm.pendingArmConfirmBodyGrace", { minutes }),
        confirmLabel: t("sm.pendingArmConfirmOk"),
        onConfirm: async () => { await armNow(minutes, []); },
      });
      return;
    }
    // action === "archive": one light confirmation (the sidebar's is a menu item, this is a
    // toolbar button next to send — an accidental tap must not archive the session).
    if (childIds.length) {
      const message = t("sm.composerArchiveChildrenConfirm", { count: childIds.length })
        + (runningChildren ? ` ${t("sm.composerArchiveChildrenRunning", { count: runningChildren })}` : "");
      showConfirm({
        title: t("sm.composerArchiveTitle"),
        message,
        confirmLabel: t("sm.composerArchiveTogether", { count: childIds.length }),
        actions: [{ label: t("sm.composerArchiveOnly"), onConfirm: async () => { await archiveNow([rowId]); } }],
        onConfirm: async () => { await archiveNow([rowId, ...childIds]); },
      });
      return;
    }
    showConfirm({
      title: t("sm.composerArchiveTitle"),
      message: t("sm.composerArchiveConfirm"),
      confirmLabel: t("sm.archive"),
      onConfirm: async () => { await archiveNow([rowId]); },
    });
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
        if (row) openMenu(rowId, btnRef.current);
        else if (kind === "ext") void removeExtRow();
      }}
      title={title}
      aria-label={title}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
        width: 32, height: 32, padding: 0,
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
      <SIc name={pending ? "clock" : "archive"} size={14} />
    </button>
  );
}
