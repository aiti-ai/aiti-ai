/**
 * argo-compat — accept Argo (`.scenes.json`) manifests and overlay cues, then extend.
 *
 * Argo's scene manifest is a bare array:
 *   [{ scene, text, voice?, playbackSpeed?, overlay?: ArgoOverlay }]
 * An overlay cue uses the same type/placement/motion vocabulary we ship (lower-third,
 * headline-card, callout, image-card, arrow, block + 12 block names), so the cue itself
 * is already a subset. This module:
 *   1. normalizes Argo overlay cues (GSAP motion objects, unsupported hf-* cues,
 *      block props) into our schema with warnings;
 *   2. converts a manifest into steps (merge by id/narration, append, or replace);
 *   3. exports our scene back to an Argo-compatible manifest;
 *   4. maps Argo config keys (video/tts/export/overlays) onto our scene fields.
 */
import {
  ARROW_DIRECTIONS, OVERLAY_BLOCKS, OVERLAY_TYPES, TRANSITION_TYPES, ZONES,
  type DemoScene, type SceneOverlayCue, type SceneStep,
} from "./scene.ts";

export interface ArgoOverlay {
  type?: string;
  placement?: string;
  motion?: string | Record<string, unknown>;
  autoBackground?: boolean;
  text?: string;
  title?: string;
  kicker?: string;
  body?: string;
  src?: string;
  direction?: string;
  label?: string;
  color?: string;
  size?: number;
  block?: string;
  props?: Record<string, unknown>;
  durationMs?: number;
  [k: string]: unknown;
}

export interface ArgoSceneCue {
  scene?: string;
  text?: string;
  voice?: string;
  playbackSpeed?: number;
  overlay?: ArgoOverlay | null;
  durationMs?: number;
  [k: string]: unknown;
}

export interface ArgoNormalizeResult {
  overlay: SceneOverlayCue | null;
  warnings: string[];
}

const ARGO_ONLY_OVERLAY_TYPES = new Set(["hf-component", "hf-block"]);

/** Estimate narration length (Chinese ~4 chars/s + English ~2.5 words/s). */
export function estimateNarrationMs(text: string | undefined): number {
  const s = String(text || "").trim();
  if (!s) return 0;
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length;
  const words = s.replace(/[\u3400-\u9fff]/g, " ").trim().split(/\s+/).filter(Boolean).length;
  return Math.max(300, Math.round((cjk / 4 + words / 2.5) * 1000));
}

/** Map an Argo motion value (string preset or GSAP object) to our preset + warning. */
export function normalizeArgoMotion(motion: ArgoOverlay["motion"], label = "overlay"): { motion: string; warnings: string[] } {
  if (motion === undefined || motion === null) return { motion: "fade-in", warnings: [] };
  if (typeof motion === "string") {
    if (["none", "fade-in", "slide-in"].includes(motion)) return { motion, warnings: [] };
    return { motion: "fade-in", warnings: [`${label}.motion "${motion}" is not a preset — mapped to fade-in`] };
  }
  if (typeof motion === "object") {
    const m = motion as Record<string, any>;
    if (m.type === "gsap") {
      // map declared GSAP entrances to the closest CSS preset so the cue still animates
      const from = m.in?.from || m.out?.to || {};
      const slide = Math.abs(Number(from.x) || 0) > 0 || Math.abs(Number(from.y) || 0) > 0;
      return {
        motion: slide ? "slide-in" : "fade-in",
        warnings: [`${label}.motion is a GSAP object — mapped to ${slide ? "slide-in" : "fade-in"} (raw GSAP is not executed)`],
      };
    }
    return { motion: "fade-in", warnings: [`${label}.motion object is not supported — mapped to fade-in`] };
  }
  return { motion: "fade-in", warnings: [`${label}.motion has an unknown type — mapped to fade-in`] };
}

/** Normalize one Argo overlay cue into our overlay schema (null = drop with warning). */
export function normalizeArgoOverlay(cue: ArgoOverlay | null | undefined, label = "overlay"): ArgoNormalizeResult {
  const warnings: string[] = [];
  if (!cue || typeof cue !== "object") return { overlay: null, warnings: [`${label}: not an object`] };
  const type = String(cue.type || "");
  if (ARGO_ONLY_OVERLAY_TYPES.has(type)) {
    return { overlay: null, warnings: [`${label}: "${type}" (hyperframes) has no equivalent — cue dropped`] };
  }
  if (!(OVERLAY_TYPES as readonly string[]).includes(type)) {
    return { overlay: null, warnings: [`${label}: unknown overlay type "${type}" — cue dropped`] };
  }
  if (cue.placement !== undefined && !(ZONES as readonly string[]).includes(String(cue.placement))) {
    warnings.push(`${label}.placement "${cue.placement}" is unknown — using bottom-center`);
  }
  const motion = normalizeArgoMotion(cue.motion, label);
  warnings.push(...motion.warnings);
  const out: SceneOverlayCue = {
    type,
    placement: (ZONES as readonly string[]).includes(String(cue.placement)) ? String(cue.placement) : "bottom-center",
    motion: motion.motion,
  };
  if (typeof cue.autoBackground === "boolean") out.autoBackground = cue.autoBackground;
  for (const k of ["text", "title", "kicker", "body", "src", "label", "color"] as const) {
    if (typeof cue[k] === "string") (out as unknown as Record<string, unknown>)[k] = cue[k];
  }
  if (cue.direction !== undefined) {
    if ((ARROW_DIRECTIONS as readonly string[]).includes(String(cue.direction))) out.direction = String(cue.direction);
    else warnings.push(`${label}.direction "${cue.direction}" is unknown — using down`);
  }
  if (cue.size !== undefined && Number.isFinite(Number(cue.size))) out.size = Number(cue.size);
  if (cue.durationMs !== undefined && Number.isFinite(Number(cue.durationMs))) out.ms = Math.max(100, Math.round(Number(cue.durationMs)));
  if (type === "block") {
    const block = String(cue.block || "");
    if (!(OVERLAY_BLOCKS as readonly string[]).includes(block) || block === "custom") {
      return { overlay: null, warnings: [...warnings, `${label}.block "${block}" is not a bundled block — cue dropped`] };
    }
    out.block = block;
    if (cue.props && typeof cue.props === "object" && !Array.isArray(cue.props)) out.props = { ...cue.props } as Record<string, unknown>;
  }
  // required-field sanity (mirrors validateScene)
  if (["lower-third", "callout", "badge"].includes(type) && !out.text) warnings.push(`${label}: "${type}" has no text`);
  if (type === "headline-card" && !out.title) warnings.push(`${label}: headline-card has no title`);
  if (type === "image-card" && !out.src) warnings.push(`${label}: image-card has no src`);
  return { overlay: out, warnings };
}

/** Accept bare arrays or `{ scenes: [...] }`. */
export function asArgoCueList(manifest: unknown): ArgoSceneCue[] {
  if (Array.isArray(manifest)) return manifest as ArgoSceneCue[];
  if (manifest && typeof manifest === "object" && Array.isArray((manifest as { scenes?: unknown }).scenes)) {
    return (manifest as { scenes: ArgoSceneCue[] }).scenes;
  }
  return [];
}

function slugId(name: string, used: Set<string>): string {
  const base = String(name || "scene").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "scene";
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

export interface MergeResult {
  scene: DemoScene;
  warnings: string[];
  applied: number;
  appended: number;
}

/**
 * Merge an Argo manifest into an existing scene.
 *  mode: merge (match by id → narration → append), append (always append), replace (rebuild).
 * Argo scenes carry narration/overlay/voice, not actions — unmatched scenes become
 * paced `wait` steps so the cue can still be previewed/exported.
 */
export function mergeArgoManifest(scene: DemoScene, manifest: unknown, mode: "merge" | "append" | "replace" = "merge"): MergeResult {
  const cues = asArgoCueList(manifest);
  const warnings: string[] = [];
  const used = new Set<string>();
  for (const st of scene.steps || []) if (typeof st.id === "string") used.add(st.id);
  const next = JSON.parse(JSON.stringify(scene)) as DemoScene;
  if (mode === "replace") next.steps = [];
  let applied = 0;
  let appended = 0;

  const applyToStep = (step: SceneStep, cue: ArgoSceneCue): void => {
    const text = String(cue.text || "").trim();
    if (text) step.narration = text;
    if (cue.voice && typeof cue.voice === "string") step.voice = cue.voice;
    if (cue.playbackSpeed !== undefined && Number.isFinite(Number(cue.playbackSpeed))) {
      const s = Math.max(0.25, Math.min(4, Number(cue.playbackSpeed)));
      if (s !== 1) step.playbackSpeed = s;
    }
    if (cue.overlay) {
      const norm = normalizeArgoOverlay(cue.overlay, `scene "${cue.scene || "?"}"`);
      warnings.push(...norm.warnings);
      if (norm.overlay) step.overlay = norm.overlay;
    } else if (cue.overlay === null) {
      delete step.overlay;
    }
  };

  const makeWaitStep = (cue: ArgoSceneCue, index: number): SceneStep => {
    const id = cue.scene ? slugId(String(cue.scene), used) : slugId(`scene-${index + 1}`, used);
    const ms = Number.isFinite(Number(cue.durationMs)) && Number(cue.durationMs) > 0
      ? Math.round(Number(cue.durationMs))
      : Math.max(600, estimateNarrationMs(cue.text));
    const step: SceneStep = { action: "wait", ms };
    applyToStep(step, cue);
    step.id = id;
    return step;
  };

  cues.forEach((cue, k) => {
    if (!cue || typeof cue !== "object") { warnings.push(`scene[${k}]: not an object — skipped`); return; }
    if (mode === "append" || mode === "replace") {
      next.steps.push(makeWaitStep(cue, k));
      appended++;
      return;
    }
    const byId = cue.scene ? next.steps.find((s) => s.id === cue.scene) : undefined;
    const byNarration = !byId && cue.text ? next.steps.find((s) => s.narration && s.narration === cue.text) : undefined;
    const target = byId || byNarration;
    if (target) {
      applyToStep(target, cue);
      if (!target.id && cue.scene) target.id = slugId(String(cue.scene), used);
      applied++;
      return;
    }
    next.steps.push(makeWaitStep(cue, k));
    appended++;
  });

  return { scene: next, warnings, applied, appended };
}

/** Export our scene as an Argo-compatible scenes manifest (bare array). */
export function sceneToArgoManifest(scene: DemoScene): { manifest: ArgoSceneCue[]; warnings: string[] } {
  const warnings: string[] = [];
  const manifest: ArgoSceneCue[] = [];
  const used = new Set<string>();
  if (scene.checks !== undefined) warnings.push("scene.checks has no Argo equivalent — dropped");
  (scene.steps || []).forEach((step, i) => {
    // Gates are execution-time assertions, Argo has no equivalent: say so instead
    // of silently losing them (also for steps that are skipped entirely below).
    if ((Array.isArray(step.guard) && step.guard.length) || (Array.isArray(step.expect) && step.expect.length) || step.checks !== undefined) {
      warnings.push(`step ${i}: guard/expect/checks have no Argo equivalent — dropped`);
    }
    if (!step.narration && !step.overlay) return;
    const name = step.id && !used.has(step.id) ? step.id : slugId(step.id || `step-${i + 1}`, used);
    used.add(name);
    const cue: ArgoSceneCue = { scene: name };
    if (step.narration) cue.text = step.narration;
    if (step.voice) cue.voice = step.voice;
    if (step.playbackSpeed && step.playbackSpeed !== 1) cue.playbackSpeed = step.playbackSpeed;
    if (step.overlay) {
      const ov = step.overlay as SceneOverlayCue;
      if (ov.type === "badge") {
        cue.overlay = { type: "callout", placement: ov.placement, motion: ov.motion, text: ov.text, color: ov.color } as ArgoOverlay;
        warnings.push(`step ${i}: badge is an extension — exported as a callout`);
      } else if (ov.type === "block" && ov.block === "custom") {
        warnings.push(`step ${i}: custom HTML block has no Argo equivalent — overlay omitted`);
      } else {
        const o: ArgoOverlay = {
          type: ov.type,
          placement: ov.placement,
          motion: ov.motion,
          autoBackground: ov.autoBackground,
        };
        for (const k of ["text", "title", "kicker", "body", "src", "direction", "label", "color", "size", "block", "props"] as const) {
          if (ov[k] !== undefined) (o as Record<string, unknown>)[k] = ov[k];
        }
        cue.overlay = o;
      }
    }
    manifest.push(cue);
  });
  return { manifest, warnings };
}

/** Map a subset of Argo config (JSON form) onto our scene fields. */
export function argoConfigPatch(config: Record<string, any> | null | undefined): { patch: Record<string, any>; warnings: string[] } {
  const warnings: string[] = [];
  const patch: Record<string, any> = {};
  if (!config || typeof config !== "object") return { patch, warnings };
  const video = config.video && typeof config.video === "object" ? config.video : null;
  if (video) {
    if (video.width && video.height) {
      patch.target = { ...(patch.target || {}), viewport: { width: Math.round(Number(video.width)), height: Math.round(Number(video.height)), ...(video.deviceScaleFactor ? { deviceScaleFactor: Number(video.deviceScaleFactor) } : {}) } };
    }
    if (video.fps) patch.capture = { ...(patch.capture || {}), fps: Math.min(60, Math.max(10, Math.round(Number(video.fps)))) };
    if (video.captureMode) {
      const m = String(video.captureMode);
      if (m === "jpeg-stitch") patch.capture = { ...(patch.capture || {}), mode: "jpeg-stitch" };
      else if (m === "webm") patch.capture = { ...(patch.capture || {}), mode: "video" };
      else warnings.push(`video.captureMode "${m}" has no equivalent — using jpeg-stitch`);
    }
      if (video.browser && String(video.browser) !== "chromium") warnings.push(`video.browser "${video.browser}" is not supported — chromium is used`);
    if (video.cursorHighlight === false) patch.cursor = false;
    else if (video.cursorHighlight === true) patch.cursor = { mode: "continuous" };
    else if (video.cursorHighlight && typeof video.cursorHighlight === "object") {
      const c = video.cursorHighlight;
      patch.cursor = {
        mode: c.mode === "click" ? "click" : "continuous",
        ...(c.color ? { color: String(c.color) } : {}),
        ...(c.radius ? { radius: Number(c.radius) } : {}),
        ...(c.opacity !== undefined ? { opacity: Number(c.opacity) } : {}),
        ...(c.pulse !== undefined ? { pulse: Boolean(c.pulse) } : {}),
        ...(c.clickRipple !== undefined ? { clickRipple: Boolean(c.clickRipple) } : {}),
      };
    }
  }
  const tts = config.tts && typeof config.tts === "object" ? config.tts : null;
  if (tts) {
    patch.tts = { ...(patch.tts || {}) };
    if (tts.defaultVoice) patch.tts.voice = String(tts.defaultVoice);
    if (tts.defaultSpeed !== undefined) patch.tts.rate = `${Math.round((Number(tts.defaultSpeed) - 1) * 100)}%`;
    if (tts.engine) patch.tts.engine = String(tts.engine);
    if (tts.baseUrl) patch.tts.baseUrl = String(tts.baseUrl);
    if (tts.model) patch.tts.model = String(tts.model);
  }
  const overlays = config.overlays && typeof config.overlays === "object" ? config.overlays : null;
  if (overlays) {
    patch.overlays = {
      ...(overlays.autoBackground !== undefined ? { autoBackground: Boolean(overlays.autoBackground) } : {}),
      ...(overlays.defaultPlacement && (ZONES as readonly string[]).includes(String(overlays.defaultPlacement)) ? { defaultPlacement: String(overlays.defaultPlacement) } : {}),
    };
  }
  const exp = config.export && typeof config.export === "object" ? config.export : null;
  if (exp) {
    patch.output = { ...(patch.output || {}) };
    if (exp.transition && typeof exp.transition === "object") {
      const t = String(exp.transition.type || "");
      if ((TRANSITION_TYPES as readonly string[]).includes(t)) patch.output.transition = { type: t, durationMs: Number(exp.transition.durationMs) || 800 };
      else if (t === "shader") {
        patch.output.transition = { type: "flash-white", durationMs: Number(exp.transition.durationMs) || 800 };
        warnings.push("export.transition shader → flash-white (WebGL shaders are substituted)");
      } else if (t) warnings.push(`export.transition "${t}" has no equivalent — transition dropped`);
    }
    if (exp.speedRamp && typeof exp.speedRamp === "object") {
      patch.output.speedRamp = { ...(exp.speedRamp.gapSpeed ? { gapSpeed: Number(exp.speedRamp.gapSpeed) } : {}), ...(exp.speedRamp.minGapMs !== undefined ? { minGapMs: Number(exp.speedRamp.minGapMs) } : {}) };
    }
    if (exp.audio && typeof exp.audio === "object") {
      patch.output.audio = {
        ...(exp.audio.loudnorm !== undefined ? { loudnorm: Boolean(exp.audio.loudnorm) } : {}),
        ...(exp.audio.music ? { music: String(exp.audio.music) } : {}),
        ...(exp.audio.musicVolume !== undefined ? { musicVolume: Number(exp.audio.musicVolume) } : {}),
      };
    }
    if (exp.frame && typeof exp.frame === "object") {
      patch.output.frame = {
        ...(exp.frame.padding !== undefined ? { padding: Number(exp.frame.padding) } : {}),
        ...(exp.frame.borderRadius !== undefined ? { borderRadius: Number(exp.frame.borderRadius) } : {}),
        ...(exp.frame.shadow !== undefined ? { shadow: Number(exp.frame.shadow) } : {}),
        ...(exp.frame.background ? { background: exp.frame.background } : {}),
      };
    }
    if (exp.sharpen !== undefined) patch.output.sharpen = exp.sharpen === true ? { strength: 0.5 } : exp.sharpen ? { strength: Number(exp.sharpen.strength) || 0.5 } : false;
    if (Array.isArray(exp.formats)) {
      const formats = exp.formats.map(String).filter((f) => ["9:16", "1:1", "gif"].includes(f));
      if (formats.length) patch.output.formats = formats;
      const dropped = exp.formats.map(String).filter((f) => !["9:16", "1:1", "gif"].includes(f));
      if (dropped.length) warnings.push(`export.formats dropped: ${dropped.join(", ")}`);
    }
    if (exp.crf !== undefined) patch.output.crf = Math.max(14, Math.min(32, Math.round(Number(exp.crf))));
    if (exp.preset) patch.output.preset = String(exp.preset);
  }
  return { patch, warnings };
}

/** Convert a bare Argo manifest (or {scenes}) into a minimal scene, when no scene.json exists. */
export function argoManifestToScene(manifest: unknown, opts: { name?: string; targetUrl?: string } = {}): { scene: DemoScene; warnings: string[] } {
  const cues = asArgoCueList(manifest);
  const base: DemoScene = {
    name: opts.name || "argo-import",
    target: {
      url: opts.targetUrl && /^https?:\/\//.test(opts.targetUrl) ? opts.targetUrl : "https://example.com/",
      viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
      browser: "chromium",
      headless: true,
    },
    tts: { voice: "zh-CN-XiaoxiaoNeural" },
    subtitle: { style: "bottom-bar", lang: "zh-CN" },
    output: { format: "mp4", crf: 21, preset: "medium", gpu: true, chapters: true },
    vars: {},
    steps: [],
    onError: "abort",
  };
  const merged = mergeArgoManifest(base, cues, "replace");
  return { scene: merged.scene, warnings: merged.warnings };
}

/** Detect and convert Argo input before validation/write. Non-Argo objects pass through. */
export function normalizeSceneInput(raw: unknown, opts: { name?: string; targetUrl?: string } = {}): { scene: unknown; converted: boolean; warnings: string[] } {
  if (Array.isArray(raw)) {
    const { scene, warnings } = argoManifestToScene(raw, opts);
    return { scene, converted: true, warnings };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.scenes) && !Array.isArray(obj.steps)) {
      const { scene, warnings } = argoManifestToScene(obj.scenes, { name: obj.name as string | undefined || opts.name, targetUrl: opts.targetUrl });
      const out = { ...scene, ...obj, steps: scene.steps } as Record<string, unknown>;
      delete out.scenes;
      // merge structured sections instead of replacing the defaults wholesale
      for (const k of ["target", "capture", "tts", "overlays", "output"]) {
        if (obj[k] && typeof obj[k] === "object") out[k] = { ...(scene as unknown as Record<string, any>)[k], ...(obj[k] as object) };
      }
      return { scene: out, converted: true, warnings };
    }
  }
  return { scene: raw, converted: false, warnings: [] };
}

/** True when the input looks like an Argo scenes manifest. */
export function isArgoManifest(raw: unknown): boolean {
  if (Array.isArray(raw)) return raw.length === 0 || raw.every((x) => x && typeof x === "object" && ("scene" in (x as object) || "text" in (x as object)));
  return !!(raw && typeof raw === "object" && Array.isArray((raw as { scenes?: unknown }).scenes));
}
