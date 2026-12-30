/**
 * aiti-ppt · client entry: toolbar button + pages panel.
 */
import { useEffect, useState } from "react";
import { __setCtx } from "./host-shim";
import { PptPanel } from "./ppt-app";

let panelOpen = false;
let panelPath = "";
const listeners = new Set<() => void>();
const FLOAT_KEY = "aiti-ppt:panel";
function openPanel(p?: string) {
  if (typeof p === "string" && p) panelPath = p;
  setPanelOpen(true);
}
function setPanelOpen(v: boolean) {
  panelOpen = v;
  for (const l of listeners) l();
}
function syncPanelOpen(v: boolean) {
  if (v === panelOpen) return;
  panelOpen = v;
  for (const l of listeners) l();
}
function usePanelOpen(): boolean {
  const [open, setOpen] = useState(panelOpen);
  useEffect(() => {
    const l = () => setOpen(panelOpen);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return open;
}

function ToolbarButton() {
  return (
    <button
      type="button"
      title="HTML 演示 · 编辑 / 预览 / 演示 / 导出"
      onClick={() => setPanelOpen(true)}
      style={{ display: "flex", alignItems: "center", justifyContent: "center", height: 32, padding: "0 10px", background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: 12, fontWeight: 600 }}
    >
      演示
    </button>
  );
}

function PanelHost(props: Record<string, any>) {
  const open = usePanelOpen();
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__aitiPptOpen = (p?: string) => openPanel(typeof p === "string" ? p : undefined);
    return () => { delete (window as unknown as Record<string, unknown>).__aitiPptOpen; };
  }, []);
  // aiti-float owns the visual lifecycle of a data-ext-float panel: its header ✕
  // (capture-intercepted) only closes the float state, so follow that state and
  // unmount ourselves instead of leaving a visible but "dead" panel.
  // Attach unconditionally - aiti-float's client may load after this panel mounts.
  useEffect(() => {
    const sync = (ev: any) => {
      const detail = ev && ev.detail;
      if (detail && detail.key && detail.key !== FLOAT_KEY) return;
      const st = String(detail?.state ?? (window as any).__piweFloat?.presented?.(FLOAT_KEY) ?? "closed");
      syncPanelOpen(st !== "closed");
    };
    window.addEventListener("piwe-float-present-change", sync);
    window.addEventListener("piwe-float-present-command", sync);
    return () => {
      window.removeEventListener("piwe-float-present-change", sync);
      window.removeEventListener("piwe-float-present-command", sync);
    };
  }, []);
  const cwd = String(props?.activeCwd || (props?.currentSession && props.currentSession.cwd) || "");
  const sid = typeof props?.sessionId === "string" && props.sessionId
    ? props.sessionId
    : (typeof props?.currentSession?.id === "string" && props.currentSession.id ? props.currentSession.id : null);
  return open ? <PptPanel onClose={() => setPanelOpen(false)} cwd={cwd} filePath={panelPath || undefined} sessionId={sid} /> : null;
}

function PptFileView(props: Record<string, any>) {
  return <PptPanel embedded filePath={String(props?.filePath || "")} cwd={String(props?.cwd || "")} />;
}

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);
  ctx.registerItems?.("toolbar", [{
    id: "aiti-ppt-open",
    render: ToolbarButton,
    feature: "behavior.showToolbar",
    meta: { label: "i18n:ppt.open.label", onClick: () => setPanelOpen(true) },
  }]);
  // A *.ppt.html file IS a PPT project (Video Studio: marker-file project):
  // opening it in the file panel goes straight to the PPT preview/editor.
  ctx.registerItems?.("fileViewer", [{
    id: "aiti-ppt-deck",
    render: PptFileView,
    meta: {
      label: "演示",
      title: "aiti-ppt: HTML presentation",
      // Specific viewer wins over aiti-editor's generic text takeover: FileViewer picks
      // the first matching item and meta.order sorts ahead of manifest listing order.
      order: -10,
      match: (fp: string, opts: any) => (!opts || opts.kind !== "folder") && /\.ppt\.html$/i.test(String(fp || "")),
    },
  }]);
  ctx.registerItems?.("pages", [{
    id: "aiti-ppt-panel",
    render: PanelHost,
    meta: { open: () => setPanelOpen(true) },
  }]);
}
