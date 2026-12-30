/**
 * aiti-ui-env · client entry (JSX + TypeScript, vite lib build).
 *
 * Thin eager entry: keeps the manifest-static toolbar toggle, the composer display
 * picker and the newSessionPreparers hook available before paint, while the heavy
 * environment dialog / VNC / preview panel chunk loads on demand when opened.
 */
import { __setCtx, useEffect, useState } from "./host-shim";
import { getPendingDisplay, getPendingBrowser, getPendingHeaded } from "./new-session-display";
import { SessionDisplayPicker } from "./session-display-picker";
import { usePresent, presentState, openFloat, closePanel } from "@aiti-ai/ext-shared/ext-float-dock";

const UIENV_KEY = "aiti-ui-env:panel";

/** Module-level toggle for the static toolbar click forwarder. */
function togglePanelFromToolbar() {
  if (presentState(UIENV_KEY) === "closed") openFloat(UIENV_KEY);
  else closePanel(UIENV_KEY);
}

/** Load a component from the heavy app chunk once `when` becomes true. */
function useLazyComponent(loader: () => Promise<() => any>, when: boolean) {
  const [Comp, setComp] = useState<null | (() => any)>(null);
  useEffect(() => {
    if (!when || Comp) return;
    let alive = true;
    loader().then((c) => { if (alive) setComp(() => c); }).catch(() => { /* chunk load failed */ });
    return () => { alive = false; };
  }, [when, Comp]);
  return Comp;
}

function LazyUiEnvDialog() {
  const st = usePresent(UIENV_KEY);
  const Comp = useLazyComponent(async () => (await import("./ui-env-app")).UiEnvDialog, st !== "closed");
  if (st === "closed" || !Comp) return null;
  return <Comp />;
}

function LazyUiEnvDockFace() {
  const st = usePresent(UIENV_KEY);
  const Comp = useLazyComponent(async () => (await import("./ui-env-app")).UiEnvDockFace, st !== "closed");
  return Comp ? <Comp /> : null;
}

export default function register(ctx: Record<string, unknown>) {
  __setCtx(ctx);

  const registerItems = ctx.registerItems as ((slot: string, items: unknown[]) => void) | undefined;
  registerItems?.("dialogs", [{ id: "ui-env-dialog", render: LazyUiEnvDialog }]);
  // Linux-only session display picker (renders null on unsupported platforms).
  registerItems?.("composerTools", [{ id: "session-display", render: SessionDisplayPicker, meta: { label: "i18n:会话显示环境" } }]);
  // Pre-session display choice: stage it before a session id exists and ship it with creation.
  registerItems?.("newSessionPreparers", [{
    id: "ui-env-session-display",
    meta: {
      prepare: async () => {
        const display = getPendingDisplay();
        const browser = getPendingBrowser();
        const headed = getPendingHeaded();
        const request: Record<string, unknown> = {};
        if (display !== null) request.sessionDisplay = display;
        if (browser !== null) request.sessionBrowser = browser;
        if (headed !== null) request.sessionHeaded = headed === "headed";
        return Object.keys(request).length ? { request } : undefined;
      },
    },
  }]);
  registerItems?.("rightFileDock", [{ id: "panel", render: LazyUiEnvDockFace, meta: { title: "i18n:uiEnv.open" } }]);
  registerItems?.("toolbar", [{
    id: "ui-env-toolbar",
    meta: {
      label: "i18n:uiEnv.open",
      title: "i18n:uiEnv.toolbarTitle",
      icon: "icons/monitor.svg",
      onClick: () => togglePanelFromToolbar(),
    },
  }]);
  try { console.log("[aiti-ui-env] client mounted (thin entry; heavy panel chunk lazy)"); } catch {}
}
