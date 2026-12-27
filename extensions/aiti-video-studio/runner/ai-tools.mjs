/**
 * ai-tools.mjs — the allowlist/vocabulary for the ai-decide / ai-fix tool loop.
 *
 * The server drives a multi-round tool conversation while a decision or fix is
 * pending; the runner executes the tools against the live page (browser surface)
 * or the desktop (system-runner) and replies with `tool-result` events.
 *
 * This module holds only the *policy* (which tools exist, which CDP methods are
 * reachable, parameter clamps) so it can be unit-tested without booting a
 * browser. The executors live next to each runner.
 */

/** Tools that never mutate the page. Always allowed. */
export const READ_TOOLS = new Set([
  "page.snapshot", "page.info", "page.screenshot", "cdp.snapshot", "page.assert",
  "page.console", "page.network",
]);

/** Tools that drive the page. Gated by `ai.tools.mutations` (default on). */
export const MUTATING_TOOLS = new Set([
  "page.click", "page.dblclick", "page.hover", "page.type", "page.press",
  "page.scroll", "page.waitFor",
]);

/** Desktop tools (system-runner). Same mutation gate. */
export const DESKTOP_READ_TOOLS = new Set(["desktop.screenshot", "desktop.windows", "desktop.assert"]);
export const DESKTOP_MUTATING_TOOLS = new Set([
  "desktop.click", "desktop.dblclick", "desktop.type", "desktop.key",
  "desktop.scroll", "desktop.focus", "desktop.window",
]);

/** True when the tool may run under the current policy. */
export function aiToolAllowed(name, opts = {}) {
  const mutations = opts.mutations !== false;
  const surface = opts.surface === "desktop" ? "desktop" : "browser";
  const n = String(name || "");
  if (surface === "desktop") {
    if (DESKTOP_READ_TOOLS.has(n)) return true;
    if (DESKTOP_MUTATING_TOOLS.has(n)) return mutations;
    // browser tools are not available on the desktop surface
    if (READ_TOOLS.has(n) || MUTATING_TOOLS.has(n) || n === "cdp.send") return false;
    return false;
  }
  if (READ_TOOLS.has(n)) return true;
  if (MUTATING_TOOLS.has(n)) return mutations;
  if (n === "cdp.send") return true;
  return false;
}

/** The tool catalog advertised to the model, filtered by policy. */
export function aiToolCatalog(opts = {}) {
  const mutations = opts.mutations !== false;
  const surface = opts.surface === "desktop" ? "desktop" : "browser";
  const browser = [
    { name: "page.info", desc: "current url / title / viewport", args: {} },
    { name: "page.snapshot", desc: "DOM snapshot (truncated)", args: { maxChars: "1000..60000" } },
    { name: "page.screenshot", desc: "save a screenshot, returns the file path", args: { name: "string" } },
    { name: "page.assert", desc: "assert an element state/text; returns {ok:true} or {ok:false,reason}", args: { selector: "css", state: "visible|hidden|attached|detached|text", text: "string?", timeoutMs: "100..10000" } },
    { name: "page.console", desc: "recent console messages / page errors", args: { level: "all|warn|error", limit: "1..100" } },
    { name: "page.network", desc: "recent failed requests and HTTP >=400 responses", args: { limit: "1..100", includeOk: "boolean" } },
    { name: "cdp.snapshot", desc: "CDP layout metrics + DOM snapshot + console/network tail", args: { maxChars: "1000..40000" } },
    { name: "cdp.send", desc: "send one whitelisted CDP method", args: { method: "string", params: "object" } },
  ];
  const browserMutating = [
    { name: "page.click", desc: "click an element", args: { selector: "css | text= | [role=]", button: "left|right|middle", clickCount: "1..3", timeoutMs: "100..10000" } },
    { name: "page.dblclick", desc: "double-click an element", args: { selector: "css", timeoutMs: "100..10000" } },
    { name: "page.hover", desc: "hover an element", args: { selector: "css", timeoutMs: "100..10000" } },
    { name: "page.type", desc: "fill an input/textarea", args: { selector: "css", text: "string", clear: "boolean", timeoutMs: "100..10000" } },
    { name: "page.press", desc: "press a key (optionally focused on a selector)", args: { key: "e.g. Enter", selector: "css?", timeoutMs: "100..10000" } },
    { name: "page.scroll", desc: "scroll an element or the window", args: { selector: "css?", dy: "number", dx: "number" } },
    { name: "page.waitFor", desc: "wait for an element state", args: { selector: "css", state: "visible|hidden|attached|detached", timeoutMs: "100..10000" } },
  ];
  const desktopRead = [
    { name: "desktop.windows", desc: "list visible windows (title / class / geometry)", args: {} },
    { name: "desktop.screenshot", desc: "capture the region, returns the file path", args: { name: "string" } },
    { name: "desktop.assert", desc: "assert a window state (exists/absent/focused/title contains); returns {ok,passed,reason}", args: { title: "string", state: "exists|absent|focused|title", text: "string?", timeoutMs: "100..10000" } },
  ];
  const desktopMutating = [
    { name: "desktop.click", desc: "click at capture-relative coordinates", args: { x: "number", y: "number", button: "left|right", window: "title?" } },
    { name: "desktop.dblclick", desc: "double-click at coordinates", args: { x: "number", y: "number" } },
    { name: "desktop.type", desc: "type text", args: { text: "string", delayMs: "0..500" } },
    { name: "desktop.key", desc: "press a key combination", args: { key: "e.g. ctrl+s" } },
    { name: "desktop.scroll", desc: "scroll at coordinates", args: { x: "number", y: "number", dy: "number", dx: "number" } },
    { name: "desktop.focus", desc: "focus a window by title", args: { title: "string" } },
    { name: "desktop.window", desc: "move/resize a window", args: { title: "string", x: "number", y: "number", width: "number", height: "number" } },
  ];
  if (surface === "desktop") return [...desktopRead, ...(mutations ? desktopMutating : [])];
  return [...browser, ...(mutations ? browserMutating : [])];
}

// ── CDP policy ───────────────────────────────────────────────────────────────

/** Methods the AI may call without extra opt-in. */
export const CDP_ALLOW = new Set([
  "DOM.getDocument", "DOM.querySelector", "DOM.querySelectorAll", "DOM.getOuterHTML",
  "DOM.getBoxModel", "DOM.describeNode", "DOM.getAttributes",
  "Page.getLayoutMetrics", "Page.captureScreenshot",
  "Runtime.getProperties", "Runtime.getHeapUsage",
]);

/** Domains that are never reachable from the tool loop. */
export const CDP_FORBIDDEN_PREFIXES = [
  "Browser.", "Target.", "Network.", "Storage.", "Fetch.", "Debugger.",
  "Profiler.", "Security.", "SystemInfo.", "Overlay.", "Emulation.",
];

/** Individual methods that are never reachable. */
export const CDP_FORBIDDEN_METHODS = new Set([
  "Page.navigate", "Page.reload", "Page.close", "Page.setDownloadBehavior",
  "Page.setBypassCSP", "Page.addScriptToEvaluateOnNewDocument",
  "Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.compileScript",
  "Input.dispatchKeyEvent", "Input.dispatchMouseEvent",
]);

/** null when allowed, otherwise a human-readable reason. */
export function cdpMethodError(method, opts = {}) {
  const m = String(method || "");
  if (!m) return "method required";
  if (m.length > 120) return "method too long";
  if (CDP_FORBIDDEN_METHODS.has(m)) return `cdp method not allowed: ${m}`;
  for (const p of CDP_FORBIDDEN_PREFIXES) if (m.startsWith(p)) return `cdp domain not allowed: ${m}`;
  if (CDP_ALLOW.has(m)) return null;
  if (opts.allowAny === true) return null;
  return `cdp method not in allowlist: ${m}`;
}

// ── small clamps shared by both executors ────────────────────────────────────

export function toolString(v, max = 2000) {
  const s = typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
  return s.length > max ? s.slice(0, max) : s;
}

export function toolNumber(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}

/** Truncate a tool result payload to a byte budget (JSON-safe). */
export function truncateResult(value, maxChars = 20000) {
  const text = JSON.stringify(value ?? null);
  if (!text || text.length <= maxChars) return { value, truncated: false };
  return { value: text.slice(0, maxChars), truncated: true };
}
