/**
 * session-manager · topbarMobileLeading — "running sessions" for the phone top bar.
 *
 * The running-sessions quick-switch trigger lives in the sidebar drawer's header, but a
 * phone keeps that drawer closed most of the time — a commonly used action must not hide
 * behind it. This twin of TopbarNewSession puts the same trigger at the top bar's start
 * (right after the new-session "+"); the host renders it only on small screens
 * (topbarMobileLeading slot, see lib/ext/types.ts TopbarMobileLeadingProps).
 *
 * State rides on the page-level store (no second subscription): the running set is kept
 * fresh by the sidebar trigger's feed (the drawer stays mounted while closed) and the
 * session list by the page-level channels; opening the dropdown refreshes the list, the
 * same way the sidebar trigger does. Mount-time snapshot alignment keeps the badge honest
 * even when the drawer feed has not run yet. The dropdown is the shared
 * SidebarSessionsMenu (portal, viewport-clamped), exempting this button's own attribute
 * so the drawer's twin menu closes instead of stacking.
 */
import { useEffect, useRef, useState } from "react";
import { t } from "./host-shim";
import { useStore, refreshSessions, alignRunningSnapshotOnce, useRunActivity } from "./store";
import { attentionCount } from "./running-activity.pure";
import { SidebarSessionsMenu } from "./entries";

export function TopbarRunningSessions() {
  const s = useStore();
  const activityMap = useRunActivity();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => { alignRunningSnapshotOnce(); }, []);

  // Same counting rule as the sidebar trigger: only sessions that have a list row
  // (invisible running ids, e.g. nested fork subagents, must not inflate the badge).
  const runningSessionById = new Map<string, unknown>(
    (Array.isArray(s.sessions) ? s.sessions : []).map((x: any) => [String(x.id), x]),
  );
  const runningCount = [...s.running].filter((id) => runningSessionById.has(String(id))).length;
  const attention = attentionCount(s.running, new Set(runningSessionById.keys()), activityMap, s.awaiting);
  const triggerTitle = t("sm.runningSessions")
    + (attention > 0 ? " · " + t("sm.needsYouCount").replace("{n}", String(attention)) : "");

  const toggle = () => {
    if (!open) {
      setAnchor(btnRef.current ? btnRef.current.getBoundingClientRect() : null);
      void refreshSessions();
    }
    setOpen(!open);
  };

  return (
    <>
      <button
        ref={btnRef}
        data-topbar-sessions-trigger="1"
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-expanded={open}
        onClick={toggle}
        onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
        onMouseLeave={(e) => { if (!open) e.currentTarget.style.color = "var(--text-muted)"; }}
        style={{
          display: "flex", alignItems: "center", justifyContent: "center",
          width: "var(--top-bar-height)", height: "100%", padding: 0, flexShrink: 0,
          position: "relative",
          background: "none", border: "none", borderRight: "1px solid var(--border)",
          color: open ? "var(--accent)" : "var(--text-muted)",
          cursor: "pointer", transition: "color 0.12s",
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <path d="M13 8H7" />
          <path d="M17 12H7" />
        </svg>
        {runningCount > 0 && (
          <span
            style={{
              position: "absolute", right: 3, bottom: 6,
              minWidth: 14, height: 13, padding: "0 3px", borderRadius: 7,
              display: "flex", alignItems: "center", justifyContent: "center",
              background: "rgba(37,99,235,0.18)", color: "var(--accent)", fontSize: 9,
              fontWeight: 600, lineHeight: 1, boxSizing: "border-box",
              pointerEvents: "none",
            }}
          >{runningCount > 99 ? "99+" : String(runningCount)}</span>
        )}
        {attention > 0 && (
          <span
            aria-hidden="true"
            className="sm-breathe"
            style={{
              position: "absolute", right: 2, top: 7, width: 7, height: 7, borderRadius: "50%",
              background: "var(--warn, #f59e0b)", boxShadow: "0 0 0 2px var(--bg, #fff)",
              animation: "sm-breathe 1.6s ease-in-out infinite", pointerEvents: "none",
            }}
          />
        )}
      </button>
      {open && anchor && (
        <SidebarSessionsMenu
          anchor={anchor}
          onClose={() => setOpen(false)}
          triggerSelector="[data-topbar-sessions-trigger]"
        />
      )}
    </>
  );
}
