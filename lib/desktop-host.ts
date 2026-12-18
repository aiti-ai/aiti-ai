// Native host identity for pi-web pages running inside the desktop shell.
//
// A browser never exposes the machine's hostname, and that is by design: the
// page sandbox has no business knowing which computer it is on. The desktop
// shell (aiti-desktop-widget, Tauri) is different: it runs as a native process
// on the same machine and can answer a few read-only OS questions through
// `tauri-plugin-os`. This module collects them once and publishes them on a
// global that the devtools host protocol folds into its device record, so the
// bridge and the device-pair panel can show which desktop a page belongs to.
//
// Boundaries:
// - Only loopback pages get core/plugin permissions from the shell's
//   capability, so only they can invoke the plugin at all. Remote URLs get no
//   answer; this module is a strict no-op there.
// - Nothing is persisted and nothing leaves the local bridge beyond the device
//   fields the bridge already stores. No username, machine id or MAC address.
// - Every failure degrades to "no host fields", never to a broken page.
//
// Plain browsers keep the old behavior: `window.__TAURI__` is absent, so the
// module resolves to null and the bridge record simply has no `host`.

import { isTauriLoopbackPage } from "./widget-tray";

/** Global read by packages/aiti-devtools-core/src/host-protocol.js. */
export const DESKTOP_HOST_GLOBAL = "__AITI_DESKTOP_HOST__";

/** Fired after the global is written, so an already-registered page re-registers. */
export const DESKTOP_HOST_READY_EVENT = "aiti-desktop-host-ready";

export interface DesktopHost {
  hostname?: string;
  platform?: string;
  arch?: string;
  osVersion?: string;
  shell: string;
  shellVersion?: string;
}

interface TauriCoreLike {
  core?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
  app?: { getVersion?: () => Promise<string> };
}

/** tauri-plugin-os injects these synchronously (only hostname/locale are IPC
 * commands); reading them avoids invokes that would always fail. */
interface TauriOsInternals {
  platform?: string;
  arch?: string;
  version?: string;
  family?: string;
  os_type?: string;
}

type Scope = { __TAURI__?: TauriCoreLike; __TAURI_OS_PLUGIN_INTERNALS__?: TauriOsInternals } | undefined;

function clean(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Read the host identity from the shell. `invoke` is injected instead of read
 * from the window so the contract is unit-testable without a Tauri runtime.
 * Returns null when this is not a loopback shell page or every read failed.
 */
export async function collectDesktopHost(options: {
  scope: Scope;
  /** Same-origin top window: the plugin's init global is injected in the main
   * frame, while the AI window that reports the device may be a frame. */
  topScope?: Scope;
  href: string;
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  appVersion?: () => Promise<unknown>;
}): Promise<DesktopHost | null> {
  const { scope, href } = options;
  if (!isTauriLoopbackPage(scope, href)) return null;
  const invoke = options.invoke ?? scope?.__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") return null;
  const read = async (command: string): Promise<string | undefined> => {
    try {
      return clean(await invoke(command));
    } catch {
      return undefined;
    }
  };
  // Only hostname/locale are IPC commands; platform/arch/version come from the
  // plugin's synchronous init global.
  const internals = scope?.__TAURI_OS_PLUGIN_INTERNALS__ ?? options.topScope?.__TAURI_OS_PLUGIN_INTERNALS__;
  const hostname = await read("plugin:os|hostname");
  const platform = clean(internals?.platform);
  const arch = clean(internals?.arch);
  const osVersion = clean(internals?.version);
  if (!hostname && !platform && !arch) return null;
  let shellVersion: string | undefined;
  const appVersion = options.appVersion ?? scope?.__TAURI__?.app?.getVersion;
  if (typeof appVersion === "function") {
    try {
      shellVersion = clean(await appVersion());
    } catch {
      shellVersion = undefined;
    }
  }
  return {
    ...(hostname ? { hostname } : {}),
    ...(platform ? { platform } : {}),
    ...(arch ? { arch } : {}),
    ...(osVersion ? { osVersion } : {}),
    shell: "aiti-desktop-widget",
    ...(shellVersion ? { shellVersion } : {}),
  };
}

let pending: Promise<void> | null = null;

/** Idempotent entry point for AppShell. Resolves once; never throws. */
export function initDesktopHost(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (!pending) {
    pending = (async () => {
      let topScope: Scope;
      try {
        topScope = window.top as unknown as Scope;
      } catch {
        topScope = undefined; // cross-origin top: no internals to read
      }
      const host = await collectDesktopHost({
        scope: window as unknown as Scope,
        topScope,
        href: window.location.href,
      });
      if (!host) return;
      (window as unknown as Record<string, unknown>)[DESKTOP_HOST_GLOBAL] = host;
      window.dispatchEvent(new Event(DESKTOP_HOST_READY_EVENT));
    })().catch((error) => {
      console.debug("[desktop-host] unavailable:", error);
    });
  }
  return pending;
}
