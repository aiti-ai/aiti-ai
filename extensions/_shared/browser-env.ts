/**
 * browser-env — global + per-session browser selection (host and extensions).
 *
 * Settings live in `<agentDir>/pi-web-browser.json` so the host (MCP transport,
 * session env), aiti-ui-env (picker/download manager), video-studio, aiti-ppt and
 * external agent spawn env all read the same state. Pure Node builtins only.
 *
 * Choice tokens: auto | msedge | chrome | chromium | firefox | custom:<id>.
 * Per-session value "default" follows the global default.
 */
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, win32 as winPath, posix as posixPath } from "node:path";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { agentDir as resolveAgentDir, normalizeUserPath } from "./paths.ts";

export const BROWSER_CHOICES = ["auto", "msedge", "chrome", "chromium", "firefox"] as const;
export type BuiltinBrowserChoice = (typeof BROWSER_CHOICES)[number];
export type BrowserChoice = BuiltinBrowserChoice | `custom:${string}`;
export type SessionBrowserChoice = "default" | BrowserChoice;
export type BrowserFamily = "chromium" | "firefox" | "webkit";

export interface CustomBrowserEntry {
  id: string;
  label: string;
  path: string;
  family: BrowserFamily;
  version?: string;
  addedAt: string;
}

export interface SessionBrowserEntry {
  browser?: BrowserChoice;
  headed?: boolean;
  updatedAt: string;
}

export interface BrowserSettings {
  version: 1;
  default: BrowserChoice;
  /** Explicit global headed-window toggle. undefined = follow startup env / default headless. */
  headed?: boolean;
  custom: CustomBrowserEntry[];
  sessions: Record<string, SessionBrowserEntry>;
}

export const BROWSER_ENV_KEYS = [
  "AITI_BROWSER",
  "AITI_BROWSER_EXECUTABLE",
  "PLAYWRIGHT_MCP_BROWSER",
  "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
  "AITI_BROWSER_HEADLESS",
  "PLAYWRIGHT_MCP_HEADLESS",
] as const;

const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 500;
const QUEUE_KEY = Symbol.for("pi-web:browser-settings-write-queue");
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

type CustomInput = { label?: unknown; path?: unknown; family?: unknown; version?: unknown };

export class BrowserSettingsError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "BrowserSettingsError";
    this.code = code;
    this.status = status;
  }
}

export class BrowserUnavailableError extends Error {
  code = "browser_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "BrowserUnavailableError";
  }
}

function emptySettings(): BrowserSettings {
  return { version: 1, default: "auto", custom: [], sessions: {} };
}

export function getBrowserSettingsPath(agentDir: string = resolveAgentDir()): string {
  return join(agentDir, "pi-web-browser.json");
}

function validFamily(value: unknown): value is BrowserFamily {
  return value === "chromium" || value === "firefox" || value === "webkit";
}

export function isBuiltinBrowserChoice(value: unknown): value is BuiltinBrowserChoice {
  return typeof value === "string" && (BROWSER_CHOICES as readonly string[]).includes(value);
}

export function customIdOf(choice: unknown): string | null {
  if (typeof choice !== "string" || !choice.startsWith("custom:")) return null;
  const id = choice.slice("custom:".length);
  return CUSTOM_ID_RE.test(id) ? id : null;
}

export function validBrowserChoice(value: unknown): value is BrowserChoice {
  if (isBuiltinBrowserChoice(value)) return true;
  return customIdOf(value) !== null;
}

export function validSessionBrowserChoice(value: unknown): value is SessionBrowserChoice {
  return value === "default" || validBrowserChoice(value);
}

function normalizeCustom(raw: unknown): CustomBrowserEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && CUSTOM_ID_RE.test(r.id) ? r.id : null;
  const path = typeof r.path === "string" && r.path.trim() ? r.path.trim() : null;
  if (!id || !path || !validFamily(r.family)) return null;
  const label = typeof r.label === "string" && r.label.trim() ? r.label.trim().slice(0, 80) : basename(path);
  const version = typeof r.version === "string" && r.version.trim() ? r.version.trim().slice(0, 64) : undefined;
  const addedAt = typeof r.addedAt === "string" ? r.addedAt : new Date(0).toISOString();
  return { id, label, path, family: r.family, ...(version ? { version } : {}), addedAt };
}

function readFile(agentDir: string): BrowserSettings {
  const path = getBrowserSettingsPath(agentDir);
  let text: string;
  try {
    if (!existsSync(path)) return emptySettings();
    text = readFileSync(path, "utf8");
    if (text.length > MAX_BYTES) return emptySettings();
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return emptySettings();
    const out = emptySettings();
    const customRaw = Array.isArray(parsed.custom) ? parsed.custom : [];
    const customIds = new Set<string>();
    for (const item of customRaw) {
      const entry = normalizeCustom(item);
      if (!entry || customIds.has(entry.id)) continue;
      customIds.add(entry.id);
      out.custom.push(entry);
    }
    const validForFile = (v: unknown): v is BrowserChoice =>
      isBuiltinBrowserChoice(v) || (customIdOf(v) !== null && customIds.has(customIdOf(v) as string));
    if (validForFile(parsed.default)) out.default = parsed.default;
    if (typeof parsed.headed === "boolean") out.headed = parsed.headed;
    const sessionsRaw = parsed.sessions;
    if (sessionsRaw && typeof sessionsRaw === "object" && !Array.isArray(sessionsRaw)) {
      for (const [id, raw] of Object.entries(sessionsRaw as Record<string, unknown>)) {
        if (!id || !raw || typeof raw !== "object") continue;
        const entry = raw as Record<string, unknown>;
        const browser = validForFile(entry.browser) ? entry.browser : undefined;
        const headed = typeof entry.headed === "boolean" ? entry.headed : undefined;
        if (browser === undefined && headed === undefined) continue;
        const next: SessionBrowserEntry = {
          ...(browser !== undefined ? { browser } : {}),
          ...(headed !== undefined ? { headed } : {}),
          updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date(0).toISOString(),
        };
        out.sessions[id] = next;
      }
    }
    pruneSessions(out);
    return out;
  } catch {
    return emptySettings();
  }
}

function pruneSessions(settings: BrowserSettings): void {
  const entries = Object.entries(settings.sessions);
  if (entries.length <= MAX_ENTRIES) return;
  entries.sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt));
  settings.sessions = Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

function writeFile(agentDir: string, settings: BrowserSettings): void {
  mkdirSync(agentDir, { recursive: true });
  const path = getBrowserSettingsPath(agentDir);
  try {
    if (existsSync(path)) {
      const raw = readFileSync(path, "utf8");
      if (raw.length > MAX_BYTES) throw new Error("too large");
      JSON.parse(raw);
    }
  } catch {
    // Keep an unreadable/oversized/corrupt file aside instead of overwriting it in place.
    try { renameSync(path, `${path}.corrupt-${Date.now()}`); } catch { /* best effort */ }
  }
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

function withQueue<T>(agentDir: string, fn: () => T | Promise<T>): Promise<T> {
  const g = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;
  if (!g[QUEUE_KEY]) g[QUEUE_KEY] = new Map();
  const map = g[QUEUE_KEY] as Map<string, Promise<unknown>>;
  const key = getBrowserSettingsPath(agentDir);
  const prev = map.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  map.set(key, next.catch(() => undefined));
  return next;
}

export function readBrowserSettings(agentDir: string = resolveAgentDir()): BrowserSettings {
  return readFile(agentDir);
}

/** Strip one or more composite prefixes (claude:<id>, codex:<id>, doubled prefixes). */
export function nativeBrowserSessionId(value: string): string {
  let v = String(value || "").trim();
  if (!v) return "";
  const colon = v.indexOf(":");
  if (colon <= 0) return v;
  const prefix = `${v.slice(0, colon)}:`;
  let native = v.slice(colon + 1);
  while (native.startsWith(prefix)) native = native.slice(prefix.length);
  return native || v;
}

/** Find the stored binding for a session id, accepting native ids and unique ":<native>" suffixes.
 *  An entry may carry a browser choice, a headed override, or both. */
export function findSessionBrowserEntry(
  settings: BrowserSettings,
  sessionId?: string | null,
  field: "any" | "browser" | "headed" = "any",
): { key: string; browser?: BrowserChoice; headed?: boolean; updatedAt: string } | null {
  if (!sessionId) return null;
  const id = String(sessionId).trim();
  if (!id) return null;
  const hasBinding = (entry: SessionBrowserEntry) => field === "browser"
    ? validBrowserChoice(entry.browser)
    : field === "headed"
      ? typeof entry.headed === "boolean"
      : validBrowserChoice(entry.browser) || typeof entry.headed === "boolean";
  const shape = (key: string, entry: SessionBrowserEntry) => ({
    key,
    ...(validBrowserChoice(entry.browser) ? { browser: entry.browser } : {}),
    ...(typeof entry.headed === "boolean" ? { headed: entry.headed } : {}),
    updatedAt: entry.updatedAt,
  });
  const exact = settings.sessions[id];
  if (exact && hasBinding(exact)) return shape(id, exact);
  const native = nativeBrowserSessionId(id);
  if (!native) return null;
  const matches = Object.entries(settings.sessions).filter(([key, entry]) =>
    hasBinding(entry)
    && (key === native
      || key.endsWith(`:${native}`)
      || nativeBrowserSessionId(key) === native));
  if (!matches.length) return null;
  matches.sort((a, b) => String(b[1].updatedAt || "").localeCompare(String(a[1].updatedAt || "")));
  const [key, entry] = matches[0];
  return shape(key, entry);
}

/** Find the stored browser-choice binding for a session id (accepts native/composite aliases). */
export function findSessionBrowserBinding(
  settings: BrowserSettings,
  sessionId?: string | null,
): { key: string; browser: BrowserChoice; updatedAt: string } | null {
  const entry = findSessionBrowserEntry(settings, sessionId, "browser");
  if (!entry || !entry.browser || !validBrowserChoice(entry.browser)) return null;
  return { key: entry.key, browser: entry.browser, updatedAt: entry.updatedAt };
}

/** Effective choice for a session id that may be native or composite (alias-aware). */
export function effectiveBrowserChoiceForSessionId(
  settings: BrowserSettings,
  sessionId?: string | null,
): { choice: BrowserChoice; source: "session" | "global" } {
  const match = findSessionBrowserBinding(settings, sessionId);
  if (match) return { choice: match.browser, source: "session" };
  return { choice: settings.default, source: "global" };
}

/** Move a session binding from provisional/native aliases to the real backend id. */
export function relocateSessionBrowserBinding(
  agentDir: string,
  fromIds: Array<string | undefined | null>,
  toId: string | undefined | null,
): Promise<boolean> {
  const target = String(toId || "").trim();
  const sources = [...new Set(fromIds.map((v) => String(v || "").trim()).filter((v) => v && v !== target))];
  if (!target || !sources.length) return Promise.resolve(false);
  return withQueue(agentDir, () => {
    const settings = readFile(agentDir);
    if (settings.sessions[target]) return false;
    const hit = sources.find((key) => {
      const entry = settings.sessions[key];
      return !!entry && (validBrowserChoice(entry.browser) || typeof entry.headed === "boolean");
    });
    if (!hit) return false;
    const entry = settings.sessions[hit];
    delete settings.sessions[hit];
    settings.sessions[target] = {
      ...(validBrowserChoice(entry.browser) ? { browser: entry.browser } : {}),
      ...(typeof entry.headed === "boolean" ? { headed: entry.headed } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeFile(agentDir, settings);
    return true;
  });
}

/** Effective choice for a session (session override when present, else global default). */
export function effectiveBrowserChoice(
  settings: BrowserSettings,
  sessionId?: string | null,
): { choice: BrowserChoice; source: "session" | "global" } {
  if (sessionId) {
    const entry = settings.sessions[sessionId];
    if (entry && validBrowserChoice(entry.browser)) return { choice: entry.browser, source: "session" };
  }
  return { choice: settings.default, source: "global" };
}


function parseHeadlessFlag(value: unknown): boolean | null {
  const s = String(value ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "headless"].includes(s)) return true;
  if (["0", "false", "no", "headed"].includes(s)) return false;
  return null;
}

/** Startup env headed override (null = not set). AITI_BROWSER_HEADLESS is headless=1/0;
 *  PLAYWRIGHT_MCP_HEADLESS uses Playwright MCP's true/false convention. */
export function envHeadedFromEnv(env: NodeJS.ProcessEnv = process.env): boolean | null {
  const a = parseHeadlessFlag(env.AITI_BROWSER_HEADLESS);
  if (a !== null) return !a;
  const m = parseHeadlessFlag(env.PLAYWRIGHT_MCP_HEADLESS);
  if (m !== null) return !m;
  return null;
}

/** Effective headed-window setting: session override > global explicit > startup env > headless. */
export function effectiveBrowserHeaded(
  settings: BrowserSettings,
  sessionId?: string | null,
  opts: { env?: NodeJS.ProcessEnv } = {},
): { headed: boolean; source: "session" | "global" | "env" | "default" } {
  if (sessionId) {
    const entry = findSessionBrowserEntry(settings, sessionId, "headed");
    if (entry && typeof entry.headed === "boolean") return { headed: entry.headed, source: "session" };
  }
  if (typeof settings.headed === "boolean") return { headed: settings.headed, source: "global" };
  const envHeaded = envHeadedFromEnv(opts.env ?? process.env);
  if (envHeaded !== null) return { headed: envHeaded, source: "env" };
  return { headed: false, source: "default" };
}

export function setGlobalBrowser(agentDir: string, value: unknown): Promise<BrowserSettings> {
  return withQueue(agentDir, () => {
    if (!validBrowserChoice(value)) throw new BrowserSettingsError("invalid_browser", "browser must be auto, msedge, chrome, chromium, firefox or custom:<id>");
    const settings = readFile(agentDir);
    if (customIdOf(value) && !settings.custom.some((c) => `custom:${c.id}` === value)) {
      throw new BrowserSettingsError("unknown_custom_browser", `unknown custom browser: ${String(value)}`, 404);
    }
    settings.default = value;
    writeFile(agentDir, settings);
    return settings;
  });
}

export function setSessionBrowser(agentDir: string, sessionId: string, value: unknown): Promise<BrowserSettings> {
  return withQueue(agentDir, () => {
    if (!sessionId) throw new BrowserSettingsError("invalid_session", "session id is required");
    if (!validSessionBrowserChoice(value)) {
      throw new BrowserSettingsError("invalid_browser", "browser must be default, auto, msedge, chrome, chromium, firefox or custom:<id>");
    }
    const settings = readFile(agentDir);
    const existing = settings.sessions[sessionId];
    const headed = existing && typeof existing.headed === "boolean" ? existing.headed : undefined;
    const updatedAt = new Date().toISOString();
    if (value === "default") {
      if (headed !== undefined) settings.sessions[sessionId] = { headed, updatedAt };
      else delete settings.sessions[sessionId];
    } else {
      if (customIdOf(value) && !settings.custom.some((c) => `custom:${c.id}` === value)) {
        throw new BrowserSettingsError("unknown_custom_browser", `unknown custom browser: ${String(value)}`, 404);
      }
      settings.sessions[sessionId] = { browser: value, ...(headed !== undefined ? { headed } : {}), updatedAt };
    }
    pruneSessions(settings);
    writeFile(agentDir, settings);
    return settings;
  });
}

export function setGlobalHeaded(agentDir: string, value: unknown): Promise<BrowserSettings> {
  return withQueue(agentDir, () => {
    let next: boolean | undefined;
    if (value === null || value === undefined || value === "default") next = undefined;
    else if (typeof value === "boolean") next = value;
    else if (value === "true") next = true;
    else if (value === "false") next = false;
    else throw new BrowserSettingsError("invalid_headed", "headed must be true, false or default");
    const settings = readFile(agentDir);
    if (next === undefined) delete settings.headed;
    else settings.headed = next;
    writeFile(agentDir, settings);
    return settings;
  });
}

export function setSessionHeaded(agentDir: string, sessionId: string, value: unknown): Promise<BrowserSettings> {
  return withQueue(agentDir, () => {
    if (!sessionId) throw new BrowserSettingsError("invalid_session", "session id is required");
    let next: boolean | undefined;
    if (value === null || value === undefined || value === "default") next = undefined;
    else if (typeof value === "boolean") next = value;
    else if (value === "true") next = true;
    else if (value === "false") next = false;
    else throw new BrowserSettingsError("invalid_headed", "headed must be true, false or default");
    const settings = readFile(agentDir);
    const existing = settings.sessions[sessionId];
    const updatedAt = new Date().toISOString();
    if (next === undefined) {
      if (existing && validBrowserChoice(existing.browser)) settings.sessions[sessionId] = { browser: existing.browser, updatedAt };
      else delete settings.sessions[sessionId];
    } else {
      settings.sessions[sessionId] = {
        ...(existing && validBrowserChoice(existing.browser) ? { browser: existing.browser } : {}),
        headed: next,
        updatedAt,
      };
    }
    pruneSessions(settings);
    writeFile(agentDir, settings);
    return settings;
  });
}

function validateExecutablePath(rawPath: unknown, platform: NodeJS.Platform): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new BrowserSettingsError("invalid_path", "browser path is required");
  }
  let normalized = normalizeUserPath(rawPath.trim());
  if (platform === "win32") normalized = normalized.replace(/\//g, "\\");
  const absolute = platform === "win32" ? winPath.isAbsolute(normalized) : posixPath.isAbsolute(normalized);
  if (!absolute) throw new BrowserSettingsError("invalid_path", "browser path must be absolute");
  let st;
  try { st = statSync(normalized); } catch { throw new BrowserSettingsError("path_not_found", `browser path does not exist: ${normalized}`, 404); }
  if (!st.isFile()) throw new BrowserSettingsError("not_a_file", `browser path is not a file: ${normalized}`);
  if (platform !== "win32") {
    try { accessSync(normalized, constants.X_OK); } catch { throw new BrowserSettingsError("not_executable", `browser path is not executable: ${normalized}`); }
  }
  return normalized;
}

function inferFamily(path: string): BrowserFamily {
  const lower = path.toLowerCase();
  if (lower.includes("firefox")) return "firefox";
  if (lower.includes("webkit") || lower.includes("safari")) return "webkit";
  return "chromium";
}

export function addCustomBrowser(
  agentDir: string,
  input: CustomInput,
  opts: { exists?: (path: string) => boolean; platform?: NodeJS.Platform } = {},
): Promise<{ settings: BrowserSettings; entry: CustomBrowserEntry }> {
  return withQueue(agentDir, () => {
    const platform = opts.platform ?? process.platform;
    const path = validateExecutablePath(input.path, platform);
    const family = input.family === undefined || input.family === "" || input.family === "auto"
      ? inferFamily(path)
      : validFamily(input.family)
        ? input.family
        : (() => { throw new BrowserSettingsError("invalid_family", "family must be chromium, firefox or webkit"); })();
    const label = typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 80) : basename(path);
    const version = typeof input.version === "string" && input.version.trim() ? input.version.trim().slice(0, 64) : undefined;
    const settings = readFile(agentDir);
    let id = "";
    do { id = `c${Date.now().toString(36)}${randomBytes(2).toString("hex")}`; } while (settings.custom.some((c) => c.id === id));
    const entry: CustomBrowserEntry = { id, label, path, family, ...(version ? { version } : {}), addedAt: new Date().toISOString() };
    settings.custom.push(entry);
    writeFile(agentDir, settings);
    return { settings, entry };
  });
}

export function updateCustomBrowser(
  agentDir: string,
  id: unknown,
  input: CustomInput,
  opts: { platform?: NodeJS.Platform } = {},
): Promise<{ settings: BrowserSettings; entry: CustomBrowserEntry }> {
  return withQueue(agentDir, () => {
    const cid = typeof id === "string" && CUSTOM_ID_RE.test(id) ? id : null;
    if (!cid) throw new BrowserSettingsError("invalid_id", "valid custom browser id is required");
    const settings = readFile(agentDir);
    const existing = settings.custom.find((c) => c.id === cid);
    if (!existing) throw new BrowserSettingsError("unknown_custom_browser", `unknown custom browser: ${cid}`, 404);
    const platform = opts.platform ?? process.platform;
    const path = input.path === undefined || input.path === "" ? existing.path : validateExecutablePath(input.path, platform);
    const family = input.family === undefined || input.family === "" || input.family === "auto"
      ? existing.family
      : validFamily(input.family)
        ? input.family
        : (() => { throw new BrowserSettingsError("invalid_family", "family must be chromium, firefox or webkit"); })();
    const label = typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 80) : existing.label;
    const version = input.version === undefined
      ? existing.version
      : typeof input.version === "string" && input.version.trim()
        ? input.version.trim().slice(0, 64)
        : undefined;
    const entry: CustomBrowserEntry = { ...existing, label, path, family, ...(version ? { version } : {}) };
    if (!version) delete entry.version;
    settings.custom = settings.custom.map((c) => (c.id === cid ? entry : c));
    writeFile(agentDir, settings);
    return { settings, entry };
  });
}

export function removeCustomBrowser(agentDir: string, id: unknown): Promise<BrowserSettings> {
  return withQueue(agentDir, () => {
    const cid = typeof id === "string" && CUSTOM_ID_RE.test(id) ? id : null;
    if (!cid) throw new BrowserSettingsError("invalid_id", "valid custom browser id is required");
    const settings = readFile(agentDir);
    const choice = `custom:${cid}` as const;
    settings.custom = settings.custom.filter((c) => c.id !== cid);
    if (settings.default === choice) settings.default = "auto";
    for (const [sid, entry] of Object.entries(settings.sessions)) {
      if (entry.browser === choice) {
        if (typeof entry.headed === "boolean") settings.sessions[sid] = { headed: entry.headed, updatedAt: entry.updatedAt };
        else delete settings.sessions[sid];
      }
    }
    writeFile(agentDir, settings);
    return settings;
  });
}

// ---------------------------------------------------------------------------
// System browser detection
// ---------------------------------------------------------------------------

export type SystemBrowserKind = "msedge" | "chrome" | "chromium" | "brave" | "vivaldi" | "opera" | "firefox";
export interface SystemBrowserInfo {
  kind: SystemBrowserKind;
  family: "chromium" | "firefox";
  name: string;
  path: string;
}

function browserKindOf(path: string): SystemBrowserKind {
  const lower = path.toLowerCase();
  if (lower.includes("msedge") || /(^|[\\/])microsoft[- ]?edge/.test(lower) || lower.includes("microsoft edge")) return "msedge";
  if (lower.includes("firefox")) return "firefox";
  if (lower.includes("brave")) return "brave";
  if (lower.includes("vivaldi")) return "vivaldi";
  if (lower.includes("opera")) return "opera";
  if (lower.includes("chrome")) return "chrome";
  return "chromium";
}

function browserNameOf(kind: SystemBrowserKind): string {
  if (kind === "msedge") return "Microsoft Edge";
  if (kind === "chrome") return "Google Chrome";
  if (kind === "brave") return "Brave";
  if (kind === "vivaldi") return "Vivaldi";
  if (kind === "opera") return "Opera";
  if (kind === "firefox") return "Mozilla Firefox";
  return "Chromium";
}

function browserFamilyOf(kind: SystemBrowserKind): "chromium" | "firefox" {
  return kind === "firefox" ? "firefox" : "chromium";
}

/** Candidate system browser executables, ordered Edge -> Chrome -> Chromium -> other
 *  common Chromium-based browsers -> Firefox. */
export function systemBrowserCandidates(opts: { platform?: string; env?: NodeJS.ProcessEnv; home?: string } = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform === "win32") {
    const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (!roots.some((r) => r.toLowerCase().includes("program files"))) roots.push("C:\\Program Files (x86)", "C:\\Program Files");
    const out: string[] = [];
    for (const root of roots) out.push(winPath.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
    for (const root of roots) out.push(winPath.join(root, "Google", "Chrome", "Application", "chrome.exe"));
    out.push(winPath.join(env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"));
    for (const root of roots) out.push(winPath.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
    for (const root of roots) out.push(winPath.join(root, "Vivaldi", "Application", "vivaldi.exe"));
    for (const root of roots) out.push(winPath.join(root, "Opera", "launcher.exe"));
    if (env.LOCALAPPDATA) out.push(winPath.join(env.LOCALAPPDATA, "Programs", "Opera", "launcher.exe"));
    for (const root of roots) out.push(winPath.join(root, "Mozilla Firefox", "firefox.exe"));
    return [...new Set(out.filter(Boolean))];
  }
  if (platform === "darwin") {
    const home = opts.home ?? homedir();
    const appDirs = ["/Applications", posixPath.join(home, "Applications")];
    const apps: Array<[string, string]> = [
      ["Microsoft Edge.app", "Microsoft Edge"],
      ["Google Chrome.app", "Google Chrome"],
      ["Chromium.app", "Chromium"],
      ["Brave Browser.app", "Brave Browser"],
      ["Vivaldi.app", "Vivaldi"],
      ["Opera.app", "Opera"],
      ["Firefox.app", "firefox"],
    ];
    const out: string[] = [];
    for (const [app, bin] of apps) for (const dir of appDirs) out.push(posixPath.join(dir, app, "Contents", "MacOS", bin));
    return [...new Set(out)];
  }
  const pathDirs = String(env.PATH || "").split(delimiter).filter(Boolean);
  const dirs = [...new Set(["/usr/bin", "/usr/local/bin", "/snap/bin", ...pathDirs])];
  const out: string[] = [];
  const addNames = (names: string[]) => { for (const name of names) for (const dir of dirs) out.push(posixPath.join(dir, name)); };
  addNames(["microsoft-edge", "microsoft-edge-stable"]);
  out.push("/opt/microsoft/msedge/msedge");
  addNames(["google-chrome", "google-chrome-stable"]);
  out.push("/opt/google/chrome/chrome");
  addNames(["chromium", "chromium-browser"]);
  addNames(["brave-browser", "brave"]);
  out.push("/opt/brave.com/brave/brave-browser");
  addNames(["vivaldi-stable", "vivaldi"]);
  out.push("/opt/vivaldi/vivaldi");
  addNames(["opera"]);
  addNames(["firefox"]);
  out.push("/usr/lib/firefox/firefox", "/snap/bin/firefox");
  return [...new Set(out)];
}

/** Existing system Chromium-family browsers, ordered Edge -> Chrome -> Chromium. */
export function detectSystemBrowsers(opts: { platform?: string; env?: NodeJS.ProcessEnv; exists?: (path: string) => boolean; home?: string } = {}): SystemBrowserInfo[] {
  const exists = opts.exists ?? existsSync;
  const out: SystemBrowserInfo[] = [];
  for (const candidate of systemBrowserCandidates(opts)) {
    if (!exists(candidate)) continue;
    const kind = browserKindOf(candidate);
    const found = out.find((b) => b.kind === kind);
    if (!found) out.push({ kind, family: browserFamilyOf(kind), name: browserNameOf(kind), path: candidate });
  }
  return out;
}

/** Playwright browser cache root candidates (respects PLAYWRIGHT_BROWSERS_PATH). */
export function playwrightCacheRoots(opts: { platform?: string; env?: NodeJS.ProcessEnv; home?: string } = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const explicit = String(env.PLAYWRIGHT_BROWSERS_PATH || "").trim();
  if (explicit && explicit !== "0") return [explicit];
  if (platform === "darwin") return [join(home, "Library", "Caches", "ms-playwright")];
  if (platform === "win32") return [join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "ms-playwright")];
  return [join(home, ".cache", "ms-playwright")];
}

function playwrightExecRelPaths(kind: "chromium" | "firefox", platform: string): string[] {
  if (kind === "chromium") {
    return platform === "win32"
      ? ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"]
      : platform === "darwin"
        ? ["chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium", "chrome-mac-x64/Chromium.app/Contents/MacOS/Chromium"]
        : ["chrome-linux64/chrome", "chrome-linux/chrome"];
  }
  return platform === "win32"
    ? ["firefox/firefox.exe"]
    : platform === "darwin"
      ? ["firefox/Nightly.app/Contents/MacOS/firefox", "firefox/firefox"]
      : ["firefox/firefox"];
}

/** Resolve an exact Playwright browser-cache revision's executable (null when not installed). */
export function playwrightCachedExecutableFor(
  kind: "chromium" | "firefox",
  revision: string | number,
  opts: { platform?: string; env?: NodeJS.ProcessEnv; home?: string; exists?: (p: string) => boolean } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const rev = String(revision || "").trim();
  if (!/^\d+$/.test(rev)) return null;
  for (const root of playwrightCacheRoots(opts)) {
    for (const relPath of playwrightExecRelPaths(kind, platform)) {
      const candidate = join(root, `${kind}-${rev}`, ...relPath.split("/"));
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** Find an installed Playwright-cached Chromium/Firefox executable (newest revision wins). */
export function findPlaywrightCachedExecutable(
  kind: "chromium" | "firefox",
  opts: { platform?: string; env?: NodeJS.ProcessEnv; home?: string; exists?: (p: string) => boolean } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const rel = playwrightExecRelPaths(kind, platform);
  const re = new RegExp(`^${kind}-(\\d+)$`);
  for (const root of playwrightCacheRoots(opts)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(root).map((name) => String(name));
    } catch {
      continue;
    }
    const dirs = entries
      .map((name) => ({ name, rev: Number((re.exec(name) || [])[1] || 0) }))
      .filter((x) => x.rev > 0)
      .sort((a, b) => b.rev - a.rev);
    for (const d of dirs) {
      for (const relPath of rel) {
        const candidate = join(root, d.name, ...relPath.split("/"));
        if (exists(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function resolveSystemBrowserForKind(
  kind: SystemBrowserKind,
  opts: { platform?: string; env?: NodeJS.ProcessEnv; exists?: (path: string) => boolean; home?: string } = {},
): SystemBrowserInfo | null {
  return detectSystemBrowsers(opts).find((b) => b.kind === kind) ?? null;
}

// ---------------------------------------------------------------------------
// Choice -> env mapping (host session env + external agent spawn env)
// ---------------------------------------------------------------------------

export interface BrowserEnvOptions {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  home?: string;
  exists?: (path: string) => boolean;
  /** Session id used to resolve a per-session headed override (alias-aware). */
  sessionId?: string | null;
  /** Explicit headed override for a not-yet-persisted pick (new-session staging). */
  headedOverride?: boolean | null;
}

export interface BrowserEnvResult {
  env: Record<string, string>;
  effective: BrowserChoice;
  warning?: string;
}

/** Env keys with "" meaning "delete this key from the spawned environment". */
export function browserEnvForChoice(choice: SessionBrowserChoice | undefined, settings: BrowserSettings, opts: BrowserEnvOptions = {}): BrowserEnvResult {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const keys = Object.fromEntries(BROWSER_ENV_KEYS.map((k) => [k, ""])) as Record<string, string>;
  const headed = typeof opts.headedOverride === "boolean"
    ? opts.headedOverride
    : effectiveBrowserHeaded(settings, opts.sessionId, { env }).headed;
  keys.AITI_BROWSER_HEADLESS = headed ? "0" : "1";
  keys.PLAYWRIGHT_MCP_HEADLESS = headed ? "false" : "true";
  let effective: BrowserChoice = !choice || choice === "default" ? settings.default : choice;
  let warning: string | undefined;

  if (customIdOf(effective) && !settings.custom.some((c) => `custom:${c.id}` === effective)) {
    warning = `custom browser ${effective} no longer exists; falling back to auto`;
    effective = "auto";
  }

  if (effective === "auto") {
    // Keep startup env overrides (AITI_BROWSER / AITI_BROWSER_EXECUTABLE) as the last layer.
    const startupExe = String(env.AITI_BROWSER_EXECUTABLE || "").trim();
    const startupToken = String(env.AITI_BROWSER || "").trim().toLowerCase();
    if (startupExe) {
      keys.AITI_BROWSER_EXECUTABLE = startupExe;
      keys.PLAYWRIGHT_MCP_EXECUTABLE_PATH = startupExe;
      if (startupToken) keys.AITI_BROWSER = startupToken;
    } else if (startupToken && startupToken !== "auto") {
      keys.AITI_BROWSER = startupToken;
      if (startupToken === "msedge") keys.PLAYWRIGHT_MCP_BROWSER = "msedge";
      else if (startupToken === "chrome") keys.PLAYWRIGHT_MCP_BROWSER = "chrome";
      else if (startupToken === "firefox") keys.PLAYWRIGHT_MCP_BROWSER = "firefox";
    } else {
      const detected = detectSystemBrowsers({ platform, env, exists, home: opts.home })
        .find((b) => b.kind === "msedge" || b.kind === "chrome" || b.kind === "chromium");
      if (detected?.kind === "msedge") keys.PLAYWRIGHT_MCP_BROWSER = "msedge";
      else if (detected?.kind === "chrome") keys.PLAYWRIGHT_MCP_BROWSER = "chrome";
      else {
        const cached = findPlaywrightCachedExecutable("chromium", { platform, env, home: opts.home, exists });
        if (cached) keys.PLAYWRIGHT_MCP_EXECUTABLE_PATH = cached;
      }
    }
    return { env: keys, effective, ...(warning ? { warning } : {}) };
  }

  if (effective === "msedge" || effective === "chrome") {
    keys.AITI_BROWSER = effective;
    keys.PLAYWRIGHT_MCP_BROWSER = effective;
    return { env: keys, effective, ...(warning ? { warning } : {}) };
  }
  if (effective === "chromium") {
    keys.AITI_BROWSER = "chromium";
    // Playwright MCP ships its own Playwright revision; hand it our downloaded
    // Chromium executable so the selected browser is actually used.
    const cached = findPlaywrightCachedExecutable("chromium", { platform, env, home: opts.home, exists });
    if (cached) keys.PLAYWRIGHT_MCP_EXECUTABLE_PATH = cached;
    return { env: keys, effective, ...(warning ? { warning } : {}) };
  }
  if (effective === "firefox") {
    keys.AITI_BROWSER = "firefox";
    keys.PLAYWRIGHT_MCP_BROWSER = "firefox";
    // Do NOT force PLAYWRIGHT_MCP_EXECUTABLE_PATH for Firefox: Playwright MCP uses
    // a patched Firefox tied to its own Playwright revision (0.0.88 expects
    // firefox-1588; an older cached build loads but tool calls time out). The
    // browser manager installs each detected MCP's matching Firefox into the
    // shared cache, and MCP resolves it through PLAYWRIGHT_MCP_BROWSER=firefox.
    return { env: keys, effective, ...(warning ? { warning } : {}) };
  }
  const cid = customIdOf(effective);
  const entry = cid ? settings.custom.find((c) => c.id === cid) : undefined;
  if (!entry) return browserEnvForChoice("auto", settings, opts);
  if (entry.family === "chromium") {
    keys.AITI_BROWSER_EXECUTABLE = entry.path;
    keys.PLAYWRIGHT_MCP_EXECUTABLE_PATH = entry.path;
  } else {
    keys.AITI_BROWSER = entry.family;
    keys.PLAYWRIGHT_MCP_BROWSER = entry.family;
    keys.PLAYWRIGHT_MCP_EXECUTABLE_PATH = entry.path;
  }
  return { env: keys, effective, ...(warning ? { warning } : {}) };
}

/**
 * CLI args translating the session browser binding for chrome-devtools-mcp.
 *
 * The server is Chrome-only and reads neither AITI_BROWSER_* nor
 * PLAYWRIGHT_MCP_* env (0.x and 1.x parse CLI flags and its own JSON config
 * file only; the bundled puppeteer-core has no env-based executable
 * resolution), so the pi-web MCP transport appends these at spawn. Headless
 * adds `--headless`; headed needs no flag — the server defaults to headed in
 * both versions. Firefox/WebKit selections inject no executable (the server
 * cannot launch them); auto resolves like browserEnvForChoice (system
 * Edge/Chrome first, then the Playwright-cached Chromium). The startup env
 * override stays the last layer, matching browserEnvForChoice.
 */
export function chromeDevtoolsMcpArgs(
  choice: SessionBrowserChoice | undefined,
  settings: BrowserSettings,
  opts: BrowserEnvOptions = {},
): { args: string[] } {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const env = opts.env ?? process.env;
  const headed = typeof opts.headedOverride === "boolean"
    ? opts.headedOverride
    : effectiveBrowserHeaded(settings, opts.sessionId, { env }).headed;
  const args: string[] = [];
  if (!headed) args.push("--headless");

  let effective: BrowserChoice = !choice || choice === "default" ? settings.default : choice;
  if (customIdOf(effective) && !settings.custom.some((c) => `custom:${c.id}` === effective)) effective = "auto";

  const startupExe = String(env.AITI_BROWSER_EXECUTABLE || "").trim();
  let executable = startupExe;
  if (!executable && effective !== "firefox") {
    if (effective === "msedge" || effective === "chrome") {
      executable = detectSystemBrowsers({ platform, env, exists, home: opts.home })
        .find((b) => b.kind === effective)?.path || "";
    } else if (effective === "chromium") {
      executable = findPlaywrightCachedExecutable("chromium", { platform, env, home: opts.home, exists }) || "";
    } else if (effective === "auto") {
      const detected = detectSystemBrowsers({ platform, env, exists, home: opts.home })
        .find((b) => b.kind === "msedge" || b.kind === "chrome" || b.kind === "chromium");
      executable = detected?.path
        || findPlaywrightCachedExecutable("chromium", { platform, env, home: opts.home, exists })
        || "";
    } else {
      const cid = customIdOf(effective);
      const entry = cid ? settings.custom.find((c) => c.id === cid) : undefined;
      // A chromium-family custom entry carries a Chrome-runnable executable;
      // firefox/webkit entries point at browsers this server cannot launch.
      if (entry?.family === "chromium") executable = entry.path;
    }
  }
  if (executable) args.push("--executablePath", executable);
  return { args };
}

export function sessionBrowserEnvironment(
  agentDir: string,
  sessionId?: string | null,
  opts: BrowserEnvOptions = {},
): BrowserEnvResult {
  const settings = readFile(agentDir);
  const effective = effectiveBrowserChoiceForSessionId(settings, sessionId);
  return browserEnvForChoice(effective.choice, settings, { ...opts, sessionId: sessionId ?? opts.sessionId });
}

// ---------------------------------------------------------------------------
// Resolution for Chromium-only consumers (video-studio, ppt-deck)
// ---------------------------------------------------------------------------

export interface ResolveChromiumOptions {
  choice?: SessionBrowserChoice | undefined;
  settings?: BrowserSettings;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  home?: string;
  exists?: (path: string) => boolean;
  /** Playwright-bundled Chromium path (chromium.executablePath() when installed). */
  bundledChromiumPath?: string | null;
}

export interface ResolvedChromiumBrowser {
  executablePath: string;
  source: string;
  effectiveChoice: BrowserChoice;
  warning?: string;
}

function envChoiceFromEnv(env: NodeJS.ProcessEnv): BuiltinBrowserChoice | null {
  const exe = String(env.AITI_BROWSER_EXECUTABLE || "").trim();
  if (exe) return null; // handled as explicit executable below
  const token = String(env.AITI_BROWSER || "").trim().toLowerCase();
  if (token === "msedge" || token === "chrome" || token === "chromium") return token;
  if (token === "bundled" || token === "playwright" || token === "internal") return "chromium";
  if (token === "firefox") return "firefox";
  return null;
}

/**
 * Resolve the Chromium executable for a Chromium-only tool.
 * Explicit choices that are unavailable (missing install/custom path, or a
 * non-Chromium family such as Firefox) fall back to auto detection with a warning.
 */
export function resolveChromiumBrowser(opts: ResolveChromiumOptions = {}): ResolvedChromiumBrowser {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const settings = opts.settings ?? emptySettings();
  const bundled = opts.bundledChromiumPath && exists(opts.bundledChromiumPath) ? opts.bundledChromiumPath : null;
  const warnings: string[] = [];
  const autoResolve = (): { executablePath: string; source: string } | null => {
    const startupExe = String(env.AITI_BROWSER_EXECUTABLE || "").trim();
    if (startupExe && exists(startupExe)) return { executablePath: startupExe, source: "env" };
    const sys = detectSystemBrowsers({ platform, env, exists, home: opts.home })
      .find((b) => b.kind === "msedge" || b.kind === "chrome" || b.kind === "chromium");
    if (sys) return { executablePath: sys.path, source: sys.kind };
    if (bundled) return { executablePath: bundled, source: "playwright" };
    return null;
  };
  const fail = (): never => {
    const hint = "No Chromium browser is available. Open the session environment picker -> Browser to select or download one, or set AITI_BROWSER_EXECUTABLE.";
    throw new BrowserUnavailableError(warnings.length ? `${warnings.join("; ")}. ${hint}` : hint);
  };

  let requested: BrowserChoice = settings.default;
  if (opts.choice && opts.choice !== "default") requested = opts.choice;
  if (requested === "auto") {
    const envExe = String(env.AITI_BROWSER_EXECUTABLE || "").trim();
    if (envExe) {
      if (exists(envExe)) return { executablePath: envExe, source: "env", effectiveChoice: "auto" };
      warnings.push("AITI_BROWSER_EXECUTABLE does not exist");
    }
    const tokenChoice = envChoiceFromEnv(env);
    if (tokenChoice && tokenChoice !== "auto") {
      if (tokenChoice === "firefox") {
        warnings.push("Firefox is not supported for Chromium-only tools; using auto Chromium");
      } else {
        const r = tryResolveNamed(tokenChoice, { env, platform, exists, home: opts.home, bundled, settings, warnings });
        if (r) return { ...r, effectiveChoice: "auto" };
      }
    }
    const auto = autoResolve();
    if (auto) return { ...auto, effectiveChoice: "auto", ...(warnings.length ? { warning: warnings.join("; ") } : {}) };
    return fail();
  }
  const cid = customIdOf(requested);
  if (cid) {
    const entry = settings.custom.find((c) => c.id === cid);
    if (!entry) {
      warnings.push(`custom browser ${requested} no longer exists; falling back to auto Chromium`);
      const auto = autoResolve();
      if (auto) return { ...auto, effectiveChoice: "auto", warning: warnings.join("; ") };
      return fail();
    }
    if (entry.family !== "chromium") {
      warnings.push(`${entry.label} is a ${entry.family} browser; Chromium-only tools use auto Chromium instead`);
      const auto = autoResolve();
      if (auto) return { ...auto, effectiveChoice: "auto", warning: warnings.join("; ") };
      return fail();
    }
    if (exists(entry.path)) return { executablePath: entry.path, source: "custom", effectiveChoice: requested };
    warnings.push(`custom browser path is missing: ${entry.path}; falling back to auto Chromium`);
    const auto = autoResolve();
    if (auto) return { ...auto, effectiveChoice: "auto", warning: warnings.join("; ") };
    return fail();
  }
  if (requested === "firefox") {
    warnings.push("Firefox is not supported for Chromium-only tools; using auto Chromium");
    const auto = autoResolve();
    if (auto) return { ...auto, effectiveChoice: "auto", warning: warnings.join("; ") };
    return fail();
  }
  const named = tryResolveNamed(requested as BuiltinBrowserChoice, { env, platform, exists, home: opts.home, bundled, settings, warnings });
  if (named) return { ...named, effectiveChoice: requested };
  warnings.push(`${requested} browser is not installed; falling back to auto Chromium`);
  const auto = autoResolve();
  if (auto) return { ...auto, effectiveChoice: "auto", warning: warnings.join("; ") };
  return fail();
}

function tryResolveNamed(
  choice: BuiltinBrowserChoice,
  ctx: { env: NodeJS.ProcessEnv; platform: string; exists: (p: string) => boolean; home?: string; bundled: string | null; settings: BrowserSettings; warnings: string[] },
): { executablePath: string; source: string } | null {
  if (choice === "auto") return null;
  if (choice === "chromium") return ctx.bundled ? { executablePath: ctx.bundled, source: "playwright" } : null;
  if (choice === "msedge" || choice === "chrome") {
    const found = resolveSystemBrowserForKind(choice, { platform: ctx.platform, env: ctx.env, exists: ctx.exists, home: ctx.home });
    return found ? { executablePath: found.path, source: found.kind } : null;
  }
  return null;
}

/** System browser detection + choice summary for health/probe endpoints. */
export function browserAvailability(opts: ResolveChromiumOptions = {}): {
  choice: BrowserChoice;
  settings: BrowserSettings;
  resolved: ResolvedChromiumBrowser | null;
  error?: string;
} {
  const settings = opts.settings ?? readFile(resolveAgentDir());
  const effective = effectiveBrowserChoice(settings, null);
  const explicit = opts.choice && opts.choice !== "default" ? opts.choice : undefined;
  const choice: BrowserChoice = explicit ?? effective.choice;
  try {
    return { choice, settings, resolved: resolveChromiumBrowser({ ...opts, choice, settings }) };
  } catch (e) {
    return { choice, settings, resolved: null, error: e instanceof Error ? e.message : String(e) };
  }
}
