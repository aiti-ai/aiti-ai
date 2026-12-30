/**
 * Chromium executable resolution for the ppt-deck scripts.
 *
 * Pure JS (no TS/extension imports): the server resolves the session/global choice
 * and passes it in the job; CLI runs fall back to the environment tokens.
 * Order: explicit choice (job) > AITI_BROWSER token > AITI_BROWSER_EXECUTABLE >
 * auto (system Edge -> Chrome -> Chromium -> Playwright bundled Chromium).
 * Missing/incompatible explicit choices fall back to auto with a warning; no
 * browser download happens here (the browser settings dialog owns downloads).
 *
 * Keep in sync with extensions/aiti-video-studio/runner/browser.mjs and
 * extensions/_shared/browser-env.ts.
 */
import { existsSync } from "node:fs";
import path, { delimiter } from "node:path";
/**
 * @typedef {{ platform?: string, env?: NodeJS.ProcessEnv, home?: string }} SystemDetectOptions
 * @typedef {{ token?: string, env?: NodeJS.ProcessEnv, platform?: string, exists?: (p: string) => boolean, home?: string }} SystemResolveOptions
 * @typedef {{ executablePath?: () => string } | null | undefined} ChromiumLike
 * @typedef {(message: string) => void} BrowserLogger
 */

function browserKind(pathname) {
  const lower = String(pathname).toLowerCase();
  if (lower.includes("edge")) return "msedge";
  if (lower.includes("chrome")) return "chrome";
  return "chromium";
}

/** @param {SystemDetectOptions} [opts] @returns {string[]} */
export function systemBrowserCandidates({ platform = process.platform, env = process.env, home } = {}) {
  if (platform === "win32") {
    const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA]
      .filter((v) => typeof v === "string" && v.trim());
    if (!roots.some((r) => r.toLowerCase().includes("program files"))) roots.push("C:\\Program Files (x86)", "C:\\Program Files");
    const out = [];
    for (const root of roots) out.push(path.win32.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
    for (const root of roots) out.push(path.win32.join(root, "Google", "Chrome", "Application", "chrome.exe"));
    return [...new Set(out)];
  }
  if (platform === "darwin") {
    const h = home || process.env.HOME || "";
    const appDirs = ["/Applications", ...(h ? [path.posix.join(h, "Applications")] : [])];
    const out = [];
    for (const dir of appDirs) out.push(path.posix.join(dir, "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"));
    for (const dir of appDirs) out.push(path.posix.join(dir, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"));
    for (const dir of appDirs) out.push(path.posix.join(dir, "Chromium.app", "Contents", "MacOS", "Chromium"));
    return out;
  }
  const pathDirs = String(env.PATH || "").split(delimiter).filter(Boolean);
  const dirs = [...new Set(["/usr/bin", "/usr/local/bin", "/snap/bin", ...pathDirs])];
  const out = [];
  for (const name of ["microsoft-edge", "microsoft-edge-stable"]) for (const dir of dirs) out.push(path.posix.join(dir, name));
  out.push("/opt/microsoft/msedge/msedge");
  for (const name of ["google-chrome", "google-chrome-stable"]) for (const dir of dirs) out.push(path.posix.join(dir, name));
  out.push("/opt/google/chrome/chrome");
  for (const name of ["chromium", "chromium-browser"]) for (const dir of dirs) out.push(path.posix.join(dir, name));
  return [...new Set(out)];
}

/** @param {SystemResolveOptions} [opts] @returns {{ path: string, source: string } | null} */
export function resolveSystemBrowser({ token = "auto", env = process.env, platform = process.platform, exists = existsSync, home } = {}) {
  const candidates = systemBrowserCandidates({ platform, env, home }).filter((p) => {
    if (token === "msedge") return browserKind(p) === "msedge";
    if (token === "chrome") return browserKind(p) === "chrome";
    if (token === "chromium") return browserKind(p) === "chromium";
    return true;
  });
  for (const p of candidates) {
    if (exists(p)) return { path: p, source: browserKind(p) };
  }
  return null;
}

/** @param {ChromiumLike} chromium @param {(p: string) => boolean} [exists] @returns {string | null} */
export function bundledChromiumPath(chromium, exists = existsSync) {
  try {
    const exe = chromium?.executablePath?.();
    return exe && exists(exe) ? exe : null;
  } catch {
    return null;
  }
}

function guidance() {
  return "Open the session environment picker -> Browser to select or download one (or set AITI_BROWSER_EXECUTABLE).";
}

/**
 * @param {{ chromium?: ChromiumLike, env?: NodeJS.ProcessEnv, choice?: string, log?: BrowserLogger, exists?: (p: string) => boolean }} [opts]
 * @returns {{ executablePath: string, source: string, warning?: string }}
 */
export function resolveBrowserExecutable({ chromium, env = process.env, choice, log = () => {}, exists = existsSync } = {}) {
  const warnings = [];
  const bundled = bundledChromiumPath(chromium, exists);
  const autoResolve = () => {
    const envExe = String(env.AITI_BROWSER_EXECUTABLE || "").trim();
    if (envExe) {
      if (exists(envExe)) return { executablePath: envExe, source: "env" };
      warnings.push(`AITI_BROWSER_EXECUTABLE does not exist: ${envExe}`);
    }
    const sys = resolveSystemBrowser({ token: "auto", env, exists });
    if (sys) return { executablePath: sys.path, source: sys.source };
    if (bundled) return { executablePath: bundled, source: "playwright" };
    return null;
  };
  const fallbackAuto = (reason) => {
    warnings.push(reason);
    const auto = autoResolve();
    if (auto) return { ...auto, warning: warnings.join("; ") };
    throw new Error(`${warnings.join("; ")}. ${guidance()}`);
  };
  let token = typeof choice === "string" && choice && choice !== "default" ? choice : "";
  if (!token) {
    const envToken = String(env.AITI_BROWSER || "").trim().toLowerCase();
    if (envToken && envToken !== "auto") token = envToken;
  }
  if (token.startsWith("custom:")) {
    // Custom browser choices are resolved by the server into an executable path; a raw
    // custom token reaching the runner has no path here, so use auto.
    return fallbackAuto(`custom browser ${token} was not resolved to a path`);
  }
  if (token === "firefox" || token === "webkit") {
    return fallbackAuto(`${token} is not supported for Chromium-only tools; using auto Chromium`);
  }
  if (token === "msedge" || token === "chrome" || token === "chromium") {
    if (token === "chromium") {
      if (bundled) return { executablePath: bundled, source: "playwright" };
      return fallbackAuto("Playwright Chromium is not installed; falling back to auto Chromium");
    }
    const sys = resolveSystemBrowser({ token, env, exists });
    if (sys) return { executablePath: sys.path, source: sys.source };
    return fallbackAuto(`${token} browser is not installed; falling back to auto Chromium`);
  }
  if (token === "bundled" || token === "playwright" || token === "internal") {
    if (bundled) return { executablePath: bundled, source: "playwright" };
    return fallbackAuto("Playwright Chromium is not installed; falling back to auto Chromium");
  }
  const auto = autoResolve();
  if (auto) return auto;
  throw new Error(`${warnings.length ? warnings.join("; ") + ". " : ""}${guidance()}`);
}

/** @param {{ chromium?: ChromiumLike, env?: NodeJS.ProcessEnv, choice?: string, log?: BrowserLogger, exists?: (p: string) => boolean }} [opts] */
export function ensureBrowserExecutable(opts = {}) {
  const resolved = resolveBrowserExecutable(opts);
  if (resolved.warning) {
    try { opts.log?.(resolved.warning); } catch { /* ignore */ }
  }
  return resolved;
}

/**
 * Resolve whether Playwright should launch headless from AITI_BROWSER_HEADLESS.
 * Values 1/true/yes/headless force headless; 0/false/no/headed force headed;
 * anything else uses `fallback` (true = background/headless by default).
 * @param {NodeJS.ProcessEnv} [env]
 * @param {boolean} [fallback]
 * @returns {boolean}
 */
export function browserHeadlessFromEnv(env = process.env, fallback = true) {
  const raw = String(env?.AITI_BROWSER_HEADLESS ?? "").trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "headless") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "headed") return false;
  return fallback;
}
