/**
 * Pre-session display choice for the new-session composer picker.
 *
 * The picker can render before a session exists, while the binding lives on a
 * session id. The choice waits here and the newSessionPreparers entry ships it
 * with the creation request, so the host can apply it before the first process
 * spawns. Mirrored into sessionStorage so a reload of the new-session page does
 * not lose the pick; cleared once a session exists.
 */
export type PendingDisplay = "default" | "sys" | number | `win:${number}`;

const KEY = "pi-web:ui-env:pending-session-display";

function valid(value: unknown): value is PendingDisplay {
  if (value === "default" || value === "sys") return true;
  if (typeof value === "string") return /^win:\d+$/.test(value) && Number(value.slice(4)) >= 1;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

function read(): PendingDisplay | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { display?: unknown };
    return valid(parsed?.display) ? parsed.display : null;
  } catch {
    return null; // private mode / corrupt value = no pending choice
  }
}

let pending: PendingDisplay | null = read();

export function getPendingDisplay(): PendingDisplay | null {
  return pending;
}

export function setPendingDisplay(display: PendingDisplay | null): void {
  pending = display;
  try {
    if (display === null) sessionStorage.removeItem(KEY);
    else sessionStorage.setItem(KEY, JSON.stringify({ display }));
  } catch {
    // storage is best effort; module state still covers this page lifetime
  }
}

/** Pre-session browser choice (new-session composer picker). */
export type PendingBrowser = "default" | "auto" | "msedge" | "chrome" | "chromium" | "firefox" | `custom:${string}`;

const BROWSER_KEY = "pi-web:ui-env:pending-session-browser";

function validBrowser(value: unknown): value is PendingBrowser {
  if (value === "default" || value === "auto" || value === "msedge" || value === "chrome" || value === "chromium" || value === "firefox") return true;
  return typeof value === "string" && /^custom:[a-z0-9][a-z0-9_-]{0,31}$/.test(value);
}

function readBrowser(): PendingBrowser | null {
  try {
    const raw = sessionStorage.getItem(BROWSER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { browser?: unknown };
    return validBrowser(parsed?.browser) ? parsed.browser : null;
  } catch {
    return null;
  }
}

let pendingBrowser: PendingBrowser | null = readBrowser();

export function getPendingBrowser(): PendingBrowser | null {
  return pendingBrowser;
}

export function setPendingBrowser(browser: PendingBrowser | null): void {
  pendingBrowser = browser;
  try {
    if (browser === null) sessionStorage.removeItem(BROWSER_KEY);
    else sessionStorage.setItem(BROWSER_KEY, JSON.stringify({ browser }));
  } catch {
    /* module state still covers this page lifetime */
  }
}


/** Pre-session headed-window override staged on the new-session page. */
export type PendingHeaded = "headed" | "headless";

const HEADED_KEY = "pi-web:ui-env:pending-session-headed";

function validHeaded(value: unknown): value is PendingHeaded {
  return value === "headed" || value === "headless";
}

function readHeaded(): PendingHeaded | null {
  try {
    const raw = sessionStorage.getItem(HEADED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { headed?: unknown };
    return validHeaded(parsed?.headed) ? parsed.headed : null;
  } catch {
    return null;
  }
}

let pendingHeaded: PendingHeaded | null = readHeaded();

export function getPendingHeaded(): PendingHeaded | null {
  return pendingHeaded;
}

export function setPendingHeaded(headed: PendingHeaded | null): void {
  pendingHeaded = headed;
  try {
    if (headed === null) sessionStorage.removeItem(HEADED_KEY);
    else sessionStorage.setItem(HEADED_KEY, JSON.stringify({ headed }));
  } catch {
    /* module state still covers this page lifetime */
  }
}
