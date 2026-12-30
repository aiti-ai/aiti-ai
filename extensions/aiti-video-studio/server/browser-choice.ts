/**
 * Browser choice resolution for Video Studio server jobs.
 *
 * Reads the host-level browser settings (global default + optional per-session
 * override) and resolves the Chromium executable once per job; the descriptor is
 * carried in the runner job JSON and through overlay rendering. Video Studio only
 * supports Chromium-family browsers — Firefox/WebKit choices fall back to auto
 * Chromium with a visible warning (handled by the shared resolver).
 */
import { existsSync } from "node:fs";
import { agentDir as resolveAgentDir } from "@aiti-ai/ext-shared/paths";
import {
  effectiveBrowserChoice,
  effectiveBrowserHeaded,
  readBrowserSettings,
  resolveChromiumBrowser,
  type BrowserChoice,
  type BrowserSettings,
  type ResolvedChromiumBrowser,
} from "@aiti-ai/ext-shared/browser-env";

export interface JobBrowserInfo {
  choice: BrowserChoice;
  executablePath?: string;
  source?: string;
  warning?: string;
  error?: string;
}

let playwrightModule: Promise<unknown> | null = null;

async function bundledChromiumPath(): Promise<string | null> {
  try {
    if (!playwrightModule) playwrightModule = import("playwright");
    const pw = (await playwrightModule) as { chromium?: { executablePath?: () => string } };
    const exe = pw.chromium?.executablePath?.() || null;
    return exe && existsSync(exe) ? exe : null;
  } catch {
    return null;
  }
}

export function currentBrowserSettings(): BrowserSettings {
  try {
    return readBrowserSettings(resolveAgentDir());
  } catch {
    return { version: 1, default: "auto", custom: [], sessions: {} };
  }
}

export function browserChoiceForSession(sessionId?: string | null, settings?: BrowserSettings): BrowserChoice {
  const s = settings ?? currentBrowserSettings();
  return effectiveBrowserChoice(s, sessionId).choice;
}

export function browserHeadedForSession(
  sessionId?: string | null,
  settings?: BrowserSettings,
  env: NodeJS.ProcessEnv = process.env,
): { headed: boolean; source: "session" | "global" | "env" | "default" } {
  const s = settings ?? currentBrowserSettings();
  return effectiveBrowserHeaded(s, sessionId, { env });
}

/** Effective headless flag for a job: VNC display (headed forced) > explicit
 *  scene target.headless > session/global headed setting > env > headless. */
export function resolveJobHeadless(opts: {
  display?: string | null;
  sceneHeadless?: boolean | null;
  sessionId?: string | null;
  settings?: BrowserSettings;
  env?: NodeJS.ProcessEnv;
} = {}): { headless: boolean; source: "vnc" | "scene" | "session" | "global" | "env" | "default" } {
  if (String(opts.display || "").startsWith("vnc")) return { headless: false, source: "vnc" };
  if (typeof opts.sceneHeadless === "boolean") return { headless: opts.sceneHeadless, source: "scene" };
  const headed = browserHeadedForSession(opts.sessionId, opts.settings, opts.env);
  return { headless: !headed.headed, source: headed.source };
}

export async function resolveChromiumForJob(opts: {
  sessionId?: string | null;
  choice?: BrowserChoice;
  settings?: BrowserSettings;
} = {}): Promise<ResolvedChromiumBrowser & { choice: BrowserChoice }> {
  const settings = opts.settings ?? currentBrowserSettings();
  const choice = opts.choice ?? effectiveBrowserChoice(settings, opts.sessionId).choice;
  const bundledChromiumPathValue = await bundledChromiumPath();
  const resolved = resolveChromiumBrowser({ choice, settings, env: process.env, bundledChromiumPath: bundledChromiumPathValue });
  return { ...resolved, choice };
}

/** Global choice + resolution for /health and CLI doctor (never throws). */
export async function probeBrowserForHealth(): Promise<{
  choice: BrowserChoice;
  resolved: ResolvedChromiumBrowser | null;
  error?: string;
}> {
  const settings = currentBrowserSettings();
  const choice = effectiveBrowserChoice(settings, null).choice;
  try {
    const resolved = await resolveChromiumForJob({ choice, settings });
    return { choice, resolved };
  } catch (e) {
    return { choice, resolved: null, error: e instanceof Error ? e.message : String(e) };
  }
}
