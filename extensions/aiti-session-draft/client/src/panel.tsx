/**
 * Window faces of the draft pad: the floating panel (with a minimize-to-corner-bar
 * state), the right-panel tab face and the left-sidebar DockStack block.
 *
 * Float gestures/maximize/position memory and the dock state machine come from
 * aiti-float through the data-ext-float attributes and ext-float-dock helpers; this
 * file contains no gesture code. The pad only decides what is rendered where.
 */
import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import {
  DockBody,
  closePanel,
  isSidebarDockState,
  openFloat,
  sidebarZoneOf,
  usePresent,
} from "@aiti-ai/ext-shared/ext-float-dock";
import { debugLog, extSvc, t } from "./host-shim";
import { hostDraft, useHostDraft } from "./host-draft";
import { DraftModeToggle, DraftPad } from "./draft-pad";
import { isSmallScreen, shouldAutoShowPad } from "./pad-follow";
import { setMinimized, useMinimized } from "./ui-store";
import type { DraftSnapshot } from "./types";

// Present key = the composite id of our dock items ("<extId>:<itemId>"): AppShell maps
// docked:right-panel states to rightFileDock tabs by that composite id.
export const PAD_KEY = "aiti-session-draft:draft-pad";
const ZONES = [sidebarZoneOf(PAD_KEY), "right-panel"] as const;

const headerStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  padding: "6px 6px 6px 10px",
  borderBottom: "1px solid var(--border, #e5e5e5)",
  background: "var(--bg-subtle, #f7f7f7)",
  flexShrink: 0,
  userSelect: "none",
};
const titleStyle: CSSProperties = {
  fontSize: 12.5,
  fontWeight: 600,
  color: "var(--text, #222)",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};
const iconBtn = (danger = false): CSSProperties => ({
  background: "none",
  border: "none",
  color: danger ? "var(--danger, #d9534f)" : "var(--text-muted, #777)",
  cursor: "pointer",
  fontSize: 13,
  lineHeight: 1,
  padding: "3px 5px",
  borderRadius: 4,
  flexShrink: 0,
});

function countText(snapshot: DraftSnapshot): string {
  return t("pad.count", { images: snapshot.images.length, chars: snapshot.text.length });
}

/** Floating face: the panel the float contract enhances. */
function FloatPanel() {
  const snapshot = useHostDraft();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  return (
    <div
      data-ext-float="1"
      data-ext-float-key={PAD_KEY}
      data-ext-float-w={520}
      data-ext-float-h={430}
      data-ext-float-min-w={360}
      data-ext-float-min-h={240}
      data-ext-float-full="1"
      data-ext-float-pos="asis"
      data-ext-float-dock={`${sidebarZoneOf(PAD_KEY)} right-panel`}
      role="dialog"
      aria-label={t("pad.title")}
      style={{
        position: "fixed",
        // First appearance only (data-ext-float-pos="asis"): right side, lower middle,
        // clear of the message column's reading line and above the composer/send row.
        right: 16,
        bottom: 200,
        // Fallback box (float overrides it): the first position is measured from the
        // rendered rect, so the width must be known before float takes over.
        width: 520,
        maxWidth: "calc(100vw - 32px)",
        height: 430,
        maxHeight: "calc(100dvh - 32px)",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-panel, #fff)",
        color: "var(--text, #222)",
        border: "1px solid var(--border, #ddd)",
        borderRadius: 10,
        boxShadow: "0 10px 36px rgba(0,0,0,.2)",
        overflow: "hidden",
      }}
    >
      <header data-ext-float-drag="1" style={headerStyle}>
        <span style={titleStyle}>✎ {t("pad.title")}</span>
        <span style={{ flex: 1 }} />
        <DraftModeToggle showLabel />
        <button
          type="button"
          style={iconBtn()}
          title={t("pad.minimize")}
          aria-label={t("pad.minimize")}
          onClick={() => { setMinimized(true); closePanel(PAD_KEY); }}
        >
          –
        </button>
        <button
          type="button"
          style={iconBtn(true)}
          title={confirmDiscard ? t("pad.discardConfirm") : t("pad.discard")}
          aria-label={t("pad.discard")}
          onClick={() => {
            if (!confirmDiscard) { setConfirmDiscard(true); return; }
            setConfirmDiscard(false);
            hostDraft()?.clear();
          }}
        >
          {confirmDiscard ? "⚠" : "🗑"}
        </button>
        {/* aiti-float injects ⛶ and ⇱ left of this ✕; the ✕ closes the pad window
            (the draft stays parked, no corner bar follows). */}
        <button
          type="button"
          style={iconBtn()}
          title={t("pad.close")}
          aria-label={t("pad.close")}
          onClick={() => { setMinimized(false); closePanel(PAD_KEY); }}
        >
          ✕
        </button>
      </header>
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 10, display: "flex", flexDirection: "column" }}>
        <DraftPad />
      </div>
    </div>
  );
}

/** Corner bar shown after minimizing a non-empty pad. */
function MiniBar({ snapshot }: { snapshot: DraftSnapshot }) {
  return (
    <button
      type="button"
      onClick={() => { setMinimized(false); openFloat(PAD_KEY); }}
      title={t("pad.title")}
      style={{
        position: "fixed",
        right: 16,
        bottom: 16,
        zIndex: 2147483000,
        display: "flex",
        alignItems: "center",
        gap: 8,
        maxWidth: "min(360px, calc(100vw - 32px))",
        padding: "8px 12px",
        borderRadius: 20,
        border: "1px solid var(--border, #ddd)",
        background: "var(--bg-panel, #fff)",
        color: "var(--text, #222)",
        boxShadow: "0 6px 20px rgba(0,0,0,.18)",
        cursor: "pointer",
        fontSize: 12,
        fontFamily: "inherit",
      }}
    >
      <span aria-hidden="true">✎</span>
      <span style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{t("pad.title")}</span>
      <span style={{ opacity: 0.7, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{countText(snapshot)}</span>
      <span aria-hidden="true">↑</span>
    </button>
  );
}

/**
 * The always-mounted dialogs entry: owns auto-show and the minimizing transition.
 * (present state changes → closed with a non-empty draft = corner bar, not a lost draft.)
 */
const LAST_CWD_KEY = "aiti-session-draft:lastCwd";

/** Open the pad for `cwd`: reattach an existing draft, or start an empty one there.
 *  Returns false when there is nothing to show (no cwd and no draft) so callers can
 *  fall back to the full new-session page. */
export function openPadFor(cwd?: string | null): boolean {
  // Only while reading an existing session. On the fresh composer the real input is
  // already on screen, so the New button keeps its normal behavior (no pad popup).
  const phase = extSvc<{ get?: () => { phase?: string } }>("pi-web.session")?.get?.()?.phase;
  if (phase !== "active") return false;
  const service = hostDraft();
  debugLog("openPadFor", { cwd, service: Boolean(service), has: Boolean(service?.get()) });
  let ok = Boolean(service?.get());
  if (!ok && cwd) ok = service?.openAt(cwd, { create: true }) ?? false;
  if (!ok) return false;
  setMinimized(false);
  openFloat(PAD_KEY);
  return true;
}

export function DraftPadDialogs() {
  const snapshot = useHostDraft();
  const present = usePresent(PAD_KEY);
  const minimized = useMinimized();
  const previousSnapshot = useRef<DraftSnapshot | null>(null);

  // Remember which parked slot was active so a refresh can reattach to it.
  useEffect(() => {
    if (!snapshot) return;
    try { localStorage.setItem(LAST_CWD_KEY, snapshot.cwd); } catch { /* storage disabled */ }
  }, [snapshot?.cwd]);

  // Refresh recovery: the host snapshot is in-memory only, so reattach to the
  // parked slot of the last active cwd (or the session that finishes restoring).
  // Never creates an empty draft. Event-driven: one read per cwd, no polling.
  useEffect(() => {
    const tried = new Set<string>();
    const attempt = (cwd: string | null | undefined): boolean => {
      if (!cwd) return false;
      if (tried.has(cwd)) return true;
      const ok = hostDraft()?.openAt(cwd) ?? false;
      if (ok) tried.add(cwd);
      return ok;
    };
    let last: string | null = null;
    try { last = localStorage.getItem(LAST_CWD_KEY); } catch { /* storage disabled */ }
    attempt(last);
    const sessionSvc = extSvc<{ subscribe?: (cb: (snapshot: { phase?: string; session?: { cwd?: string } | null }) => void) => () => void }>("pi-web.session");
    const off = sessionSvc?.subscribe?.((state) => {
      if (state?.phase === "active") attempt(state.session?.cwd);
    });
    // The draft keeper can register after this extension mounts: the first user
    // interaction is the event-driven retry point (no polling).
    const retry = () => { attempt(last); };
    document.addEventListener("focusin", retry, true);
    document.addEventListener("pointerdown", retry, true);
    return () => {
      off?.();
      document.removeEventListener("focusin", retry, true);
      document.removeEventListener("pointerdown", retry, true);
    };
  }, []);

  // A new draft (null → snapshot) surfaces the pad unless the user minimized it.
  // Small screens never auto-open: the pad is full-screen there and would cover
  // the session the user just opened (the pad button still opens it manually).
  useEffect(() => {
    const was = previousSnapshot.current;
    previousSnapshot.current = snapshot;
    if (shouldAutoShowPad({
      hasDraft: Boolean(snapshot),
      hadDraft: Boolean(was),
      minimized,
      present,
      smallScreen: isSmallScreen(),
    })) openFloat(PAD_KEY);
  }, [snapshot, minimized, present]);

  // The draft was restored into the live composer (or discarded): the pad has nothing
  // left to own, so it leaves instead of showing an empty editor over the new session page.
  useEffect(() => {
    if (snapshot) return;
    if (present !== "closed") closePanel(PAD_KEY);
  }, [snapshot, present]);

  // ✕ closes the pad window without minimizing: the draft stays parked and the
  // corner bar is reserved for an explicit minimize (–).
  if (present === "floating") return <FloatPanel />;
  if (present === "closed" && minimized && snapshot) return <MiniBar snapshot={snapshot} />;
  return null;
}

/** Right-panel dock face (⇱ → right panel). */
export function DraftPadRightFace() {
  const present = usePresent(PAD_KEY);
  if (present !== "docked:right-panel") return null;
  return (
    <DockBody itemKey={PAD_KEY} zone="right-panel" chrome="tab" title={t("pad.title")} zones={[...ZONES]}>
      <div style={{ padding: 10, display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
        <DraftPad compact />
      </div>
    </DockBody>
  );
}

/** Left-sidebar DockStack block (⇱ → sidebar). */
export function DraftPadSidebarFace() {
  const present = usePresent(PAD_KEY);
  if (!isSidebarDockState(present)) return null;
  return (
    <DockBody
      itemKey={PAD_KEY}
      chrome="section"
      kind="dockable"
      title={t("pad.title")}
      icon={{ svg: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>' }}
      zones={[...ZONES]}
     
    >
      <div style={{ padding: "6px 8px 8px", display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
        <DraftPad compact />
      </div>
    </DockBody>
  );
}
