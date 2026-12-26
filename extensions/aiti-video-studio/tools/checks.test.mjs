/**
 * checks.test — the guard/expect engine policy + execution (runner/checks.mjs).
 * Pure fakes: no browser, no desktop.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CHECKS_CONFIG, effectiveExpect, effectiveGuard, normalizeChecksConfig,
  resolveChecksConfig, runChecks, stepHasEffectiveChecks,
} from "../runner/checks.mjs";

function fakePage({ text = "", nodeText = text, title = "T", url = "https://example.com/", fn = true, count = 1, attr = "v", idle = { ok: true }, selectorOk = true } = {}) {
  const locator = () => ({
    first() { return this; },
    async waitFor() { if (!selectorOk) throw new Error("selector timeout"); },
    async count() { return count; },
    async textContent() { return nodeText; },
    async getAttribute() { return attr; },
    async isEnabled() { return true; },
    async isDisabled() { return false; },
    async boundingBox() { return { x: 0, y: 0, width: 10, height: 10 }; },
  });
  return {
    locator,
    async evaluate(expr, arg) {
      if (typeof expr === "function") return idle; // idleProbe
      if (String(expr).includes("innerText")) return text;
      if (arg !== undefined && typeof expr === "string") return fn;
      return fn;
    },
    async title() { return title; },
    url() { return url; },
    async waitForLoadState() { /* network idle */ },
  };
}

const baseCtx = (page, extra = {}) => ({
  surface: "browser", page, target: page, vars: {}, step: { action: "click" },
  phase: "post", index: 0, projectDir: "", mode: "check", emit: () => {},
  interpolate: (t) => ({ text: String(t), missing: [] }),
  ...extra,
});

test("global defaults enforce implicit gates", () => {
  const cfg = normalizeChecksConfig(undefined);
  assert.equal(cfg.defaults, true);
  assert.equal(cfg.require, "error");
  assert.equal(cfg.aiFix, true);
  assert.deepEqual(cfg.idle.busySelectors, DEFAULT_CHECKS_CONFIG.idle.busySelectors);
});

test("resolveChecksConfig: step exception and run-level override", () => {
  assert.equal(resolveChecksConfig(undefined, { action: "click" }, "on").enabled, true);
  assert.equal(resolveChecksConfig(undefined, { action: "click", checks: "off" }, "on").enabled, false);
  assert.equal(resolveChecksConfig(undefined, { action: "click" }, "off").enabled, false);
  assert.equal(resolveChecksConfig({ defaults: false }, { action: "click" }, "on").enabled, false);
  // runtime exception: every gate is skipped, explicit ones included
  const runOff = resolveChecksConfig(undefined, { action: "click", guard: [{ kind: "fn", fn: "1" }] }, "off");
  assert.equal(runOff.skipAll, true);
  assert.deepEqual(effectiveGuard({ action: "click", guard: [{ kind: "fn", fn: "1" }] }, runOff, "browser"), []);
});

test("implicit guard/expect per surface, and explicit items always kept", () => {
  const cfg = resolveChecksConfig(undefined, {}, "on");
  const clickGuard = effectiveGuard({ action: "click" }, cfg, "browser");
  assert.equal(clickGuard.length, 1);
  assert.equal(clickGuard[0].kind, "idle");
  const clickExpect = effectiveExpect({ action: "click" }, cfg, "browser");
  assert.equal(clickExpect[0].kind, "idle");
  assert.equal(effectiveGuard({ action: "media" }, cfg, "browser").length, 0);
  const desktopGuard = effectiveGuard({ action: "os-click", window: "Term" }, cfg, "desktop");
  assert.equal(desktopGuard[0].kind, "window");
  assert.equal(desktopGuard[0].state, "focused");
  const explicit = [{ kind: "fn", fn: "1" }];
  assert.equal(effectiveGuard({ action: "click", guard: explicit }, cfg, "browser").length, 2);
  const noImplicit = effectiveGuard({ action: "click", guard: explicit }, { ...cfg, enabled: false }, "browser");
  assert.deepEqual(noImplicit, explicit);
});

test("stepHasEffectiveChecks honors defaults and exceptions", () => {
  const cfg = normalizeChecksConfig(undefined);
  assert.equal(stepHasEffectiveChecks({ action: "click" }, "browser", cfg), true);
  assert.equal(stepHasEffectiveChecks({ action: "media" }, "browser", cfg), false);
  assert.equal(stepHasEffectiveChecks({ action: "media", checks: "off" }, "browser", cfg), true);
  assert.equal(stepHasEffectiveChecks({ action: "media" }, "browser", { ...cfg, defaults: false }), false);
});

test("runChecks: all browser kinds pass", async () => {
  const page = fakePage({ text: "Hello 微信", title: "My Title", url: "https://x.test/a", fn: true, count: 2, attr: "abc" });
  const res = await runChecks(baseCtx(page), [
    { kind: "text", any: ["微信", "WeChat"] },
    { kind: "selector", selector: "#a" },
    { kind: "gone", selector: "#b" },
    { kind: "count", selector: "#a", op: ">=", n: 2 },
    { kind: "attribute", selector: "#a", name: "href", value: "abc" },
    { kind: "title", value: "My Title" },
    { kind: "url", value: "/a" },
    { kind: "fn", fn: "1 === 1" },
    { kind: "idle", quietMs: 0 },
  ]);
  assert.equal(res.fail, false, JSON.stringify(res));
});

test("runChecks: failure carries onFail and stops the list", async () => {
  const page = fakePage({ text: "nothing" });
  const marked = await runChecks(baseCtx(page), [
    { kind: "text", text: "missing", onFail: "mark", timeoutMs: 500 },
    { kind: "title", value: "T" },
  ]);
  assert.equal(marked.fail, false, "mark keeps going");
  const aborted = await runChecks(baseCtx(page), [
    { kind: "text", text: "missing", onFail: "abort", timeoutMs: 500 },
    { kind: "title", value: "T" },
  ]);
  assert.equal(aborted.fail, true);
  assert.equal(aborted.onFail, "abort");
  assert.match(aborted.message, /check#1 failed/);
});

test("runChecks: vars mapping only writes declared vars", async () => {
  const page = fakePage({ text: "saved-value" });
  const vars = {};
  await runChecks(baseCtx(page, { vars }), [{ kind: "text", text: "saved", vars: { seen: "text" } }]);
  assert.equal(vars.seen, "saved-value");
  const vars2 = {};
  await runChecks(baseCtx(page, { vars: vars2 }), [{ kind: "text", text: "saved" }]);
  assert.deepEqual(vars2, {});
});

test("runChecks: script kind passes/fails with the trust-gated module", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-checks-"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts", "gate.mjs"), "export const check = (ctx) => ctx.args.want === 'ok' ? true : { ok: false, reason: 'wanted ok' };\n");
  const page = fakePage();
  const ok = await runChecks(baseCtx(page, { projectDir: dir }), [{ kind: "script", module: "scripts/gate.mjs", entry: "check", args: { want: "ok" } }]);
  assert.equal(ok.fail, false, JSON.stringify(ok));
  const bad = await runChecks(baseCtx(page, { projectDir: dir }), [{ kind: "script", module: "scripts/gate.mjs", entry: "check", args: { want: "nope" }, timeoutMs: 500 }]);
  assert.equal(bad.fail, true);
  assert.match(bad.message, /wanted ok/);
});

test("runChecks: desktop window states", async () => {
  const windows = [{ id: "0x1", title: "Terminal", x: 0, y: 0, width: 800, height: 600 }];
  let focused = "Terminal";
  const desktop = { windows: async () => windows, focusedTitle: async () => focused };
  const ctx = { surface: "desktop", vars: {}, step: { action: "os-focus" }, phase: "post", index: 0, emit: () => {}, desktop, interpolate: (t) => ({ text: String(t), missing: [] }) };
  const ok = await runChecks(ctx, [{ kind: "window", title: "Term", state: "focused" }]);
  assert.equal(ok.fail, false, JSON.stringify(ok));
  focused = "Other";
  const bad = await runChecks(ctx, [{ kind: "window", title: "Term", state: "focused", timeoutMs: 500 }]);
  assert.equal(bad.fail, true);
  const absent = await runChecks(ctx, [{ kind: "window", title: "Nope", state: "absent" }]);
  assert.equal(absent.fail, false);
});

// ── scene schema validation ──────────────────────────────────────────────────

const { validateScene } = await import("../server/scene.ts");
const sceneWith = (steps, extra = {}) => ({
  name: "gates",
  target: { url: "https://example.com/", viewport: { width: 1280, height: 720 }, headless: true },
  steps,
  ...extra,
});

test("scene: guard/expect kinds validate per surface", () => {
  const ok = validateScene(sceneWith([{
    action: "click", selector: "#a",
    guard: [{ kind: "selector", selector: "#a", state: "visible" }, { kind: "idle", quietMs: 100 }],
    expect: [{ kind: "count", selector: ".row", op: ">=", n: 1 }, { kind: "attribute", selector: "#a", name: "href", value: "x" }],
  }]));
  assert.equal(ok.ok, true, ok.errors.join("; "));
  const bad = validateScene(sceneWith([{ action: "click", selector: "#a", guard: [{ kind: "window", title: "x" }] }]));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /guard\[0\]\.kind/.test(e)));
  const badState = validateScene(sceneWith([{ action: "click", selector: "#a", guard: [{ kind: "selector", selector: "#a", state: "nope" }] }]));
  assert.ok(badState.errors.some((e) => /state/.test(e)));
});

test("scene: checks block and global require policy", () => {
  const bad = validateScene(sceneWith([{ action: "wait", ms: 1 }], { checks: { require: "nope" } }));
  assert.ok(bad.errors.some((e) => /checks\.require/.test(e)));
  // defaults off + no explicit gate → error in the default error mode
  const strict = validateScene(sceneWith([{ action: "click", selector: "#a" }], { checks: { defaults: false } }));
  assert.equal(strict.ok, false);
  assert.ok(strict.errors.some((e) => /no guard\/expect/.test(e)));
  // explicit step exception and scene-level require off both clear it
  assert.equal(validateScene(sceneWith([{ action: "click", selector: "#a", checks: "off" }], { checks: { defaults: false } })).ok, true);
  assert.equal(validateScene(sceneWith([{ action: "click", selector: "#a" }], { checks: { defaults: false, require: "off" } })).ok, true);
  // defaults on (global default) covers the step
  assert.equal(validateScene(sceneWith([{ action: "click", selector: "#a" }])).ok, true);
  // runtime exception (checks:"off") also bypasses the require policy
  assert.equal(validateScene(sceneWith([{ action: "click", selector: "#a" }], { checks: { defaults: false } }), { checksMode: "off" }).ok, true);
});

test("scene: script checks validate module containment", () => {
  const bad = validateScene(sceneWith([{ action: "click", selector: "#a", expect: [{ kind: "script", module: "../x.mjs" }] }]));
  assert.ok(bad.errors.some((e) => /module/.test(e)));
  const ok = validateScene(sceneWith([{ action: "click", selector: "#a", expect: [{ kind: "script", module: "scripts/gate.mjs", entry: "check" }] }]));
  assert.equal(ok.ok, true, ok.errors.join("; "));
});

test("runChecks: desktop window class and focused id", async () => {
  const windows = [{ id: "0x140000a", title: "Terminal", class: "xterm.XTerm", x: 0, y: 0, width: 800, height: 600 }];
  const desktop = { windows: async () => windows, focusedTitle: async () => "Terminal", focusedWindowId: async () => 20971530 };
  const ctx = { surface: "desktop", vars: {}, step: { action: "os-focus" }, phase: "post", index: 0, emit: () => {}, desktop, interpolate: (t) => ({ text: String(t), missing: [] }) };
  const byClass = await runChecks(ctx, [{ kind: "window", class: "XTerm", state: "focused", timeoutMs: 500 }]);
  assert.equal(byClass.fail, false, JSON.stringify(byClass));
  const wrongClass = await runChecks(ctx, [{ kind: "window", class: "NoSuchApp", state: "exists", timeoutMs: 500 }]);
  assert.equal(wrongClass.fail, true);
  assert.match(wrongClass.message, /window not found/);
});

test("report: check gate table renders pass rates", async () => {
  const { renderCheckSection } = await import("../server/compose.ts");
  const md = renderCheckSection({
    byStep: { 0: { action: "click", pre: { ok: 1, fail: 0, ms: 10, retries: 0 }, post: { ok: 0, fail: 1, ms: 20, retries: 0 }, fixes: 1 } },
    byKind: { idle: { ok: 1, fail: 0, ms: 10, retries: 0 }, text: { ok: 0, fail: 1, ms: 20, retries: 0 } },
    fixes: 1, retries: 0,
  });
  assert.match(md, /Recording check gates/);
  assert.match(md, /guard: 1\/1 \(100%\)/);
  assert.match(md, /expect: 0\/1 \(0%\)/);
  assert.match(md, /\| 1 \| click \| ✅ 1\/1 \| ❌ 0\/1 \| 1 \|/);
  assert.equal(renderCheckSection(undefined), "");
});

test("runChecks: text exact vs contains and selector-scoped text", async () => {
  const page = fakePage({ text: "hello world", nodeText: "Saved!" });
  const exactFail = await runChecks(baseCtx(page), [{ kind: "text", text: "hello", exact: true, timeoutMs: 500 }]);
  assert.equal(exactFail.fail, true);
  const contains = await runChecks(baseCtx(page), [{ kind: "text", text: "hello", exact: false }]);
  assert.equal(contains.fail, false);
  const scoped = await runChecks(baseCtx(page), [{ kind: "text", selector: "#toast", text: "Saved!", exact: true }]);
  assert.equal(scoped.fail, false, JSON.stringify(scoped));
});

test("runChecks: status kind fetches the URL", async () => {
  const { createServer } = await import("node:http");
  const srv = createServer((req, res) => { res.writeHead(req.url === "/ok" ? 204 : 500); res.end(); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const page = fakePage({ url: `${base}/` });
    assert.equal((await runChecks(baseCtx(page), [{ kind: "status", url: `${base}/ok`, status: 204 }])).fail, false);
    const bad = await runChecks(baseCtx(page), [{ kind: "status", url: "/ok", status: 500, timeoutMs: 500 }]);
    assert.equal(bad.fail, true);
    assert.match(bad.message, /HTTP 204 != 500/);
  } finally { await new Promise((r) => srv.close(r)); }
});

test("fromVerifyAssert maps the legacy verify vocabulary", async () => {
  const { fromVerifyAssert } = await import("../runner/checks.mjs");
  assert.deepEqual(fromVerifyAssert({ kind: "visible", selector: "#a" }), { kind: "selector", selector: "#a", state: "visible" });
  assert.equal(fromVerifyAssert({ kind: "text", selector: "#a", value: "x", contains: true }).exact, false);
  assert.equal(fromVerifyAssert({ kind: "count", selector: ".r", op: ">=", value: 2 }).n, 2);
  assert.equal(fromVerifyAssert({ kind: "status", url: "/health", status: 200 }).kind, "status");
});

test("verify adapter runs native CheckItems through the shared engine", async () => {
  const { evalVerifyEntry } = await import("../runner/env-setup.mjs");
  const page = fakePage({ text: "hello world" });
  const ok = await evalVerifyEntry(page, { timeoutMs: 2000, asserts: [{ kind: "idle", native: true, quietMs: 0 }, { kind: "title", value: "T" }] });
  assert.deepEqual(ok.failures, []);
  const bad = await evalVerifyEntry(fakePage({ fn: false }), { timeoutMs: 800, asserts: [{ kind: "fn", fn: "false", native: true, timeoutMs: 500 }] });
  assert.equal(bad.failures.length, 1);
  assert.match(bad.failures[0].error, /falsy/);
});
