// Desktop-shell tray integration for aiti-desktop-widget.
//
// When pi-web runs inside the aiti-desktop-widget shell from a loopback origin, the
// page owns the tray: the shell's widget-page-control capability grants core:tray /
// core:menu / core:window / core:app to loopback pages, and withGlobalTauri exposes
// window.__TAURI__. We detect that environment and build a TrayIcon with a
// Show/Hide/Quit menu (left click toggles the window). In a normal browser
// __TAURI__ is absent and this module is a strict no-op; every failure degrades to
// a single debug line — the tray must never break the page.

import { getLocalePlugin, resolveBrowserLocale } from "./i18n/registry.ts";
import { translateMessage } from "./i18n/format.ts";
import type { Locale } from "./i18n/types.ts";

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
  core?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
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

/** The page locale for tray labels: an explicit value wins, else the pi-web UI
 * language (`pi-locale`), the document language, the browser. */
function trayLocale(explicit?: string | null): Locale {
  const value = String(explicit ?? "").trim();
  if (value) return resolveBrowserLocale([value]);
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
  return resolveBrowserLocale(detected ? [detected] : []);
}

/** One label through the shared pi-web i18n packs (English fallback). */
function trayText(key: "tray.show" | "tray.hide" | "tray.home" | "tray.quit", locale?: string | null): string {
  const current = trayLocale(locale);
  const dictionaries: Record<string, Record<string, string>> = {};
  for (const id of [current, "en"]) {
    const plugin = getLocalePlugin(id);
    if (plugin) dictionaries[id] = plugin.messages as unknown as Record<string, string>;
  }
  return translateMessage(current, key, dictionaries);
}

/** The fixed tray menu. Kept as pure data so it is unit-testable. */
export function buildTrayMenuSpec(locale?: string | null): TrayMenuSpec[] {
  return [
    { id: `${TRAY_ID}-show`, text: trayText("tray.show", locale) },
    { id: `${TRAY_ID}-hide`, text: trayText("tray.hide", locale) },
    { id: `${TRAY_ID}-home`, text: trayText("tray.home", locale) },
    { id: `${TRAY_ID}-quit`, text: trayText("tray.quit", locale) },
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
  } else if (spec.id.endsWith("-home")) {
    // The shell knows the launcher address; the page only asks to go home.
    try {
      await tauri.core?.invoke?.("app_home");
    } catch (error) {
      console.debug("[widget-tray] home unavailable:", error);
    }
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
