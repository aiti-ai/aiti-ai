/**
 * ui-env — integration with the aiti-ui-env extension's virtual display/VNC.
 *
 * When a scene asks to run on the virtual VNC (`target.display: "vnc"`), we call the
 * ui-env extension over loopback: start Xvfb/openbox + a VNC instance, resolve the
 * DISPLAY env (DISPLAY/XAUTHORITY/DBUS/…), and hand that env to the Playwright child.
 * The browser must be headed on that display (headless chromium has no visible window
 * to operate/watch through VNC).
 */
export type DisplayMode = "host" | "vnc" | `vnc:${number}`;

export interface MonitorRect { x: number; y: number; w: number; h: number }

export interface VirtualDisplay {
  display: string;
  displayNum?: number;
  /** Windows: the monitor rectangle (capture region / window position). */
  monitor?: MonitorRect;
  /** Which display model produced this environment. */
  platform?: "linux" | "windows";
  env: Record<string, string>;
  warnings: string[];
}

/** `"x,y,w,h"` (UI_ENV_MONITOR_RECT) → rect; null when malformed. */
export function parseMonitorRect(raw: unknown): MonitorRect | null {
  const m = /^(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const [, x, y, w, h] = m.map(Number);
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** `host` | `vnc` | `vnc:<1..65535>` (null when the value is not a display spec). */
export function parseDisplayMode(raw: unknown): DisplayMode | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const value = String(raw);
  if (value === "host" || value === "vnc") return value;
  const m = /^vnc:(\d{1,5})$/.exec(value);
  if (!m) return null;
  const num = Number(m[1]);
  return num > 0 && num <= 65535 ? (`vnc:${num}` as const) : null;
}

export function displayNumber(mode: DisplayMode): number | undefined {
  return mode.startsWith("vnc:") ? Number(mode.slice(4)) : undefined;
}

export function uiEnvBase(explicit?: string): string {
  if (explicit) return explicit.replace(/\/+$/, "");
  if (process.env.AITI_UI_ENV_API) return process.env.AITI_UI_ENV_API.replace(/\/+$/, "");
  const port = process.env.PORT || process.env.PI_WEB_PORT || "3000";
  const basePath = (process.env.PI_WEB_BASE_PATH || "").replace(/\/+$/, "");
  return `http://127.0.0.1:${port}${basePath}`;
}

async function call(base: string, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<Record<string, any>> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), init.timeoutMs ?? 60_000);
  try {
    const res = await fetch(base + path, {
      method: init.method || (init.body !== undefined ? "POST" : "GET"),
      headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: ac.signal,
    });
    const text = await res.text();
    let json: Record<string, any>;
    try { json = JSON.parse(text); } catch {
      throw new Error(`aiti-ui-env returned non-JSON (${res.status}); is the extension installed/enabled? ${text.slice(0, 120)}`);
    }
    if (!res.ok && json.ok !== true) return { ...json, ok: false, httpStatus: res.status };
    return json;
  } finally {
    clearTimeout(timer);
  }
}

const inflight = new Map<string, Promise<VirtualDisplay>>();

/** Ensure one virtual display + VNC instance, then return its launch env.
 *  Concurrent calls are deduplicated PER display, not globally: two projects may
 *  record on :200 and :201 at the same time. */
export function ensureVirtualDisplay(mode: DisplayMode = "vnc", base?: string): Promise<VirtualDisplay> {
  const root = uiEnvBase(base);
  const key = root + "|" + mode;
  const running = inflight.get(key);
  if (running) return running;
  const requested = displayNumber(mode);
  const p = (async (): Promise<VirtualDisplay> => {
    const headless = await call(root, "/api/extensions/aiti-ui-env/headless", {
      body: requested === undefined ? { action: "start" } : { action: "start", num: requested },
    });
    if (!headless.ok) {
      throw new Error(`aiti-ui-env virtual display failed: ${headless.error || headless.hint || "unknown error"}`);
    }
    const resolved = await call(root, "/api/extensions/aiti-ui-env/resolve", {
      body: requested === undefined ? { prefer: "headless" } : { prefer: "headless", display: requested },
    });
    // Linux resolves a DISPLAY; Windows resolves a monitor (no DISPLAY exists there).
    if (!resolved.ok || resolved.target !== "headless" || (!resolved.env?.DISPLAY && !resolved.env?.UI_ENV_MONITOR)) {
      throw new Error(`aiti-ui-env cannot resolve a headless display (target=${resolved.target ?? "?"}): ${resolved.error || resolved.hint || "unknown"}`);
    }
    const monitorNum = String(resolved.env?.UI_ENV_MONITOR || "").trim();
    const monitor = parseMonitorRect(resolved.env?.UI_ENV_MONITOR_RECT) || undefined;
    const display = monitorNum ? `monitor:#${monitorNum}` : String(resolved.env.DISPLAY);
    const displayNum = monitorNum ? Number(monitorNum) : Number(/:([0-9]+)/.exec(display)?.[1] || 0);
    if (!monitorNum) {
      // Reuse a VNC instance on the SAME display: ui-env reuses one per screen, and a
      // VNC pointed at a different display would show an empty desktop. Match displayNum.
      const matches = (status: Record<string, any> | null): boolean => {
        const list = Array.isArray(status?.vnc?.instances) ? status.vnc.instances : [];
        return list.some((i: any) => Number(i?.displayNum) === displayNum || String(i?.display || "") === display);
      };
      let status = await call(root, "/api/extensions/aiti-ui-env/status?refresh=1").catch(() => null);
      if (!matches(status)) {
        const vnc = await call(root, "/api/extensions/aiti-ui-env/vnc", { body: { action: "start", displayNum: displayNum || undefined } });
        const msg = String(vnc.message || "");
        if (!vnc.ok && /启动失败|失败/.test(msg)) throw new Error(`aiti-ui-env VNC failed: ${msg}`);
        status = await call(root, "/api/extensions/aiti-ui-env/status?refresh=1").catch(() => null);
      }
      if (status && !matches(status)) {
        throw new Error(`aiti-ui-env VNC instance is not running for ${display} (enable behavior.vnc or start it from the UI Environment panel)`);
      }
    }
    // Only pass display-related variables into the Playwright child — never override
    // HOME/PATH/USER etc. from another environment snapshot.
    const keys = [
      "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE",
      "GTK_MODULES", "QT_ACCESSIBILITY", "NO_AT_BRIDGE", "UI_ENV_VNC_PORT", "UI_ENV_VNC_WEB_PORT",
      "GDK_BACKEND", "WAYLAND_DISPLAY",
      "UI_ENV_MONITOR", "UI_ENV_MONITOR_ID", "UI_ENV_MONITOR_RECT", "UI_ENV_MONITOR_RESOLUTION", "UI_ENV_DISPLAY_NUM",
    ];
    const env: Record<string, string> = {};
    for (const k of keys) {
      if (typeof resolved.env[k] === "string") env[k] = String(resolved.env[k]);
    }
    return {
      display,
      ...(displayNum ? { displayNum } : {}),
      ...(monitor ? { monitor } : {}),
      platform: monitorNum ? "windows" : "linux",
      env,
      warnings: Array.isArray(resolved.warnings) ? resolved.warnings.map(String) : [],
    };
  })().finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
  inflight.set(key, p);
  return p;
}
