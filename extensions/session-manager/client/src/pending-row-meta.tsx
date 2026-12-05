/**
 * PendingRowMeta — `sessionRowMeta` slot entry: a small clock chip on the session row while that
 * session has a pending archive. The countdown is server-side and keyed by session id, so the
 * user can switch to another session (or close the page) and the archive still happens — this
 * chip is how the armed session stays visible when it is not the one on screen.
 *
 * Click bubbles up: it selects the row, and the composer button there is the cancel affordance.
 */
import { t } from "./host-shim";
import { canonicalId, pendingFor, usePendingArchive } from "./pending-archive-state";
import { SIc } from "./helpers";

interface SlotProps {
  currentSession?: { id?: string | null } | null;
}

export function PendingRowMeta(props: SlotProps) {
  usePendingArchive();
  const sid = typeof props?.currentSession?.id === "string" ? canonicalId(props.currentSession.id) : "";
  const item = sid ? pendingFor(sid) : undefined;
  if (!item) return null;
  const countdown = item.state === "countdown" && typeof item.deadline === "number";
  const leftMs = countdown ? Math.max(0, (item.deadline as number) - Date.now()) : 0;
  const leftMin = Math.max(1, Math.ceil(leftMs / 60_000));
  // The chip text is computed at render (rows re-render on activity frames); the absolute
  // clock time keeps the tooltip truthful even when the render is a few minutes old.
  const at = countdown
    ? new Date(item.deadline as number).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : "";
  const title = countdown
    ? `${t("sm.rowPendingCountdown", { minutes: leftMin })} (${at})`
    : t("sm.rowPendingWaiting");
  return (
    <span
      data-sm-row-pending={item.state}
      title={title}
      aria-label={title}
      style={{
        display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0,
        fontSize: 10, lineHeight: 1.5, whiteSpace: "nowrap",
        color: "var(--accent)", background: "color-mix(in srgb, var(--accent) 12%, transparent)",
        borderRadius: 999, padding: "0 5px",
      }}
    >
      <SIc name="clock" size={9} />
      {countdown ? `${leftMin}m` : ""}
    </span>
  );
}
