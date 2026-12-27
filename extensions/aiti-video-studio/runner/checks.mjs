/**
 * checks.mjs — declarative pre/post step gates (guard / expect) shared by
 * runner.mjs (browser surface), system-runner.mjs (desktop surface) and the
 * scene validator (server/scene.ts).
 *
 * A CheckItem is one assertion:
 *   { kind, timeoutMs?, intervalMs?, onFail?, retry?, vars?, ...kind fields }
 *
 * Browser kinds: text | selector | gone | count | attribute | title | url | fn | idle | script
 * Desktop kinds: window | script
 *
 * `guard` runs BEFORE the step action (not ready → do not act), `expect` runs
 * AFTER it (effect not reached → do not finish the step). Both share this engine.
 *
 * This module is pure policy + execution helpers: it never imports the runner,
 * so the scene validator can import the policy functions without side effects.
 */
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolveRunnerScript } from "./shared-path.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── policy ──────────────────────────────────────────────────────────────────

export const BROWSER_CHECK_KINDS = new Set(["text", "selector", "gone", "count", "attribute", "title", "url", "fn", "idle", "script", "status"]);
export const DESKTOP_CHECK_KINDS = new Set(["window", "script", "status"]);
export const CHECK_KINDS = new Set([...BROWSER_CHECK_KINDS, ...DESKTOP_CHECK_KINDS]);
export const CHECK_ONFAIL = new Set(["abort", "ai-fix", "skip-step", "skip-segment", "mark", "retry"]);

/** Actions with no meaningful pre/post state to gate (self-checking or pure presentation). */
export const CHECK_EXEMPT_ACTIONS = new Set([
  "media", "include", "wait", "waitFor", "screenshot", "user-confirm", "ai-decide", "dynamic",
  "evaluate", "verify", "highlight", "inspect", "os-wait", "os-waitFor", "os-screenshot", "os-overlay",
  "ai-gen-image", "ai-gen-video",
]);
for (const action of ["browser-screenshot"]) CHECK_EXEMPT_ACTIONS.add(action);

/** Actions that get an implicit browser idle guard before they run. */
const BROWSER_PRE_ACTIONS = new Set(["click", "dblclick", "hover", "type", "press", "select", "scroll", "goto", "switch-page"]);
/** Actions that get an implicit browser idle expectation after they run. */
const BROWSER_POST_ACTIONS = new Set(["click", "dblclick", "hover", "type", "press", "select", "scroll", "goto", "switch-page", "script"]);
/** Desktop input actions that require a focused window before they run. */
export const DESKTOP_INPUT_ACTIONS = new Set(["os-click", "os-dblclick", "os-rightclick", "os-drag", "os-scroll", "os-type", "os-key"]);
/** Desktop actions whose effect is a window state. */
const DESKTOP_WINDOW_POST = new Set(["os-launch", "os-focus", "os-window"]);

/** Defaults applied when the scene has no `checks` block (global enforcement). */
export const DEFAULT_CHECKS_CONFIG = {
  defaults: true,
  require: "error",
  aiFix: true,
  pauseCapture: "auto",
  maxWaitMs: 30000,
  idle: { quietMs: 400, busySelectors: ['[aria-busy="true"]', '[data-busy="true"]'], network: false },
};

export function normalizeChecksConfig(raw) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    defaults: c.defaults !== false,
    require: ["off", "warn", "error"].includes(String(c.require)) ? String(c.require) : "error",
    aiFix: c.aiFix !== false,
    pauseCapture: ["auto", "always", "never"].includes(String(c.pauseCapture)) ? String(c.pauseCapture) : "auto",
    maxWaitMs: clampNumber(c.maxWaitMs, 30000, 1000, 120000),
    onFail: ["abort", "ai-fix", "mark", "skip-step"].includes(String(c.onFail)) ? String(c.onFail) : "abort",
    idle: {
      quietMs: clampNumber(c.idle?.quietMs, 400, 0, 10000),
      busySelectors: Array.isArray(c.idle?.busySelectors) ? c.idle.busySelectors.map(String) : DEFAULT_CHECKS_CONFIG.idle.busySelectors.slice(),
      network: c.idle?.network === true,
    },
  };
}

/**
 * Effective policy for one step: scene defaults, step `checks:"off"` exception,
 * and the run-level override (job.checksMode === "off").
 */
export function resolveChecksConfig(sceneChecks, step, runMode) {
  const cfg = normalizeChecksConfig(sceneChecks);
  const stepOff = step && (step.checks === "off" || step.checks === false);
  const runOff = runMode === "off";
  return {
    ...cfg,
    // Runtime exception: no gate at all (explicit ones included).
    skipAll: runOff,
    // Step exception: implicit/required gates off; explicit gates still run.
    enabled: !stepOff && !runOff && cfg.defaults,
  };
}

function clampNumber(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}

/**
 * Explicit items always run (even with checks:"off"); implicit items only when
 * the effective policy is enabled.
 */
export function effectiveGuard(step, cfg, surface = "browser") {
  if (cfg?.skipAll) return [];
  const explicit = Array.isArray(step?.guard) ? step.guard : [];
  if (!cfg?.enabled) return explicit;
  const implicit = [];
  const action = String(step?.action || "");
  const isDesktop = surface === "desktop";
  const hasKind = (list, kind) => list.some((it) => String(it?.kind || "") === kind);
  if (!isDesktop && BROWSER_PRE_ACTIONS.has(action) && !hasKind(explicit, "idle")) {
    implicit.push({ kind: "idle", ...cfg.idle, timeoutMs: cfg.maxWaitMs, onFail: cfg.onFail || "abort", __implicit: "pre-idle" });
  }
  if (isDesktop && DESKTOP_INPUT_ACTIONS.has(action) && typeof step?.window === "string" && step.window && !hasKind(explicit, "window")) {
    implicit.push({ kind: "window", title: step.window, state: "focused", timeoutMs: cfg.maxWaitMs, onFail: cfg.onFail || "abort", __implicit: "pre-focus" });
  }
  return [...explicit, ...implicit];
}

export function effectiveExpect(step, cfg, surface = "browser") {
  if (cfg?.skipAll) return [];
  const explicit = Array.isArray(step?.expect) ? step.expect : [];
  if (!cfg?.enabled) return explicit;
  const implicit = [];
  const action = String(step?.action || "");
  const isDesktop = surface === "desktop";
  const hasKind = (list, kind) => list.some((it) => String(it?.kind || "") === kind);
  if (!isDesktop && BROWSER_POST_ACTIONS.has(action) && !hasKind(explicit, "idle")) {
    implicit.push({ kind: "idle", ...cfg.idle, timeoutMs: cfg.maxWaitMs, onFail: cfg.onFail || "abort", __implicit: "post-idle" });
  }
  if (isDesktop && DESKTOP_WINDOW_POST.has(action) && !hasKind(explicit, "window")) {
    const title = String(step?.title || step?.waitForWindow || "");
    const klass = String(step?.class || "");
    if (title || klass) {
      implicit.push({ kind: "window", title, ...(klass ? { class: klass } : {}), state: action === "os-focus" ? "focused" : "exists", timeoutMs: cfg.maxWaitMs, onFail: cfg.onFail || "abort", __implicit: "post-window" });
    }
  }
  if (isDesktop && DESKTOP_INPUT_ACTIONS.has(action) && typeof step?.window === "string" && step.window && !hasKind(explicit, "window")) {
    implicit.push({ kind: "window", title: step.window, state: "focused", timeoutMs: cfg.maxWaitMs, onFail: cfg.onFail || "abort", __implicit: "post-focus" });
  }
  return [...explicit, ...implicit];
}

/**
 * True when a step is covered by an explicit check or by an implicit default,
 * so the scene validator's `require` policy can flag uncovered steps.
 * Actions with no checkable state are exempt (the validator owns that list).
 */
export function stepHasEffectiveChecks(step, surface = "browser", cfg = normalizeChecksConfig(null)) {
  if (step?.checks === "off" || step?.checks === false) return true;
  if ((Array.isArray(step?.guard) && step.guard.length) || (Array.isArray(step?.expect) && step.expect.length)) return true;
  if (!cfg.defaults) return false;
  return effectiveGuard(step, { ...cfg, enabled: true }, surface).length > 0
    || effectiveExpect(step, { ...cfg, enabled: true }, surface).length > 0;
}

/** Check kinds a step may use on a surface (kind compatibility is validated early). */
export function checkKindAllowed(kind, surface = "browser") {
  return surface === "desktop" ? DESKTOP_CHECK_KINDS.has(String(kind)) : BROWSER_CHECK_KINDS.has(String(kind));
}

export function normalizeCheck(raw) {
  const it = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    ...it,
    kind: String(it.kind || ""),
    timeoutMs: clampNumber(it.timeoutMs, 10000, 500, 120000),
    intervalMs: clampNumber(it.intervalMs, 250, 50, 5000),
    onFail: CHECK_ONFAIL.has(String(it.onFail)) ? String(it.onFail) : "abort",
  };
}

const VERIFY_KINDS = new Set(["title", "url", "visible", "hidden", "text", "count", "attribute", "status"]);

/** True when a verify assert is a native CheckItem (non-verify kind or explicit native:true). */
export function isNativeCheck(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  if (r.native === true) return true;
  const kind = String(r.kind || "");
  return BROWSER_CHECK_KINDS.has(kind) && !VERIFY_KINDS.has(kind);
}

export function checkLabel(it) {
  const kind = String(it?.kind || "?");
  if (kind === "text") return `text any=[${(it.any && it.any.length ? it.any : [it.text]).map((x) => JSON.stringify(x)).join(",")}]`;
  if (kind === "selector") return `selector ${it.selector} state=${it.state || "visible"}`;
  if (kind === "gone") return `gone ${it.selector}`;
  if (kind === "count") return `count ${it.selector} ${it.op || "=="} ${it.n}`;
  if (kind === "attribute") return `attribute ${it.selector}@${it.name}=${it.value}`;
  if (kind === "title") return `title ${it.regex ? "/" + it.value + "/" : JSON.stringify(it.value)}`;
  if (kind === "url") return `url ${it.regex ? "/" + it.value + "/" : JSON.stringify(it.value)}`;
  if (kind === "fn") return "fn expression";
  if (kind === "idle") return `idle${it.selector ? ` ${it.selector}` : ""} quiet=${it.quietMs ?? 400}ms`;
  if (kind === "script") return `script ${it.module}${it.entry ? "#" + it.entry : ""}`;
  if (kind === "window") return `window ${JSON.stringify(it.title || "")} state=${it.state || "exists"}`;
  return kind;
}

// ── runner ──────────────────────────────────────────────────────────────────

/**
 * Run a check list against a target context.
 *
 * ctx = {
 *   surface, page?, target?, vars, step, phase, index, projectDir, mode,
 *   shotsDir?, emit?, interpolate?, screenshot?, desktop?
 * }
 * Returns { fail, onFail, item, message, results }.
 */
export async function runChecks(ctx, items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const results = [];
  for (let k = 0; k < list.length; k++) {
    const it = normalizeCheck(list[k]);
    const label = checkLabel(it);
    const explicitRetries = Number(it.retry?.attempts);
    // `retry: {attempts}` is the explicit knob; onFail:"retry" means one retry.
    const retries = Math.max(0, Math.min(5, Number.isFinite(explicitRetries) ? explicitRetries : (it.onFail === "retry" ? 1 : 0)));
    const backoffMs = clampNumber(it.retry?.backoffMs, 500, 0, 10000);
    /** @type {any} */
    let outcome = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      outcome = await pollCheck(ctx, it);
      if (outcome.ok) break;
      if (attempt < retries) {
        ctx.emit?.({ t: "check-retry", i: ctx.index, phase: ctx.phase, kind: it.kind, attempt: attempt + 1, reason: outcome.reason });
        await sleep(backoffMs);
      }
    }
    const row = { k, kind: it.kind, label, ok: outcome.ok === true, reason: outcome.reason || "", attempts: outcome.attempts || 1, ms: outcome.ms || 0, implicit: it.__implicit || null };
    results.push(row);
    if (outcome.ok) {
      if (outcome.vars && ctx.vars) {
        if (it.vars === true) Object.assign(ctx.vars, outcome.vars);
        else if (it.vars && typeof it.vars === "object") {
          for (const [name, src] of Object.entries(it.vars)) {
            const value = src === "$" ? outcome.vars : outcome.vars[String(src)];
            if (value !== undefined) ctx.vars[name] = value;
          }
        }
      }
      ctx.emit?.({ t: "check-ok", i: ctx.index, phase: ctx.phase, kind: it.kind, label, ms: row.ms });
      continue;
    }
    ctx.emit?.({ t: "check-fail", i: ctx.index, phase: ctx.phase, kind: it.kind, label, reason: row.reason, onFail: it.onFail });
    try { await ctx.screenshot?.(`check-${ctx.phase}-${String(ctx.index).padStart(2, "0")}-${k + 1}-fail`); } catch { /* best-effort */ }
    const onFail = it.onFail || opts.defaultOnFail || "abort";
    if (onFail === "mark") continue;
    return { fail: true, onFail: onFail === "retry" ? "abort" : onFail, item: it, message: `${ctx.phase ? ctx.phase + "-" : ""}check#${k + 1} failed (${label}): ${row.reason}`, results };
  }
  return { fail: false, results };
}

async function pollCheck(ctx, it) {
  const timeoutMs = it.timeoutMs;
  const interval = it.intervalMs;
  const deadline = Date.now() + timeoutMs;
  const t0 = Date.now();
  let attempts = 0;
  /** @type {{ ok: boolean, reason?: string, vars?: Record<string, any>, attempts?: number, ms?: number }} */
  let last = { ok: false, reason: "not evaluated" };
  for (;;) {
    attempts++;
    try { last = await evalCheck(ctx, it); } catch (e) { last = { ok: false, reason: String(e?.message || e).split("\n")[0].slice(0, 300) }; }
    if (last.ok) return { ...last, attempts, ms: Date.now() - t0 };
    if (Date.now() >= deadline) return { ...last, attempts, ms: Date.now() - t0 };
    await sleep(Math.max(0, Math.min(interval, deadline - Date.now())));
  }
}

async function evalCheck(ctx, it) {
  switch (it.kind) {
    case "text": return await checkText(ctx, it);
    case "selector": return await checkSelector(ctx, it);
    case "gone": return await checkGone(ctx, it);
    case "count": return await checkCount(ctx, it);
    case "attribute": return await checkAttribute(ctx, it);
    case "title": return await checkTitle(ctx, it);
    case "url": return await checkUrl(ctx, it);
    case "fn": return await checkFn(ctx, it);
    case "idle": return await checkIdle(ctx, it);
    case "script": return await checkScript(ctx, it);
    case "window": return await checkWindow(ctx, it);
    case "status": return await checkStatus(ctx, it);
    default: return { ok: false, reason: `unknown check kind: ${it.kind}` };
  }
}

function targetOf(ctx) {
  const t = ctx.target || ctx.page;
  if (!t) throw new Error(`check "${ctx.phase || ""}" needs a page target`);
  return t;
}

function interp(ctx, value) {
  if (!ctx.interpolate) return { text: String(value ?? ""), missing: [] };
  return ctx.interpolate(String(value ?? ""));
}

function interpValue(ctx, field) {
  const r = interp(ctx, field);
  if (r.missing.length) throw new Error(`template vars missing in check: ${r.missing.join(", ")}`);
  return r.text;
}

async function checkText(ctx, it) {
  const wanted = (it.any && it.any.length ? it.any : [it.text]).filter((x) => typeof x === "string").map((x) => interpValue(ctx, x));
  if (!wanted.length) return { ok: false, reason: "text or any[] required" };
  const selector = it.selector !== undefined ? interpValue(ctx, it.selector) : "";
  let text;
  if (selector) {
    const nodeText = await targetOf(ctx).locator(selector).first().textContent({ timeout: Math.min(it.timeoutMs, 15000) });
    text = String(nodeText ?? "");
  } else {
    text = String((await targetOf(ctx).evaluate("document.body ? document.body.innerText : ''")) || "");
  }
  const hay = it.exact ? text.trim() : text;
  const hit = it.regex
    ? wanted.find((w) => { try { return new RegExp(w).test(hay); } catch { return false; } })
    : it.exact
      ? wanted.find((w) => hay === w)
      : wanted.find((w) => hay.toLowerCase().includes(w.toLowerCase()));
  return hit !== undefined
    ? { ok: true, vars: { text: hay.slice(0, 2000) } }
    : { ok: false, reason: `none of ${JSON.stringify(wanted)} ${it.exact ? "equals" : "found in"} ${selector ? `text of ${selector}` : "page text"}` };
}

async function checkSelector(ctx, it) {
  const selector = interpValue(ctx, it.selector);
  if (!selector) return { ok: false, reason: "selector required" };
  const loc = targetOf(ctx).locator(selector).first();
  const state = String(it.state || "visible");
  if (["visible", "attached", "hidden", "detached"].includes(state)) {
    await loc.waitFor({ state, timeout: Math.min(it.timeoutMs, 15000) });
    return { ok: true };
  }
  await loc.waitFor({ state: "visible", timeout: Math.min(it.timeoutMs, 15000) });
  if (state === "enabled") return await loc.isEnabled() ? { ok: true } : { ok: false, reason: "element is disabled" };
  if (state === "disabled") return await loc.isDisabled() ? { ok: true } : { ok: false, reason: "element is enabled" };
  if (state === "stable") {
    const a = await loc.boundingBox();
    await sleep(200);
    const b = await loc.boundingBox();
    return a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
      ? { ok: true }
      : { ok: false, reason: "element box is still moving" };
  }
  return { ok: false, reason: `unknown selector state: ${state}` };
}

async function checkGone(ctx, it) {
  const selector = interpValue(ctx, it.selector);
  if (!selector) return { ok: false, reason: "selector required" };
  await targetOf(ctx).locator(selector).first().waitFor({ state: "hidden", timeout: Math.min(it.timeoutMs, 15000) });
  return { ok: true };
}

async function checkCount(ctx, it) {
  const selector = interpValue(ctx, it.selector);
  const n = await targetOf(ctx).locator(selector).count();
  const want = Number(it.n);
  const op = String(it.op || "==");
  const pass = op === ">=" ? n >= want : op === "<=" ? n <= want : op === ">" ? n > want : op === "<" ? n < want : n === want;
  return pass ? { ok: true } : { ok: false, reason: `count(${selector}) = ${n}, expected ${op} ${want}` };
}

async function checkAttribute(ctx, it) {
  const selector = interpValue(ctx, it.selector);
  const name = String(it.name || "");
  if (!name) return { ok: false, reason: "attribute name required" };
  const actual = await targetOf(ctx).locator(selector).first().getAttribute(name, { timeout: Math.min(it.timeoutMs, 15000) });
  const expected = interpValue(ctx, it.value ?? "");
  if (actual === null) return { ok: false, reason: `attribute ${name} missing on ${selector}` };
  const pass = it.regex ? new RegExp(expected).test(actual) : actual === expected;
  return pass ? { ok: true, vars: { value: actual } } : { ok: false, reason: `${selector}@${name} = ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}` };
}

async function checkTitle(ctx, it) {
  const title = String(await targetOf(ctx).title()).trim();
  const expected = interpValue(ctx, it.value ?? "");
  const pass = it.regex ? new RegExp(expected).test(title) : title === expected;
  return pass ? { ok: true } : { ok: false, reason: `title ${JSON.stringify(title)} != ${JSON.stringify(expected)}` };
}

async function checkUrl(ctx, it) {
  const url = targetOf(ctx).url();
  const expected = interpValue(ctx, it.value ?? "");
  const pass = it.regex ? new RegExp(expected).test(url) : url.includes(expected);
  return pass ? { ok: true } : { ok: false, reason: `url ${JSON.stringify(url)} does not match ${JSON.stringify(expected)}` };
}

async function checkFn(ctx, it) {
  const r = interp(ctx, it.fn);
  if (r.missing.length) return { ok: false, reason: `template vars missing: ${r.missing.join(", ")}` };
  const value = await targetOf(ctx).evaluate(r.text);
  return value ? { ok: true, vars: value && typeof value === "object" && !Array.isArray(value) ? value : undefined } : { ok: false, reason: "expression returned falsy" };
}

/** Runs in the page: busy selectors, readyState, animations, DOM quiet window. */
function idleProbe(opts) {
  return new Promise((resolve) => {
    const visible = (el) => {
      const st = getComputedStyle(el);
      return st.display !== "none" && st.visibility !== "hidden" && el.getClientRects().length > 0;
    };
    const busy = [];
    for (const sel of opts.busySelectors || []) {
      let els = [];
      try { els = [...document.querySelectorAll(sel)].filter(visible); } catch { continue; }
      if (els.length) busy.push(`${sel} x${els.length}`);
    }
    if (busy.length) return resolve({ ok: false, reason: `busy element(s): ${busy.join(", ")}` });
    if (document.readyState !== "complete") return resolve({ ok: false, reason: `readyState=${document.readyState}` });
    if (opts.animations !== false) {
      const running = (document.getAnimations ? document.getAnimations() : []).filter((a) => {
        if (a.playState !== "running") return false;
        try {
          const timing = a.effect?.getTiming ? a.effect.getTiming() : null;
          if (timing && timing.iterations === Infinity) return false; // spinners never settle
        } catch { /* treat as finite */ }
        return true;
      });
      if (running.length) return resolve({ ok: false, reason: `${running.length} animation(s) still running` });
    }
    const key = "__aitiCheckMutation";
    if (!window[key]) {
      const st = { count: 0, last: Date.now() };
      try {
        const mo = new MutationObserver(() => { st.count++; st.last = Date.now(); });
        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        window[key] = st;
      } catch {
        window[key] = { count: 0, last: Date.now(), unavailable: true };
      }
    }
    const st = window[key];
    const since = st.count;
    setTimeout(() => {
      if (st.count !== since) resolve({ ok: false, reason: `${st.count - since} DOM mutation(s) during the quiet window` });
      else resolve({ ok: true });
    }, Math.max(0, Math.min(10000, Number(opts.quietMs) || 0)));
  });
}

async function checkIdle(ctx, it) {
  const target = targetOf(ctx);
  if (it.network) {
    try { await target.waitForLoadState("networkidle", { timeout: Math.min(it.timeoutMs, 15000) }); }
    catch { return { ok: false, reason: "network did not become idle" }; }
  }
  const busySelectors = Array.isArray(it.busySelectors) ? it.busySelectors.map(String) : DEFAULT_CHECKS_CONFIG.idle.busySelectors;
  const r = await target.evaluate(idleProbe, { busySelectors, quietMs: Number(it.quietMs) || 400, animations: it.animations });
  return r && r.ok ? { ok: true } : { ok: false, reason: String(r?.reason || "not idle") };
}

function interpolateDeep(value, ctx) {
  if (typeof value === "string") return interpValue(ctx, value);
  if (Array.isArray(value)) return value.map((v) => interpolateDeep(v, ctx));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateDeep(v, ctx);
    return out;
  }
  return value;
}

function resolveCheckScript(projectDir, modulePath, sharedRoot) {
  if (!projectDir) throw new Error("script checks require projectDir");
  return resolveRunnerScript(projectDir, modulePath, sharedRoot);
}

async function checkScript(ctx, it) {
  const file = resolveCheckScript(ctx.projectDir, it.module, ctx.sharedRoot);
  const url = pathToFileURL(file).href + `?v=${Math.round(statSync(file).mtimeMs)}`;
  const mod = await import(url);
  const entry = it.entry ? String(it.entry) : "check";
  const fn = typeof mod[entry] === "function" ? mod[entry] : (entry === "check" && typeof mod.default === "function" ? mod.default : null);
  if (!fn) throw new Error(`script check export not found: ${it.module}#${entry}`);
  const args = interpolateDeep(it.args || {}, ctx);
  const scriptCtx = {
    apiVersion: 1,
    phase: ctx.phase || "post",
    mode: ctx.mode,
    surface: ctx.surface || "browser",
    page: ctx.page || null,
    frame: ctx.frame || null,
    args,
    vars: { ...(ctx.vars || {}) },
    step: ctx.step ? { ...ctx.step } : null,
    getVar: (key) => ctx.vars?.[key],
    setVar: (key, value) => { if (ctx.vars) ctx.vars[key] = value; },
    log: (message, level = "warn") => ctx.emit?.({ t: "warn", i: ctx.index, msg: `[check-script] ${String(message)}`, level }),
    sleep: (ms) => sleep(Math.max(0, Math.min(60000, Number(ms) || 0))),
    screenshot: ctx.screenshot ? (name) => ctx.screenshot(name) : async () => null,
    desktop: ctx.desktop || null,
  };
  const timeoutMs = Math.max(1000, Math.min(120000, Number(it.timeoutMs) || 30000));
  let timer;
  let result;
  try {
    result = await Promise.race([
      Promise.resolve(fn(scriptCtx)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`script check timeout after ${timeoutMs}ms: ${it.module}`)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
  if (result === false || result === null || result === undefined) return { ok: false, reason: "script returned falsy" };
  if (typeof result === "object" && result.ok === false) return { ok: false, reason: String(result.reason || "script returned ok:false") };
  if (typeof result === "object" && result.vars && ctx.vars) Object.assign(ctx.vars, result.vars);
  return { ok: true };
}

async function checkStatus(ctx, it) {
  const raw = interpValue(ctx, it.url || "");
  if (!raw) return { ok: false, reason: "status url required" };
  let target = raw;
  if (!/^https?:\/\//i.test(target)) {
    const base = ctx.page?.url?.() || ctx.target?.url?.();
    if (!base) return { ok: false, reason: `relative status url needs a page: ${target}` };
    target = new URL(target, base).href;
  }
  const want = Number(it.status);
  try {
    const res = await fetch(target, { method: String(it.method || "GET"), signal: AbortSignal.timeout(Math.min(it.timeoutMs, 15000)) });
    return res.status === want ? { ok: true } : { ok: false, reason: `HTTP ${res.status} != ${want}` };
  } catch (e) {
    return { ok: false, reason: `request failed: ${String(e?.message || e).slice(0, 160)}` };
  }
}

/**
 * Translate one legacy verify assert (setup.verify / verify action) into a
 * CheckItem. The verify contract keeps its own entry semantics (navigation,
 * collect-all failures); only the assertion primitives are shared.
 */
export function fromVerifyAssert(a) {
  const k = String(a?.kind || "");
  if (k === "title") return { kind: "title", value: a.value, regex: a.regex === true };
  if (k === "url") return { kind: "url", value: a.pattern, regex: a.regex === true };
  if (k === "text") return { kind: "text", selector: a.selector, text: a.value, exact: a.contains !== true, regex: a.regex === true };
  if (k === "visible") return { kind: "selector", selector: a.selector, state: "visible" };
  if (k === "hidden") return { kind: "selector", selector: a.selector, state: "hidden" };
  if (k === "count") return { kind: "count", selector: a.selector, op: a.op || "==", n: Number(a.value) || 0 };
  if (k === "attribute") return { kind: "attribute", selector: a.selector, name: a.name, value: a.value, regex: a.regex === true };
  if (k === "status") return { kind: "status", url: a.url, status: a.status };
  return { kind: "fn", fn: "false" };
}

/** Evaluate one CheckItem once (no polling); used by the verify adapter. */
export async function runSingleCheck(ctx, item) {
  return evalCheck(ctx, normalizeCheck(item));
}

function windowClassMatch(actual, want) {
  const a = String(actual || "");
  const w = String(want || "");
  if (!a || !w) return false;
  if (a === w) return true;
  // WM_CLASS is "instance.class": either part may be the requested name.
  return a.split(".").includes(w) || a.toLowerCase().includes(w.toLowerCase());
}

async function checkWindow(ctx, it) {
  const desktop = ctx.desktop;
  if (!desktop || typeof desktop.windows !== "function") return { ok: false, reason: "window checks need a desktop target" };
  const title = interpValue(ctx, it.title || "");
  const wantClass = it.class !== undefined ? interpValue(ctx, it.class) : "";
  const state = String(it.state || "exists");
  const wantText = it.text !== undefined ? interpValue(ctx, it.text) : null;
  const rows = await desktop.windows();
  const focused = typeof desktop.focusedTitle === "function" ? await desktop.focusedTitle() : "";
  const match = (w) => {
    if (wantClass && !windowClassMatch(w.class, wantClass)) return false;
    if (!title) return true;
    return String(w.title || "").includes(title) || String(w.id || "") === title;
  };
  const hit = (rows || []).find(match);
  const fid = typeof desktop.focusedWindowId === "function" ? await desktop.focusedWindowId() : null;
  if (state === "absent") return hit ? { ok: false, reason: `window still present: ${hit.title}` } : { ok: true };
  // No target given: focused just means "some window owns the input focus".
  if (state === "focused" && !title && !wantClass) {
    return fid !== null || String(focused || "").trim() ? { ok: true } : { ok: false, reason: "no focused window" };
  }
  if (!hit) return { ok: false, reason: `window not found: ${JSON.stringify(title || wantClass)} (open: ${(rows || []).slice(0, 8).map((w) => w.title).join(" | ") || "none"})` };
  if (state === "exists") return { ok: true };
  if (state === "focused") {
    if (fid !== null && hit.id !== undefined) {
      return Number(hit.id) === Number(fid)
        ? { ok: true }
        : { ok: false, reason: `window ${hit.id} is not focused (focused id: ${fid})` };
    }
    const want = title || String(hit.title || "");
    return String(focused || "").includes(want) ? { ok: true } : { ok: false, reason: `window is not focused (focused: ${JSON.stringify(focused)})` };
  }
  if (state === "title") return wantText === null || String(hit.title || "").includes(wantText) ? { ok: true } : { ok: false, reason: `title ${JSON.stringify(hit.title)} does not contain ${JSON.stringify(wantText)}` };
  if (state === "geometry") {
    const tol = Math.max(0, Number(it.tolerance) || 2);
    for (const key of ["x", "y", "width", "height"]) {
      if (it[key] === undefined) continue;
      if (Math.abs(Number(hit[key]) - Number(it[key])) > tol) return { ok: false, reason: `geometry ${key}=${hit[key]}, expected ${it[key]} (±${tol})` };
    }
    return { ok: true };
  }
  return { ok: false, reason: `unknown window state: ${state}` };
}
