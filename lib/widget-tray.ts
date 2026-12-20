// Desktop-shell tray integration for aiti-desktop-widget.
//
// When pi-web runs inside the aiti-desktop-widget shell from a loopback origin, the
// page owns the tray: the shell's widget-page-control capability grants core:tray /
// core:menu / core:window / core:app to loopback pages, and withGlobalTauri exposes
// window.__TAURI__. We detect that environment and build a TrayIcon with a
// Show/Hide/Quit menu (left click toggles the window). In a normal browser
// __TAURI__ is absent and this module is a strict no-op; every failure degrades to
// a single debug line — the tray must never break the page.

// Loose structural types for the Tauri global API surface we use. pi-web does not
// depend on @tauri-apps/api; the shell injects window.__TAURI__ at runtime.
interface TauriWindowLike {
  show(): Promise<void>;
  hide(): Promise<void>;
  setFocus(): Promise<void>;
  isVisible(): Promise<boolean>;
}
interface TauriMenuLike {
  on(event: string, handler: (event: { menuId?: string }) => void): Promise<void>;
}
interface TauriTrayLike {
  on(event: string, handler: (event: { button?: number; buttonState?: string }) => void): Promise<void>;
}
interface TauriGlobal {
  app: { exit(code?: number): Promise<void>; getVersion(): Promise<string> };
  window: { getCurrentWindow(): TauriWindowLike };
  image: { Image: { fromBytes(bytes: Uint8Array): Promise<unknown> } };
  menu: {
    Menu: new (options: { items?: Array<{ id: string; text: string }> }) => Promise<TauriMenuLike>;
  };
  tray: {
    TrayIcon: {
      new (options: {
        id?: string;
        icon?: unknown;
        menu?: unknown;
        tooltip?: string;
      }): Promise<TauriTrayLike>;
      getById?(id: string): Promise<unknown>;
    };
  };
}

export const TRAY_ID = "pi-web-tray";
const MOUSE_BUTTON_LEFT = 0;
const MOUSE_STATE_UP = "Up";

export interface TrayMenuSpec {
  id: string;
  text: string;
}

export type TrayLang = "zh" | "en";

/** Tray labels per language. Adding a language = one more entry here. */
const TRAY_LABELS: Record<TrayLang, { show: string; hide: string; quit: string }> = {
  zh: { show: "显示", hide: "隐藏", quit: "退出" },
  en: { show: "Show", hide: "Hide", quit: "Quit" },
};

/** zh* → zh, everything else → en. With no locale given, follow the pi-web UI
 * language (`pi-locale`), then the document language, then the browser. */
export function trayLang(locale?: string | null): TrayLang {
  const explicit = String(locale ?? "").trim().toLowerCase();
  if (explicit) return explicit.startsWith("zh") ? "zh" : "en";
  let detected = "";
  try {
    detected = localStorage.getItem("pi-locale") || "";
  } catch {
    // no storage (tests, restricted pages)
  }
  if (!detected) {
    try {
      detected = document.documentElement.lang || "";
    } catch {
      // no document
    }
  }
  if (!detected && typeof navigator !== "undefined") detected = navigator.language || "";
  return String(detected).trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** The fixed tray menu. Kept as pure data so it is unit-testable. */
export function buildTrayMenuSpec(locale?: string | null): TrayMenuSpec[] {
  const labels = TRAY_LABELS[trayLang(locale)];
  return [
    { id: `${TRAY_ID}-show`, text: labels.show },
    { id: `${TRAY_ID}-hide`, text: labels.hide },
    { id: `${TRAY_ID}-quit`, text: labels.quit },
  ];
}

/** A page may only build a tray inside the shell from a loopback origin: remote URLs
 * render inside the same webview but carry no core permissions, so their calls would
 * all reject. */
export function isTauriLoopbackPage(scope: { __TAURI__?: unknown } | undefined, href: string): boolean {
  if (!scope || !scope.__TAURI__) return false;
  try {
    const host = new URL(href).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

async function handleMenuAction(
  menuId: string | undefined,
  windowApi: TauriWindowLike,
  tauri: TauriGlobal,
): Promise<void> {
  const spec = buildTrayMenuSpec().find((item) => item.id === menuId);
  if (!spec) return;
  if (spec.id.endsWith("-show")) {
    await windowApi.show();
    await windowApi.setFocus();
  } else if (spec.id.endsWith("-hide")) {
    await windowApi.hide();
  } else if (spec.id.endsWith("-quit")) {
    await tauri.app.exit(0);
  }
}

async function toggleWindowOnTrayClick(
  event: { button?: number; buttonState?: string },
  windowApi: TauriWindowLike,
): Promise<void> {
  if (event.button !== MOUSE_BUTTON_LEFT || event.buttonState !== MOUSE_STATE_UP) return;
  try {
    if (await windowApi.isVisible()) {
      await windowApi.hide();
    } else {
      await windowApi.show();
      await windowApi.setFocus();
    }
  } catch (error) {
    console.debug("[widget-tray] toggle failed:", error);
  }
}

/** Fetch the pi-web icon from our own origin (any failure -> null, tray falls back
 * to the shell's default icon). Relative fetch keeps a basePath deployment intact. */
async function loadTrayIcon(tauri: TauriGlobal): Promise<unknown | null> {
  try {
    const response = await fetch("icons/icon-512.png");
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return await tauri.image.Image.fromBytes(bytes);
  } catch (error) {
    console.debug("[widget-tray] icon fetch failed, using default:", error);
    return null;
  }
}

async function setupWidgetTray(): Promise<void> {
  // The guard takes the window-like scope (it reads scope.__TAURI__), not the
  // Tauri global itself; narrow the global afterwards for the API calls below.
  const scope = window as unknown as { __TAURI__?: unknown };
  if (!isTauriLoopbackPage(scope, window.location.href)) return;
  const tauri = scope.__TAURI__ as TauriGlobal | undefined;
  if (!tauri) return;
  // ACL sanity: the cheapest core command. If the capability is absent the tray
  // would silently do nothing, so bail out here instead.
  await tauri.app.getVersion();
  // The shell tray (pi-web-desktop) owns the tray when it exists; creating a
  // second one would show two icons for the same window.
  if (typeof tauri.tray.TrayIcon.getById === "function") {
    try {
      if (await tauri.tray.TrayIcon.getById("main-tray")) return;
    } catch {
      /* no shell tray: build ours */
    }
  }
  const windowApi = tauri.window.getCurrentWindow();
  const menu = await new tauri.menu.Menu({ items: buildTrayMenuSpec() });
  await menu.on("click", (event) => {
    void handleMenuAction(event.menuId, windowApi, tauri);
  });
  const icon = await loadTrayIcon(tauri);
  const tray = await new tauri.tray.TrayIcon({
    id: TRAY_ID,
    menu,
    tooltip: "pi-web",
    ...(icon ? { icon } : {}),
  });
  await tray.on("click", (event) => {
    void toggleWindowOnTrayClick(event, windowApi);
  });
}

let trayPromise: Promise<void> | null = null;

/** Idempotent entry point. Safe to call from any client component; resolves once. */
export function initWidgetTray(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (!trayPromise) {
    trayPromise = setupWidgetTray().catch((error) => {
      console.debug("[widget-tray] unavailable:", error);
    });
  }
  return trayPromise;
}
