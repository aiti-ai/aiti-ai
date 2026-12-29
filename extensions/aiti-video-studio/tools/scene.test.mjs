/**
 * scene.test — schema validation + expression helpers (validateScene/interpolate/evalWhen).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { validateScene, shouldBurnSubtitles, interpolate, evalWhen, lookupPath, defaultScene, ACTIONS } from "../server/scene.ts";

const baseScene = () => ({
  name: "t",
  target: { url: "https://example.com/", viewport: { width: 1280, height: 720 }, browser: "chromium", headless: true },
  steps: [{ action: "goto", url: "{{target.url}}" }],
});

test("target.browserLanguage: BCP-47 override; legacy locale is ignored", () => {
  const base = baseScene();
  const ok = validateScene({ ...base, target: { ...base.target, browserLanguage: "en-US" } });
  assert.deepEqual(ok.errors, []);
  const bad = validateScene({ ...base, target: { ...base.target, browserLanguage: "not a lang!" } });
  assert.ok(bad.errors.some((e) => e.includes("target.browserLanguage")));
  const legacy = validateScene({ ...base, target: { ...base.target, locale: "en-US" } });
  assert.deepEqual(legacy.errors, [], "legacy target.locale must not fail validation");
});

test("minimal valid scene passes", () => {
  const v = validateScene(baseScene());
  assert.equal(v.ok, true, v.errors.join("; "));
  assert.equal(v.scene.name, "t");
});

test("defaultScene template validates", () => {
  const v = validateScene(defaultScene("demo"));
  assert.equal(v.ok, true, v.errors.join("; "));
});

test("target.display: vnc forces headed + invalid values rejected", () => {
  const base = { name: "VNC", target: { url: "https://e.com", display: "vnc", headless: true }, steps: [{ action: "goto", url: "{{target.url}}" }] };
  const ok = validateScene(base);
  assert.deepEqual(ok.errors, []);
  assert.ok(ok.warnings.some((w) => /display=vnc.*forces/.test(w)));
  const bad = validateScene({ ...base, target: { ...base.target, display: "remote" } });
  assert.ok(bad.errors.some((e) => e.includes("target.display")));
});

test("missing steps / target.url rejected", () => {
  const v = validateScene({ name: "t" });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes("steps")));
  const v2 = validateScene({ name: "t", target: { url: "not-a-url" }, steps: [{ action: "wait", ms: 10 }] });
  assert.equal(v2.ok, false);
  assert.ok(v2.errors.some((e) => e.includes("target.url")));
});

test("unknown action rejected", () => {
  const v = validateScene({ ...baseScene(), steps: [{ action: "teleport", x: 1 }] });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes("unknown")));
});

test("ai-decide: valid forms pass; bad output/schema rejected", () => {
  const good = { ...baseScene(), vars: { appName: "" }, steps: [{ action: "ai-decide", id: "pick", prompt: "pick one", output: "var:appName", context: ["screenshot", "dom"], timeout: 60, onTimeout: "ask-human" }] };
  assert.equal(validateScene(good).ok, true);
  const enumSchema = { ...baseScene(), steps: [{ action: "ai-decide", id: "x", prompt: "?", output: "var:mode", schema: { type: "string", enum: ["a", "b"] } }] };
  assert.equal(validateScene(enumSchema).ok, true);
  const badOut = { ...baseScene(), steps: [{ action: "ai-decide", id: "x", prompt: "?", output: "appName" }] };
  assert.equal(validateScene(badOut).ok, false);
  assert.ok(validateScene(badOut).errors.some((e) => e.includes("var:")));
  const badCtx = { ...baseScene(), steps: [{ action: "ai-decide", id: "x", prompt: "?", output: "var:a", context: ["audio"] }] };
  assert.equal(validateScene(badCtx).ok, false);
  const badSchema = { ...baseScene(), steps: [{ action: "ai-decide", id: "x", prompt: "?", output: "var:a", schema: { type: "array" } }] };
  assert.equal(validateScene(badSchema).ok, false);
  const badTimeout = { ...baseScene(), steps: [{ action: "ai-decide", id: "x", prompt: "?", output: "var:a", timeout: 2 }] };
  assert.equal(validateScene(badTimeout).ok, false);
  const undeclaredVarWarn = validateScene({ ...baseScene(), steps: [{ action: "ai-decide", id: "x", prompt: "?", output: "var:newVar" }] });
  assert.equal(undeclaredVarWarn.ok, true);
  assert.ok(undeclaredVarWarn.warnings.some((w) => w.includes("not declared")));
});

test("scroll requires dy/dx; wait requires integer ms", () => {
  const v = validateScene({ ...baseScene(), steps: [{ action: "scroll" }, { action: "wait", ms: "abc" }] });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes("dy/dx")));
  assert.ok(v.errors.some((e) => e.includes("ms")));
});

test("when expressions: valid form only; undeclared var warns", () => {
  const v1 = validateScene({ ...baseScene(), vars: { appName: "" }, steps: [{ action: "wait", ms: 10, when: "vars.appName" }] });
  assert.equal(v1.ok, true);
  const v2 = validateScene({ ...baseScene(), steps: [{ action: "wait", ms: 10, when: "vars.undeclared" }] });
  assert.equal(v2.ok, true);
  assert.ok(v2.warnings.some((w) => w.includes("not declared")));
  const v3 = validateScene({ ...baseScene(), steps: [{ action: "wait", ms: 10, when: "x == 1" }] });
  assert.equal(v3.ok, false);
  assert.ok(v3.errors.some((e) => e.includes("when")));
  // Nested paths resolve at runtime (lookupPath) and must validate too (ai-decide results,
  // expect skip-segment flags: vars.result.win / !vars.expectFailed.chat).
  const v4 = validateScene({ ...baseScene(), vars: { result: "" }, steps: [{ action: "wait", ms: 10, when: "vars.result.win" }] });
  assert.equal(v4.ok, true, v4.errors.join("; "));
  const v5 = validateScene({ ...baseScene(), steps: [{ action: "wait", ms: 10, when: "!vars.expectFailed.chat" }] });
  assert.equal(v5.ok, true, v5.errors.join("; "));
});

test("long narration errors; unknown step field warns (typo catch)", () => {
  const long = "x".repeat(601);
  const v = validateScene({ ...baseScene(), steps: [{ action: "wait", ms: 10, narration: long }] });
  assert.equal(v.ok, false);
  const v2 = validateScene({ ...baseScene(), steps: [{ action: "wait", ms: 10, selctor: "#a" }] });
  assert.equal(v2.ok, true);
  assert.ok(v2.warnings.some((w) => w.includes("unknown field")));
});

test("onError / heal / output / tts validated", () => {
  assert.equal(validateScene({ ...baseScene(), onError: "explode" }).ok, false);
  assert.equal(validateScene({ ...baseScene(), output: { format: "avi" } }).ok, false);
  assert.equal(validateScene({ ...baseScene(), output: { crf: 99 } }).ok, false);
  assert.equal(validateScene({ ...baseScene(), tts: { rate: "fast" } }).ok, false);
  assert.equal(validateScene({ ...baseScene(), onError: "ai-fix", heal: { maxFixes: 2, resumeMode: "resume" } }).ok, true);
  assert.equal(validateScene({ ...baseScene(), target: { url: "https://e.com", browser: "firefox" } }).ok, false);
});

test("action catalog sanity: every primitive documented", () => {
  for (const a of ["goto", "click", "dblclick", "hover", "type", "press", "scroll", "wait", "waitFor", "highlight", "evaluate", "screenshot", "ai-decide"]) {
    assert.ok(ACTIONS[a], `missing action ${a}`);
    assert.ok(ACTIONS[a].desc.length > 5);
  }
});

test("interpolate: target/vars substitution + missing reporting", () => {
  const scope = { target: { url: "https://e.com/" }, vars: { appName: "demo" } };
  assert.deepEqual(interpolate("{{target.url}}app", scope), { text: "https://e.com/app", missing: [] });
  assert.deepEqual(interpolate(".app-{{vars.appName}}", scope), { text: ".app-demo", missing: [] });
  const r = interpolate("x-{{vars.nope}}", scope);
  assert.equal(r.text, "x-");
  assert.deepEqual(r.missing, ["vars.nope"]);
  assert.deepEqual(interpolate("no templates", scope), { text: "no templates", missing: [] });
});

test("evalWhen: truthy / negation / empty", () => {
  assert.equal(evalWhen(undefined, {}), true);
  assert.equal(evalWhen("", {}), true);
  assert.equal(evalWhen("vars.on", { on: 1 }), true);
  assert.equal(evalWhen("vars.on", { on: "" }), false);
  assert.equal(evalWhen("!vars.on", { on: "" }), true);
  assert.equal(evalWhen("vars.missing", {}), false);
  assert.equal(evalWhen("!vars.missing", {}), true);
});

test("lookupPath walks nested scope", () => {
  assert.equal(lookupPath("a.b.c", { a: { b: { c: 7 } } }), 7);
  assert.equal(lookupPath("a.x", { a: 1 }), undefined);
  assert.equal(lookupPath("", {}), undefined);
});

// ── v2 presentation layer (Argo parity) ─────────────────────────────────────

const v2 = (extra = {}) => ({ ...baseScene(), ...extra });

test("capture / cursor / overlays defaults validate", () => {
  assert.equal(validateScene(v2({ capture: { mode: "jpeg-stitch", fps: 30, quality: 82 } })).ok, true);
  assert.equal(validateScene(v2({ capture: { mode: "webm" } })).ok, false);
  assert.equal(validateScene(v2({ capture: { fps: 5 } })).ok, false);
  assert.equal(validateScene(v2({ cursor: false })).ok, true);
  assert.equal(validateScene(v2({ cursor: { mode: "click", color: "#3b82f6", radius: 18, opacity: 0.6, pulse: true, clickRipple: false } })).ok, true);
  assert.equal(validateScene(v2({ cursor: { mode: "pointer" } })).ok, false);
  assert.equal(validateScene(v2({ cursor: { color: "blue" } })).ok, false);
  assert.equal(validateScene(v2({ overlays: { theme: "auto", autoBackground: true, defaultPlacement: "top-right" } })).ok, true);
  assert.equal(validateScene(v2({ overlays: { defaultPlacement: "middle" } })).ok, false);
  const d = validateScene(defaultScene("x"));
  assert.equal(d.ok, true, d.errors.join("; "));
  assert.equal(d.scene.capture.mode, "jpeg-stitch");
  assert.equal(d.scene.cursor.mode, "continuous");
});

test("output v2: transition / speedRamp / audio / frame / sharpen / formats", () => {
  const good = v2({ output: { transition: { type: "fade-through-black", durationMs: 1200 }, speedRamp: { gapSpeed: 2, minGapMs: 400 }, audio: { loudnorm: true, music: "assets/bgm.mp3", musicVolume: 0.2 }, frame: { padding: 40, borderRadius: 16, shadow: 0.4, background: { type: "auto" } }, sharpen: { strength: 0.6 }, formats: ["9:16", "1:1", "gif"], chapters: true, preset: "slow", gpu: false } });
  assert.equal(validateScene(good).ok, true, validateScene(good).errors.join("; "));
  assert.equal(validateScene(v2({ output: { transition: { type: "explode" } } })).ok, false);
  assert.equal(validateScene(v2({ output: { transition: { durationMs: 50 } } })).ok, false);
  assert.equal(validateScene(v2({ output: { speedRamp: { gapSpeed: 0.5 } } })).ok, false);
  assert.equal(validateScene(v2({ output: { audio: { musicVolume: 2 } } })).ok, false);
  assert.equal(validateScene(v2({ output: { audio: { duck: true } } })).ok, true);
  assert.equal(validateScene(v2({ output: { audio: { duck: { db: 12, attackMs: 80, releaseMs: 200 } } } })).ok, true);
  assert.equal(validateScene(v2({ output: { audio: { duck: false } } })).ok, true);
  assert.equal(validateScene(v2({ output: { audio: { duck: { db: 0 } } } })).ok, false);
  assert.equal(validateScene(v2({ output: { audio: { duck: { attackMs: 1 } } } })).ok, false);
  assert.equal(validateScene(v2({ output: { audio: { duck: { nope: 1 } } } })).ok, false);
  assert.equal(validateScene(v2({ output: { audio: { duck: "loud" } } })).ok, false);
  assert.equal(validateScene(v2({ output: { audio: { musicCredit: "Track — Artist (CC BY 4.0)", musicTerms: "https://example.com/terms" } } })).ok, true);
  assert.equal(validateScene(v2({ output: { audio: { musicCredit: 5 } } })).ok, false);
  assert.equal(validateScene(v2({ output: { audio: { musicTerms: "x".repeat(513) } } })).ok, false);
  assert.equal(validateScene(v2({ output: { frame: { padding: 500 } } })).ok, false);
  assert.equal(validateScene(v2({ output: { frame: { background: { type: "image", value: "x.png" } } } })).ok, false);
  assert.equal(validateScene(v2({ output: { sharpen: { strength: 2 } } })).ok, false);
  assert.equal(validateScene(v2({ output: { formats: ["16:9"] } })).ok, false);
  assert.equal(validateScene(v2({ output: { preset: "extreme" } })).ok, false);
});

test("tts engines: openai baseUrl/model/apiKeyEnv/voices", () => {
  assert.equal(validateScene(v2({ tts: { engine: "openai", baseUrl: "http://127.0.0.1:8768/v1", model: "qwen3-tts", apiKeyEnv: "OPENAI_API_KEY", voices: ["alloy"] } })).ok, true);
  assert.equal(validateScene(v2({ tts: { engine: "kokoro" } })).ok, true);
  assert.equal(validateScene(v2({ tts: { engine: "piper" } })).ok, false);
  assert.equal(validateScene(v2({ tts: { baseUrl: "not a url" } })).ok, false);
  assert.equal(validateScene(v2({ tts: { apiKeyEnv: "lower-case" } })).ok, false);
  const warn = validateScene(v2({ tts: { engine: "openai" } }));
  assert.equal(warn.ok, true);
  assert.ok(warn.warnings.some((w) => w.includes("baseUrl")));
});

test("step overlay cues: per-type required fields, zones, motions", () => {
  const withOverlay = (overlay) => v2({ steps: [{ action: "wait", ms: 10, overlay }] });
  assert.equal(validateScene(withOverlay({ type: "lower-third", text: "欢迎" })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "headline-card", title: "标题", kicker: "NEW", body: "详情" })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "callout", text: "提示", placement: "top-right", motion: "slide-in" })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "badge", text: "NEW", color: "#ef4444" })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "arrow", direction: "down-right", label: "这里", color: "#f00" })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "image-card", src: "https://e.com/a.png", title: "图" })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "lower-third" })).ok, false); // text required
  assert.equal(validateScene(withOverlay({ type: "headline-card" })).ok, false); // title required
  assert.equal(validateScene(withOverlay({ type: "image-card" })).ok, false); // src required
  assert.equal(validateScene(withOverlay({ type: "callout", text: "x", placement: "middle" })).ok, false);
  assert.equal(validateScene(withOverlay({ type: "callout", text: "x", motion: "bounce" })).ok, false);
  assert.equal(validateScene(withOverlay({ type: "callout", text: "x", ms: 50 })).ok, false);
  assert.equal(validateScene(withOverlay({ type: "arrow", direction: "sideways" })).ok, false);
  assert.equal(validateScene(withOverlay({ type: "sparkle", text: "x" })).ok, false);
});

test("step fx / camera / playbackSpeed validate", () => {
  const withStep = (step) => v2({ steps: [{ action: "click", selector: "#a", ...step }] });
  assert.equal(validateScene(withStep({ fx: [{ type: "spotlight", selector: "#a", dim: 0.6 }, { type: "focus-ring", selector: "#a", color: "#f59e0b" }, { type: "dim-around", selector: "#a" }, { type: "confetti", emoji: ["🎉", "✨"], spread: "rain" }] })).ok, true);
  assert.equal(validateScene(withStep({ fx: [{ type: "spotlight" }] })).ok, false); // selector required
  assert.equal(validateScene(withStep({ fx: [{ type: "confetti", spread: "storm" }] })).ok, false);
  assert.equal(validateScene(withStep({ fx: [{ type: "glow", selector: "#a" }] })).ok, false);
  assert.equal(validateScene(withStep({ camera: { selector: "#a", scale: 1.5, durationMs: 900, holdMs: 1500 } })).ok, true);
  assert.equal(validateScene(withStep({ camera: { scale: 9 } })).ok, false);
  assert.equal(validateScene(withStep({ playbackSpeed: 0.5 })).ok, true);
  assert.equal(validateScene(withStep({ playbackSpeed: 10 })).ok, false);
  const typo = validateScene(withStep({ overlay: { type: "callout", text: "x", lacement: "top-left" } }));
  assert.equal(typo.ok, true); // nested unknown keys are tolerated (warn-only by design)
});

test("block overlays: curated names + props shape + mobile target flags", () => {
  const withOverlay = (overlay) => v2({ steps: [{ action: "wait", ms: 10, overlay }] });
  assert.equal(validateScene(withOverlay({ type: "block", block: "x-post", props: { name: "Jane", handle: "@jane", body: "hi" }, placement: "top-right" })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "block", block: "data-chart", props: { title: "Runs", labels: ["Mon"], values: [42] } })).ok, true);
  assert.equal(validateScene(withOverlay({ type: "block", block: "unknown-card" })).ok, false);
  assert.equal(validateScene(withOverlay({ type: "block", block: "data-chart", props: { labels: "Mon" } })).ok, false);
  const warn = validateScene(withOverlay({ type: "callout", text: "x", props: { a: 1 } }));
  assert.equal(warn.ok, true);
  assert.ok(warn.warnings.some((w) => w.includes("props only applies")));
  assert.equal(validateScene(v2({ target: { url: "https://e.com", isMobile: true, hasTouch: true } })).ok, true);
  assert.equal(validateScene(v2({ target: { url: "https://e.com", isMobile: "yes" } })).ok, false);
});

test("v2 engines / transitions / motionBlur / custom blocks", () => {
  const good = (output, tts, overlay) => v2({
    output, tts,
    steps: [{ action: "wait", ms: 10, ...(overlay ? { overlay } : {}) }],
  });
  for (const engine of ["edge", "openai", "elevenlabs", "gemini", "sarvam", "kokoro"]) {
    assert.equal(validateScene(good(undefined, { engine })).ok, true, engine);
  }
  for (const type of ["flash-white", "chromatic", "glitch"]) {
    assert.equal(validateScene(good({ transition: { type, durationMs: 700 } })).ok, true, type);
  }
  assert.equal(validateScene(good({ motionBlur: true })).ok, true);
  assert.equal(validateScene(good({ motionBlur: { intensity: 0.5 } })).ok, true);
  assert.equal(validateScene(good({ motionBlur: { intensity: 2 } })).ok, false);
  for (const block of ["instagram-follow", "tiktok-follow", "reddit-post", "flowchart", "app-showcase", "ui-3d-reveal"]) {
    assert.equal(validateScene(good(undefined, undefined, { type: "block", block })).ok, true, block);
  }
  assert.equal(validateScene(good(undefined, undefined, { type: "block", block: "custom", src: "blocks/card.html" })).ok, true);
  assert.equal(validateScene(good(undefined, undefined, { type: "block", block: "custom" })).ok, false);
  assert.equal(validateScene(good(undefined, undefined, { type: "block", block: "custom", src: "../escape.html" })).ok, false);
});

test("user-confirm interaction: confirm/choose/input forms + policies", () => {
  const step = (extra) => ({ ...baseScene(), vars: { note: "" }, steps: [{ action: "user-confirm", prompt: "请登录后继续", ...extra }] });
  assert.equal(validateScene(step({ id: "login", timeout: 120, onTimeout: "continue", onCancel: "abort", pauseCapture: true })).ok, true);
  assert.equal(validateScene(step({ kind: "choose", options: ["A", "B"], output: "var:pick" })).ok, true);
  assert.equal(validateScene(step({ kind: "input", output: "var:note", detail: "输入备注" })).ok, true);
  assert.equal(validateScene(step({ kind: "confirm", prompt: "" })).ok, false);
  assert.equal(validateScene(step({ kind: "nope" })).ok, false);
  assert.equal(validateScene(step({ kind: "choose", options: [] })).ok, false);
  assert.equal(validateScene(step({ output: "note" })).ok, false);
  assert.equal(validateScene(step({ timeout: 9999 })).ok, false);
  assert.equal(validateScene(step({ onTimeout: "ask" })).ok, false);
  assert.equal(validateScene(step({ pauseCapture: "yes" })).ok, false);
  const warn = validateScene(step({ kind: "input" }));
  assert.equal(warn.ok, true);
  assert.ok(warn.warnings.some((w) => w.includes("output")));
});

test("scene interaction defaults + showInPage keep mode", () => {
  assert.equal(validateScene(v2({ interaction: { pauseCapture: false, showInPage: true } })).ok, true);
  assert.equal(validateScene(v2({ interaction: { pauseCapture: "no" } })).ok, false);
  assert.equal(validateScene(v2({ interaction: { showInPage: 1 } })).ok, false);
  assert.equal(validateScene(v2({ steps: [{ action: "user-confirm", prompt: "x", pauseCapture: false, showInPage: true }] })).ok, true);
  assert.equal(validateScene(v2({ steps: [{ action: "user-confirm", prompt: "x", showInPage: "yes" }] })).ok, false);
});

test("pacing controls validate", () => {
  assert.equal(validateScene(v2({ pacing: { preStepMs: 200, settleMs: 150, minStepMs: 1200, holdScale: 1.2, postStepMs: 500, typingDelayMs: 30 } })).ok, true);
  assert.equal(validateScene(v2({ pacing: { preStepMs: -1 } })).ok, false);
  assert.equal(validateScene(v2({ pacing: { holdScale: 5 } })).ok, false);
  assert.equal(validateScene(v2({ pacing: { minStepMs: 99999 } })).ok, false);
  assert.equal(validateScene(v2({ pacing: { settleMs: "fast" } })).ok, false);
});

test("dynamic narration policy validates", () => {
  assert.equal(validateScene(v2({ dynamic: { narrationPolicy: "preempt" } })).ok, true);
  assert.equal(validateScene(v2({ dynamic: { narrationPolicy: "continue" } })).ok, true);
  assert.equal(validateScene(v2({ dynamic: { narrationPolicy: "queue" } })).ok, false);
  assert.equal(validateScene(v2({ dynamic: "preempt" })).ok, false);
});

test("dynamic resolveAt validates", () => {
  assert.equal(validateScene(v2({ dynamic: { resolveAt: "runtime" } })).ok, true);
  assert.equal(validateScene(v2({ dynamic: { resolveAt: "plan" } })).ok, true);
  assert.equal(validateScene(v2({ dynamic: { resolveAt: "later" } })).ok, false);
});

test("desktop surface and os-* actions validate", () => {
  const base = v2({
    surface: "desktop",
    system: { driver: "native", capture: { fps: 10, region: { x: 0, y: 0, width: 800, height: 600 } } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [
      { action: "os-launch", app: "xmessage", args: ["hello"] },
      { action: "os-waitFor", title: "xmessage" },
      { action: "os-click", at: { x: 0.5, y: 0.5 } },
      { action: "os-type", text: "hello" },
      { action: "os-key", key: "ctrl+shift+t" },
      { action: "os-wait", ms: 100 },
      { action: "os-screenshot" },
    ],
  });
  assert.deepEqual(validateScene(base).errors, []);
  assert.ok(validateScene(v2({ steps: [{ action: "os-wait", ms: 1 }] })).errors.some((e) => e.includes("requires surface=desktop")));
  // wait and ai-decide are explicitly allowed on the desktop surface.
  assert.ok(!validateScene(v2({ surface: "desktop", system: {}, target: { display: "host", viewport: { width: 800, height: 600 } }, steps: [{ action: "wait", ms: 1 }] })).errors.some((e) => e.includes("requires os-*")));
  assert.ok(validateScene(v2({ surface: "desktop", system: {}, target: { display: "host", viewport: { width: 800, height: 600 } }, steps: [{ action: "goto", url: "https://example.com" }] })).errors.some((e) => e.includes("requires os-*")));
});

test("desktop window-relative coordinates and clipboard IME validate", () => {
  const ok = validateScene(v2({
    surface: "desktop",
    system: { driver: "native", capture: { fps: 10, region: { x: 0, y: 0, width: 800, height: 600 } } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [
      { action: "os-click", at: { x: 0.5, y: 0.5 }, window: "xmessage" },
      { action: "os-drag", from: { x: 0.1, y: 0.1 }, to: { x: 0.9, y: 0.9 }, window: "xmessage" },
      { action: "os-type", text: "中文输入", ime: "clipboard" },
    ],
  }));
  assert.deepEqual(ok.errors, []);
  const bad = validateScene(v2({
    surface: "desktop",
    system: { driver: "native" },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-click", at: { x: 0.5, y: 0.5 }, window: 42 }],
  }));
  assert.ok(bad.errors.some((e) => e.includes("window: string")));
});

test("desktop capture window validates", () => {
  const ok = validateScene(v2({
    surface: "desktop",
    system: { driver: "native", capture: { window: "xmessage", fps: 10 } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-wait", ms: 10 }],
  }));
  assert.deepEqual(ok.errors, []);
  const bad = validateScene(v2({
    surface: "desktop",
    system: { driver: "native", capture: { window: 42 } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-wait", ms: 10 }],
  }));
  assert.ok(bad.errors.some((e) => e.includes("capture.window")));
});

test("desktop system audio options validate", () => {
  const ok = validateScene(v2({
    surface: "desktop",
    system: { driver: "native", audio: { system: true, volume: 0.6 } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-wait", ms: 10 }],
  }));
  assert.deepEqual(ok.errors, []);
  const bad = validateScene(v2({
    surface: "desktop",
    system: { driver: "native", audio: { system: true, volume: 2 } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-wait", ms: 10 }],
  }));
  assert.ok(bad.errors.some((e) => e.includes("audio.volume")));
});

test("subtitle mode validates", () => {
  assert.equal(validateScene(v2({ subtitle: { mode: "post" } })).ok, true);
  assert.equal(validateScene(v2({ subtitle: { mode: "overlay" } })).ok, true);
  assert.equal(validateScene(v2({ subtitle: { mode: "off" } })).ok, true);
  assert.equal(validateScene(v2({ subtitle: { mode: "live" } })).ok, false);
});

test("subtitle.mode=off disables burning; desktop overlay is never burned twice", () => {
  assert.equal(shouldBurnSubtitles({ surface: "browser", subtitle: { mode: "off" } }), false);
  assert.equal(shouldBurnSubtitles({ surface: "desktop", subtitle: { mode: "off" } }), false);
  assert.equal(shouldBurnSubtitles({ surface: "film", subtitle: { mode: "off" } }), false);
  assert.equal(shouldBurnSubtitles({ surface: "desktop", subtitle: { mode: "overlay" } }), false);
  assert.equal(shouldBurnSubtitles({ surface: "desktop", subtitle: { mode: "post" } }), true);
  assert.equal(shouldBurnSubtitles({ surface: "browser" }), true);
  assert.equal(shouldBurnSubtitles({ surface: "browser", subtitle: { mode: "overlay" } }), true);
});

test("desktop hybrid browser-* actions validate", () => {
  const scene = v2({
    surface: "desktop",
    system: { driver: "native", capture: { fps: 10, region: { x: 0, y: 0, width: 1280, height: 720 } } },
    browser: { url: "http://127.0.0.1:8899/", width: 1280, height: 720 },
    target: { display: "host", viewport: { width: 1280, height: 720 } },
    steps: [
      { action: "browser-open" },
      { action: "browser-click", selector: "#new-project" },
      { action: "browser-type", selector: "#name", text: "hybrid" },
      { action: "browser-key", key: "Enter" },
      { action: "browser-waitFor", selector: "#created" },
      { action: "browser-scroll", dy: 200 },
      { action: "os-wait", ms: 100 },
    ],
  });
  assert.deepEqual(validateScene(scene).errors, []);
  assert.ok(validateScene(v2({ steps: [{ action: "browser-open" }] })).errors.some((e) => e.includes("requires surface=desktop")));
});

test("hybrid browser window mode validates", () => {
  const base = {
    surface: "desktop",
    system: { driver: "native", capture: { fps: 10, region: { x: 0, y: 0, width: 1280, height: 720 } } },
    target: { display: "host", viewport: { width: 1280, height: 720 } },
    steps: [{ action: "browser-open" }, { action: "os-wait", ms: 1 }],
  };
  assert.deepEqual(validateScene(v2({ ...base, browser: { url: "http://127.0.0.1:8899/", appMode: true, kiosk: false, width: 1280, height: 680, captureSegments: true, segmentTransition: { type: "dip", ms: 200 } } })).errors, []);
  const bad = validateScene(v2({ ...base, browser: { appMode: "yes", captureSegments: "yes", segmentTransition: { type: "wipe", ms: 10 } } }));
  assert.ok(bad.errors.some((e) => e.includes("browser.appMode")));
  assert.ok(bad.errors.some((e) => e.includes("browser.captureSegments")));
  assert.ok(bad.errors.some((e) => e.includes("segmentTransition.type")));
  assert.ok(bad.errors.some((e) => e.includes("segmentTransition.ms")));
});

test("desktop window follow and os-window validate", () => {
  const base = {
    surface: "desktop",
    system: { driver: "native", capture: { window: "^Probe$", follow: true, fps: 10 } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-window", title: "^Probe$", x: 200, y: 100, width: 640, height: 400 }, { action: "os-wait", ms: 1 }],
  };
  assert.deepEqual(validateScene(v2(base)).errors, []);
  const bad = validateScene(v2({ ...base, system: { ...base.system, capture: { ...base.system.capture, follow: "yes" } } }));
  assert.ok(bad.errors.some((e) => e.includes("capture.follow")));
});

test("desktop caption style validates", () => {
  const base = {
    surface: "desktop",
    system: {
      driver: "native",
      caption: { backend: "widget", style: { fontSize: 42, fontWeight: 800, color: "rgba(255,255,255,.9)", background: "transparent", radius: 8 } },
      capture: { fps: 10, region: { x: 0, y: 0, width: 800, height: 600 } },
    },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-wait", ms: 1 }],
  };
  assert.deepEqual(validateScene(v2(base)).errors, []);
  const badSize = validateScene(v2({ ...base, system: { ...base.system, caption: { backend: "widget", style: { fontSize: 4 } } } }));
  assert.ok(badSize.errors.some((e) => e.includes("caption.style.fontSize")));
  const badColor = validateScene(v2({ ...base, system: { ...base.system, caption: { backend: "widget", style: { color: "x".repeat(80) } } } }));
  assert.ok(badColor.errors.some((e) => e.includes("caption.style.color")));
  const badRadius = validateScene(v2({ ...base, system: { ...base.system, caption: { backend: "widget", style: { radius: -1 } } } }));
  assert.ok(badRadius.errors.some((e) => e.includes("caption.style.radius")));
});

test("desktop caption backend validates", () => {
  const base = {
    surface: "desktop",
    system: { driver: "native", caption: { backend: "gtk" }, capture: { fps: 10, region: { x: 0, y: 0, width: 800, height: 600 } } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-wait", ms: 1 }],
  };
  assert.deepEqual(validateScene(v2(base)).errors, []);
  const bad = validateScene(v2({ ...base, system: { ...base.system, caption: { backend: "electron" } } }));
  assert.ok(bad.errors.some((e) => e.includes("caption.backend")));
});

test("annotate validates marks and warns about surface mismatches", () => {
  const ok = validateScene(v2({ steps: [{ action: "wait", ms: 10, annotate: { marks: [{ selector: "#a", label: "A", level: "fail" }], legend: { title: "T" } } }] }));
  assert.equal(ok.ok, true, ok.errors.join("; "));
  assert.ok(!ok.warnings.some((w) => /unknown field "annotate"/.test(w)));

  const bad = validateScene(v2({ steps: [{ action: "wait", ms: 10, annotate: { marks: [{ selector: "#a", rect: { x: 0, y: 0, width: 10, height: 10 } }] } }] }));
  assert.ok(bad.errors.some((e) => /annotate/.test(e)));

  const desktop = validateScene({
    surface: "desktop",
    system: { driver: "native", capture: { fps: 10, region: { x: 0, y: 0, width: 800, height: 600 } } },
    target: { display: "host", viewport: { width: 800, height: 600 } },
    steps: [{ action: "os-wait", ms: 5, annotate: { marks: [{ selector: "#a" }] } }],
  });
  assert.ok(desktop.warnings.some((w) => /annotate: selector needs a DOM/.test(w)));

  const media = validateScene(v2({ steps: [{ action: "media", kind: "image", src: "assets/a.png", annotate: { marks: [{ selector: "#a" }] } }] }));
  assert.ok(media.warnings.some((w) => /annotate: ignored on media steps/.test(w)));
});

test("ai-decide can feed annotate.from and inspect validates selectors", () => {
  const from = validateScene(v2({
    vars: { marks: "[]" },
    steps: [
      { action: "ai-decide", id: "d", prompt: "pick", output: "var:marks" },
      { action: "wait", ms: 10, annotate: { from: "var:marks" } },
    ],
  }));
  assert.equal(from.ok, true, from.errors.join("; "));

  const badFrom = validateScene(v2({ steps: [{ action: "wait", ms: 10, annotate: { from: "marks" } }] }));
  assert.ok(badFrom.errors.some((e) => /annotate.*from/.test(e)));

  const okInspect = validateScene(v2({ steps: [{ action: "inspect", selectors: ["#a", ".b"], all: true }] }));
  assert.equal(okInspect.ok, true, okInspect.errors.join("; "));
  const badInspect = validateScene(v2({ steps: [{ action: "inspect", selectors: [] }] }));
  assert.ok(badInspect.errors.some((e) => /\.selectors:/.test(e)));
});

test("P1b scene format marker: defaultScene carries it, legacy is accepted, bad types fail", () => {
  const d = defaultScene("marker-test");
  assert.equal(d.aitiFormat, "video-studio-scene@2");
  assert.equal(validateScene(d).ok, true);
  // legacy scene without a marker still validates
  assert.equal(validateScene(baseScene()).ok, true);
  // known value accepted
  assert.equal(validateScene({ ...baseScene(), aitiFormat: "video-studio-scene@2" }).ok, true);
  // unknown future version: warning (forward compatible), not an error
  const future = validateScene({ ...baseScene(), aitiFormat: "video-studio-scene@9" });
  assert.equal(future.ok, true);
  assert.ok(future.warnings.some((w) => w.includes("unknown scene version")));
  // malformed value: error
  const bad = validateScene({ ...baseScene(), aitiFormat: 42 });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("aitiFormat")));
  const bad2 = validateScene({ ...baseScene(), aitiFormat: "scene-v2" });
  assert.equal(bad2.ok, false);
});
