/**
 * entry.tsx — global wiring for aiti-toolbox.
 *
 * One `composerTools` item covers both entry points: the host renders that slot
 * in the desktop control row and in the mobile "+" sheet's bottom action area.
 * One `dialogs` item is the always-mounted host that renders the floating panel
 * (module state + host pattern: the button can unmount with its row without
 * taking the panel down, and the panel lives at the app root, free of the
 * composer's animation/overflow ancestors).
 */
import { useEffect, useState } from "react";
import { __setCtx, getFeatures, onFeatureChange, tOr } from "./host-shim";
import { ToolboxPanel } from "./toolbox-app";

interface Snapshot {
  sessionId: string | null;
  cwd: string | null;
}

interface PanelState {
  open: boolean;
  snapshot: Snapshot;
}

let panelState: PanelState = { open: false, snapshot: { sessionId: null, cwd: null } };
const listeners = new Set<() => void>();

function publish(next: PanelState): void {
  panelState = next;
  for (const listener of listeners) listener();
}

function openToolbox(snapshot: Snapshot): void {
  publish({ open: true, snapshot });
}

function closeToolbox(): void {
  publish({ open: false, snapshot: panelState.snapshot });
}

/** Subscribes the calling component to the module-level panel state. */
function usePanelState(): PanelState {
  const [, force] = useState(0);
  useEffect(() => {
    const listener = () => force((n) => n + 1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  return panelState;
}

/** composerTools item: a 32px wrench button (desktop row + mobile "+" sheet). */
function ToolboxButton(props: {
  sessionId?: string | null;
  cwd?: string | null;
  isMobile?: boolean;
  [key: string]: unknown;
}) {
  const state = usePanelState();
  const [hover, setHover] = useState(false);
  const snapshot: Snapshot = {
    sessionId: typeof props.sessionId === "string" ? props.sessionId : null,
    cwd: typeof props.cwd === "string" ? props.cwd : null,
  };
  const title = tOr("tb.button.title", "工具箱：浏览并调用工具 / MCP / skills / 帮助点 / 仓库 / 功能");
  // Short tooltip: the long title ran past the viewport edge for this rightmost
  // entry and was cut mid-sentence. aria-label keeps the full description.
  const tooltip = tOr("tb.button.label", "工具");
  return (
    <button
      type="button"
      data-toolbox-button="1"
      title={tooltip}
      aria-label={title}
      aria-haspopup="dialog"
      aria-expanded={state.open ? "true" : "false"}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={() => openToolbox(snapshot)}
      style={{
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: props.isMobile ? 36 : 24,
        height: props.isMobile ? 36 : 28,
        padding: 0,
        background: hover || state.open ? "var(--bg-hover, #262626)" : "none",
        border: "none",
        borderRadius: 9,
        color: "var(--text-muted, #888)",
        cursor: "pointer",
        transition: "background 0.12s, color 0.12s",
        flexShrink: 0,
      }}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
      </svg>
    </button>
  );
}

/** dialogs item: the always-mounted panel host. */
function ToolboxHost() {
  const state = usePanelState();
  if (!state.open) return null;
  return (
    <ToolboxPanel
      sessionId={state.snapshot.sessionId}
      cwd={state.snapshot.cwd}
      onClose={closeToolbox}
    />
  );
}

export default function register(ctx: Record<string, unknown>) {
  __setCtx(ctx);
  const api = ctx as {
    registerItems?: (slot: string, items: Array<{ id: string; render: unknown; feature?: string; meta?: Record<string, unknown> }>) => void;
    disposeItems?: (slot: string, ids: string[]) => void;
    getFeatures?: () => Record<string, boolean | string>;
    onFeatureChange?: (cb: () => void) => () => void;
  };

  // Static-entry click forwarder has no slot props: resolve the current session snapshot
  // from the host session service (fallback: window cwd) so the panel opens with real data.
  const openFromStatic = () => {
    let snapshot: Snapshot = { sessionId: null, cwd: null };
    try {
      const sess = (ctx as any).getExtService?.("pi-web.session")?.get?.() as { sessionId?: string | null; cwd?: string | null } | undefined;
      if (sess) snapshot = { sessionId: sess.sessionId ?? null, cwd: sess.cwd ?? null };
      if (!snapshot.cwd && typeof window !== "undefined") snapshot.cwd = (window as unknown as { __piWebCwd?: string | null }).__piWebCwd ?? null;
    } catch { /* older host: open with empty snapshot */ }
    openToolbox(snapshot);
  };

  const apply = () => {
    const features = api.getFeatures?.() ?? getFeatures();
    const enabled = features["toolbox.show"] !== false;
    api.disposeItems?.("composerTools", ["toolbox"]);
    if (enabled) {
      api.registerItems?.("composerTools", [{ id: "toolbox", render: ToolboxButton, feature: "toolbox.show", meta: { label: "i18n:tb.button.label", title: "i18n:tb.button.title", onClick: openFromStatic } }]);
    }
  };

  apply();
  api.registerItems?.("dialogs", [{ id: "toolbox-dialog", render: ToolboxHost }]);
  const off = api.onFeatureChange?.(apply) ?? onFeatureChange(apply);

  return () => {
    try { off?.(); } catch { /* already disposed */ }
    api.disposeItems?.("composerTools", ["toolbox"]);
    api.disposeItems?.("dialogs", ["toolbox-dialog"]);
  };
}
