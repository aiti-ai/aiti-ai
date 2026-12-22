import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { serializeByKey } from "./key-serializer.ts";

/**
 * Per-session display binding for Linux/X11 virtual screens.
 *
 * The binding is host state, not extension state: the bash tool and the MCP stdio
 * transport read it at spawn time, before an agent could call an extension tool.
 * The extension writes it through `/api/sessions/[id]/display`; this module is the
 * only reader/writer of the file.
 *
 * Windows and macOS have a single system desktop, so their environment resolver
 * returns an empty object and the API rejects numeric bindings.
 */

export const SESSION_DISPLAY_VERSION = 1;
const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 500;
const QUEUE_KEY = Symbol.for("pi-web:session-display-write-queue");

/** `win:<n>` binds a session to a Windows monitor (n = 1-based monitor index);
 *  plain numbers are X11 screen numbers (Linux only). */
export type SessionDisplay = "default" | "sys" | number | `win:${number}`;

interface SessionDisplayEntry {
  display: SessionDisplay;
  /** Captured real-desktop env for display="sys" (DISPLAY/XAUTHORITY/wayland keys). */
  env?: Record<string, string>;
  updatedAt: string;
}

const SYS_ENV_KEYS = [
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE",
] as const;

/** Keys a Windows monitor binding may carry (no DISPLAY: Windows has no per-process display). */
export const WIN_ENV_KEYS = [
  "UI_ENV_MONITOR", "UI_ENV_MONITOR_ID", "UI_ENV_MONITOR_RECT",
  "UI_ENV_MONITOR_RESOLUTION", "UI_ENV_DISPLAY_NUM", "UI_ENV_VIRTUAL_DISPLAY",
] as const;

export function isWinDisplay(value: unknown): value is `win:${number}` {
  return typeof value === "string" && /^win:\d+$/.test(value);
}

interface SessionDisplayFile {
  version: number;
  sessions: Record<string, SessionDisplayEntry>;
}

export function getSessionDisplayPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-session-display.json");
}

export function multiDisplaySupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux";
}

/** Platforms where a session can be bound to a specific display/monitor. */
export function monitorBindingSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" || platform === "win32";
}

export function validSessionDisplay(value: unknown): value is SessionDisplay {
  if (value === "default" || value === "sys") return true;
  if (isWinDisplay(value)) {
    const n = Number(value.slice(4));
    return Number.isInteger(n) && n >= 1 && n <= 64;
  }
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

function emptyFile(): SessionDisplayFile {
  return { version: SESSION_DISPLAY_VERSION, sessions: {} };
}

function readFile(agentDir: string): SessionDisplayFile {
  const path = getSessionDisplayPath(agentDir);
  let text: string;
  try {
    if (!existsSync(path)) return emptyFile();
    text = readFileSync(path, "utf8");
    if (text.length > MAX_BYTES) throw new Error("session display file is too large");
    const parsed = JSON.parse(text) as { version?: unknown; sessions?: unknown };
    if (!parsed || typeof parsed !== "object" || !parsed.sessions || typeof parsed.sessions !== "object") {
      return emptyFile();
    }
    const sessions: Record<string, SessionDisplayEntry> = {};
    for (const [id, raw] of Object.entries(parsed.sessions as Record<string, unknown>)) {
      if (!id || !raw || typeof raw !== "object") continue;
      const entry = raw as { display?: unknown; env?: unknown; updatedAt?: unknown };
      if (!validSessionDisplay(entry.display)) continue;
      const env: Record<string, string> = {};
      const keepKeys = entry.display === "sys" ? SYS_ENV_KEYS : isWinDisplay(entry.display) ? WIN_ENV_KEYS : null;
      if (keepKeys && entry.env && typeof entry.env === "object") {
        for (const key of keepKeys) {
          const value = (entry.env as Record<string, unknown>)[key];
          if (typeof value === "string") env[key] = value;
        }
      }
      sessions[id] = {
        display: entry.display,
        ...((entry.display === "sys" || isWinDisplay(entry.display)) && Object.keys(env).length ? { env } : {}),
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date(0).toISOString(),
      };
    }
    return { version: SESSION_DISPLAY_VERSION, sessions };
  } catch {
    return emptyFile();
  }
}

function writeFile(agentDir: string, file: SessionDisplayFile): void {
  mkdirSync(agentDir, { recursive: true });
  const path = getSessionDisplayPath(agentDir);
  try {
    if (existsSync(path)) {
      const raw = readFileSync(path, "utf8");
      if (raw.length > MAX_BYTES) throw new Error("too large");
      JSON.parse(raw);
    }
  } catch {
    // An unreadable/oversized/corrupt file is set aside, never overwritten in place.
    try { renameSync(path, `${path}.corrupt-${Date.now()}`); } catch { /* best effort */ }
  }
  writePrivateFileAtomicSync(path, JSON.stringify(file, null, 2));
}

function prune(file: SessionDisplayFile): void {
  const entries = Object.entries(file.sessions);
  if (entries.length <= MAX_ENTRIES) return;
  entries.sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt));
  file.sessions = Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

/** Current binding for one session; `default` when the file has no entry. */
export function sessionDisplay(agentDir: string, sessionId: string): SessionDisplay {
  if (!sessionId) return "default";
  const file = readFile(agentDir);
  return file.sessions[sessionId]?.display ?? "default";
}

/** Set (or clear, with `default`) one session's binding. Serialized per agent dir. */
export function setSessionDisplay(
  agentDir: string,
  sessionId: string,
  display: SessionDisplay,
  env?: Record<string, string>,
): Promise<SessionDisplay> {
  return serializeByKey(QUEUE_KEY, agentDir, async () => {
    const file = readFile(agentDir);
    if (display === "default") delete file.sessions[sessionId];
    else {
      const kept: Record<string, string> = {};
      const keepKeys = display === "sys" ? SYS_ENV_KEYS : isWinDisplay(display) ? WIN_ENV_KEYS : null;
      if (keepKeys) {
        for (const key of keepKeys) {
          if (typeof env?.[key] === "string") kept[key] = env[key];
        }
      }
      file.sessions[sessionId] = { display, ...(Object.keys(kept).length ? { env: kept } : {}), updatedAt: new Date().toISOString() };
    }
    prune(file);
    writeFile(agentDir, file);
    return display;
  });
}

/** True while the display has an X socket and the extension's auth file. */
export function displayRunning(display: number): boolean {
  return existsSync(`/tmp/.X11-unix/X${display}`) && existsSync(`/tmp/ui-env-${display}/Xauthority`);
}

/**
 * Merge display keys into a spawn environment. An empty value removes the key
 * (used for WAYLAND_DISPLAY so an inherited Wayland session cannot win).
 */
export function applyDisplayEnvironment(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === "") delete out[key];
    else out[key] = value;
  }
  return out;
}

/** Environment for one Xvfb screen (the numeric branch of sessionDisplayEnvironment). */
export function virtualDisplayEnvironment(num: number, processEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const bus = `/tmp/ui-env-${num}/bus`;
  const env: Record<string, string> = {
    DISPLAY: `:${num}`,
    XAUTHORITY: `/tmp/ui-env-${num}/Xauthority`,
    XDG_RUNTIME_DIR: `/tmp/ui-env-${num}/runtime`,
    XDG_SESSION_TYPE: "x11",
    GDK_BACKEND: "x11",
    WAYLAND_DISPLAY: "",
    QT_ACCESSIBILITY: "1",
    NO_AT_BRIDGE: "0",
    UI_ENV_DISPLAY_NUM: String(num),
  };
  if (existsSync(bus)) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`;
  const gtk = processEnv.GTK_MODULES || "";
  env.GTK_MODULES = ["atk-bridge", gtk].filter(Boolean).join(":");
  return env;
}

/**
 * Normalize a captured real-desktop environment the way the spawn reader consumes
 * it: only the display keys survive, an X11 desktop never inherits a headless
 * Wayland pointer, and XDG_SESSION_TYPE follows what is actually there.
 * Empty = nothing usable was captured.
 */
export function systemDesktopEnvironment(raw: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SYS_ENV_KEYS) {
    const value = raw[key];
    if (typeof value === "string") out[key] = value;
  }
  if (!out.DISPLAY && !out.WAYLAND_DISPLAY) return {};
  if (!out.WAYLAND_DISPLAY) out.WAYLAND_DISPLAY = "";
  out.XDG_SESSION_TYPE = out.WAYLAND_DISPLAY ? "wayland" : "x11";
  return out;
}

/**
 * The environment for a session bound to a virtual display.
 *
 * `displayRunning()` is intentionally not required here: a binding is an explicit
 * user choice, and a silent fallback to another screen would make tests look at
 * the wrong desktop. The panel disables stopped displays instead.
 */
export function sessionDisplayEnvironment(
  agentDir: string,
  sessionId: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (!monitorBindingSupported(platform) || !sessionId) return {};
  const display = sessionDisplay(agentDir, sessionId);
  if (display === "default") return {};
  if (isWinDisplay(display)) {
    if (platform !== "win32") return {};
    const entry = readFile(agentDir).sessions[sessionId];
    const env = entry?.env || {};
    const out: Record<string, string> = {};
    for (const key of WIN_ENV_KEYS) {
      if (typeof env[key] === "string") out[key] = env[key];
    }
    if (!out.UI_ENV_MONITOR) out.UI_ENV_MONITOR = display.slice(4);
    return out;
  }
  if (typeof display === "number" && platform !== "linux") return {};
  if (display === "sys") {
    const entry = readFile(agentDir).sessions[sessionId];
    return systemDesktopEnvironment(entry?.env || {});
  }
  return virtualDisplayEnvironment(display);
}
/**
 * The per-session command environment merged into every command subprocess
 * (bash / PowerShell / stdio MCP): the display binding plus `AITI_SESSION_ID`,
 * so hooks and scripts can identify which session is running them. This is the
 * ONLY place the session id is written into a subprocess environment.
 */
export function sessionCommandEnvironment(
  agentDir: string,
  sessionId: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env = sessionDisplayEnvironment(agentDir, sessionId, platform);
  if (!sessionId) return env;
  return { ...env, AITI_SESSION_ID: sessionId };
}
