/**
 * scene — scene.json schema (v2) validation + expression helpers.
 *
 * A scene is the project's core asset: a deterministic, replayable UI-automation
 * script with narration nodes. Written by humans/AI during authoring; replayed
 * verbatim by the runner (zero AI at runtime; `ai-decide` decisions are the only
 * scripted AI interaction, `ai-fix` the only reactive one).
 *
 * v2 adds the presentation layer (Argo parity): typed overlays, cursor highlight,
 * camera moves, DOM effects, capture mode (CDP jpeg-stitch), transitions, speed
 * ramp, audio processing, frame/sharpen polish and multi-format export.
 * Field-level rules mirror docs/aiti-video-studio-plan.md §3.1 + §14/§16.
 */

import { pacingValues, type ScenePacing } from "../shared/pacing.ts";
import { DEFAULT_BASE_LANGUAGE, defaultVoiceForLanguage, isLanguageId, normalizeLanguage } from "../shared/languages.ts";
import { validateRules, type PolyphoneRule, type ScenePronounce } from "../shared/pronounce.ts";
import { normalizeAnnotate } from "../runner/annotate.mjs";
import { BROWSER_CHECK_KINDS, CHECK_EXEMPT_ACTIONS, CHECK_ONFAIL, DESKTOP_CHECK_KINDS, DESKTOP_INPUT_ACTIONS, checkKindAllowed, isNativeCheck, normalizeChecksConfig, stepHasEffectiveChecks } from "../runner/checks.mjs";

export type { ScenePacing } from "../shared/pacing.ts";
export type { PolyphoneRule, ScenePronounce } from "../shared/pronounce.ts";

/** Type marker written by defaultScene / writeSceneFile (P1b); legacy scenes without it stay valid. */
export const SCENE_FORMAT = "video-studio-scene@2";

export interface SceneTarget {
  url: string;
  /** host (default), the aiti-ui-env default virtual VNC display, or `vnc:<n>` for one screen. */
  display?: "host" | "vnc" | `vnc:${number}`;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  storageState?: string;
  /** Browser language (BCP-47). Unset = follow the scene's active language.
   *  (Replaces the legacy target.locale, which is no longer read.) */
  browserLanguage?: string;
  browser?: string;
  headless?: boolean;
  /** Mobile emulation (touch viewport demos, Argo's mobile recipe). */
  isMobile?: boolean;
  hasTouch?: boolean;
}

export interface SceneBrowser {
  /** URL opened by the visible desktop browser (falls back to target.url). */
  url?: string;
  width?: number;
  height?: number;
  title?: string;
  /** Use a Chromium --app window (no tab bar/address bar). */
  appMode?: boolean;
  /** Chromium kiosk/fullscreen on top of appMode. */
  kiosk?: boolean;
  /** Persistent browser profile directory (relative to project). */
  profile?: string;
  /** Capture browser steps from the page (CDP) and cut them into the desktop video. */
  captureSegments?: boolean;
  /** Optional boundary transition between desktop and browser segments. */
  segmentTransition?: { type?: "none" | "dip" | "fade" | "crossfade" | "wipe-left" | "wipe-right"; ms?: number };
  args?: string[];
}

export interface SceneCaptionStyle {
  /** Bubble text size in px (10..120). */
  fontSize?: number;
  /** Font weight (100..900). */
  fontWeight?: number;
  /** CSS color for the text (max 64 chars). */
  color?: string;
  /** CSS background for the bubble; "transparent" removes the box (max 64 chars). */
  background?: string;
  /** Corner radius in px (0..80). */
  radius?: number;
}

/** Desktop privacy cover drawn by an aiti-desktop-widget window inside the recording. */
export interface SceneSystemRedaction {
  /** Region inside the capture rect (px, relative to it). */
  region: { x: number; y: number; width: number; height: number };
  /** CSS color (<=64 chars); defaults to an opaque dark panel. */
  color?: string;
  /** 0..1 opacity on top of the color. */
  opacity?: number;
  pattern?: "solid" | "grid" | "stripes";
  /**
   * cover = opaque window on the desktop (pixels hidden while recording);
   * mosaic = pixelate that region of the finished video (no window, content visible but blocky).
   */
  mode?: "cover" | "mosaic";
  /** Mosaic block size in px (4..64, default 12). */
  blocks?: number;
}

export interface SceneSystem {
  /** native = xdotool/wmctrl; mcp = MCP stdio computer-use input driver. */
  driver?: "native" | "mcp";
  /** Always-on covers for sensitive screen areas; they are captured (that is the point). */
  redact?: SceneSystemRedaction[];
  capture?: { monitor?: string; region?: { x: number; y: number; width: number; height: number }; window?: string; fps?: number; cursor?: boolean; follow?: boolean };
  audio?: { system?: boolean; monitor?: string; device?: string; volume?: number };
  /** Optional MCP stdio computer-use server (driver: "mcp"). */
  mcp?: { command?: string; args?: string[]; tool?: string };
  /** Desktop subtitle overlay backend. widget = aiti-desktop-widget frameless shell; gtk avoids the Chromium "Chrome for Testing" banner. */
  caption?: { backend?: "gtk" | "shared" | "widget" | "auto"; desktopWidgetBin?: string; style?: SceneCaptionStyle };
  /** Optional real interactive HTML window captured by the desktop recorder. */
  overlayWindow?: { src: string; x?: number; y?: number; width?: number; height?: number; title?: string; interactive?: boolean; enter?: { type?: "slide-left" | "slide-right" | "slide-up" | "slide-down" | "fade"; durationMs?: number }; exit?: { type?: "slide-left" | "slide-right" | "slide-up" | "slide-down" | "fade"; durationMs?: number } };
}

export interface SceneCapture {
  /** jpeg-stitch = CDP paint-time frames (VFR, crisp, no white lead-in); video = Playwright recordVideo. */
  mode?: "jpeg-stitch" | "video";
  fps?: number;
  quality?: number;
  /** Follow a popup opened by a click step (default false); switch back with the switch-page action. */
  followPopup?: boolean;
  /** Wait for this selector before capture starts (the runner opens target.url first). */
  readySelector?: string;
  /** Extra settle time after readySelector matches (0..10000 ms). */
  settleMs?: number;
  /** Timeout for the pre-capture navigation/ready wait (1000..600000 ms; default 60000). */
  readyTimeoutMs?: number;
}

export interface SceneCursor {
  mode?: "continuous" | "click";
  color?: string;
  radius?: number;
  pulse?: boolean;
  clickRipple?: boolean;
  opacity?: number;
}

export interface SceneOverlayDefaults {
  theme?: "auto" | "dark" | "light";
  autoBackground?: boolean;
  defaultPlacement?: string;
}

export interface SceneOverlayCue {
  type: string;
  /** Per-cue contrast override (Argo's autoBackground flag supported too). */
  theme?: "auto" | "dark" | "light";
  /** Curated demo block name (type: "block"). */
  block?: string;
  /** Free-form block props (escaped at render time). */
  props?: Record<string, unknown>;
  text?: string;
  title?: string;
  kicker?: string;
  body?: string;
  src?: string;
  direction?: string;
  label?: string;
  color?: string;
  size?: number;
  placement?: string;
  motion?: string;
  ms?: number;
  autoBackground?: boolean;
  /** Complex overlay rasterization: delay after showing before the snapshot (ms). */
  snapshotDelayMs?: number;
  /** Record a frame sequence and composite it as a transparent WebM (complex overlays only). */
  animate?: boolean;
  /** Animation capture window in ms (100..5000); default 900. */
  animationMs?: number;
  /** Animation capture rate (2..20 fps); default 10. */
  animationFps?: number;
  /** Per-language text overrides resolved by applySceneLanguage. */
  i18n?: Record<string, { text?: string; title?: string; kicker?: string; body?: string; label?: string }>;
  /** Per-language block prop overrides (type: "block"). */
  propsI18n?: Record<string, Record<string, unknown>>;
}

export interface SceneFx {
  type: string;
  selector?: string;
  color?: string;
  dim?: number;
  padding?: number;
  spread?: string;
  emoji?: string | string[];
  ms?: number;
}

export interface SceneCamera {
  selector?: string;
  scale?: number;
  durationMs?: number;
  holdMs?: number;
}

export interface SceneStep {
  action: string;
  id?: string;
  /** Human-readable step name; also used by scene-level redact.steps filters. */
  name?: string;
  /** Privacy masks active only while this step runs (plus global scene rules). */
  redact?: SceneRedaction[];
  /** Runtime-only marker set by eager dynamic `ctx.step` results; never written to scene.json. */
  origin?: "dynamic";
  executedDuringDemo?: boolean;
  replay?: "skip";
  /** Narration in `scene.baseLanguage`. */
  narration?: string;
  /** Translations keyed by BCP-47 language (e.g. "en-US"). */
  narrationI18n?: Record<string, string>;
  /** Action text translations (e.g. the message a `type` step sends). */
  textI18n?: Record<string, string>;
  /** user-confirm prompt/detail translations. */
  promptI18n?: Record<string, string>;
  detailI18n?: Record<string, string>;
  /** Per-step TTS voice override (Argo scenes manifest `voice`). */
  voice?: string;
  /** Per-step TTS model override (multi-model local service; e.g. hojo-40m / hojo-80m). */
  model?: string;
  /** Per-step TTS-input polyphone rules appended after scene-level pronounce (audio only). */
  pronounce?: ScenePronounce;
  pace?: { preMs?: number; postMs?: number };
  when?: string;
  /** Pre-action gate: the action does not run until every item passes (runner/checks.mjs). */
  guard?: Array<Record<string, unknown>>;
  /** Post-action gate: the step does not finish until every item passes. */
  expect?: Array<Record<string, unknown>>;
  /** Step exception: "off" (or false) disables implicit gates and the require policy; explicit guard/expect still run. */
  checks?: "off" | false;
  /** Step ids/names that must have completed; skipped (record) or warned (live) otherwise. */
  dependsOn?: string[];
  shot?: boolean;
  overlay?: SceneOverlayCue;
  fx?: SceneFx[];
  camera?: SceneCamera;
  playbackSpeed?: number;
  /** script action: project-local module + exported function. */
  module?: string;
  entry?: string;
  args?: Record<string, unknown>;
  timeoutMs?: number;
  check?: "run" | "skip";
  /** dynamic action: max returned steps (1..50). */
  maxSteps?: number;
  /** media action (P1a image). */
  kind?: "image" | "video" | "audio" | "confirm" | "choose" | "input";
  src?: string;
  durationMs?: number;
  fit?: "contain" | "cover";
  background?: string;
  subtitle?: {
    text?: string;
    src?: string;
    offsetMs?: number;
    /** Multi-segment subtitle model (see aiti-video-studio-ai-video-subtitles-plan). */
    mode?: "explicit" | "asr" | "tts" | "off";
    asrEngine?: "mock" | "local" | "cloud";
    /** Optional AI correction pass after ASR (default off; needs invokeAI). */
    alignAi?: boolean;
    hotwords?: string;
    /** Cue placement override: top keeps clear of generated-video watermarks. */
    position?: "top" | "bottom";
    language?: string;
    segments?: Array<{ id?: string; text: string; textI18n?: Record<string, string>; startMs: number; endMs: number; source?: "explicit" | "asr" | "tts" | "mock" }>;
    maxCharsPerLine?: number;
    maxLines?: number;
    minDurationMs?: number;
    maxDurationMs?: number;
  };
  audioVolume?: number;
  trimStartMs?: number;
  /** media: loop short video instead of freezing the last frame. */
  loop?: boolean;
  /** media audio: optional still image shown for the segment. */
  poster?: string;
  /** media: render in the browser and record the overlay instead of segment prepass. */
  capture?: boolean;
  // per-action fields (loose typing; validateScene enforces presence/shape)
  [k: string]: unknown;
}

export interface SceneAudio {
  loudnorm?: boolean;
  music?: string;
  musicVolume?: number;
  /** Duck background music under narration cues: true (defaults) or {db, attackMs, releaseMs}. */
  duck?: boolean | { db?: number; attackMs?: number; releaseMs?: number };
  /** Optional one-line attribution for the background music (rendered in report.md Credits). */
  musicCredit?: string;
  /** Optional license / terms reference for the background music (rendered in report.md Credits). */
  musicTerms?: string;
}

export interface SceneTransition {
  type?: string;
  durationMs?: number;
}

export interface SceneFrame {
  padding?: number;
  borderRadius?: number;
  shadow?: number;
  background?: { type?: "auto" | "solid" | "gradient"; value?: string };
}

export interface SceneOutputMetadata {
  /** MP4 ©nam atom; written only when explicitly provided (no auto-fill). */
  title?: string;
  artist?: string;
  description?: string;
  comment?: string;
  copyright?: string;
}

export interface SceneOutput {
  format?: string;
  crf?: number;
  preset?: string;
  gpu?: boolean;
  speed?: number;
  sharpen?: boolean | { strength?: number };
  motionBlur?: boolean | { intensity?: number };
  frame?: SceneFrame;
  transition?: SceneTransition;
  speedRamp?: { gapSpeed?: number; minGapMs?: number };
  audio?: SceneAudio;
  formats?: string[];
  chapters?: boolean;
  /** false = do not mux mov_text soft subtitle tracks into the MP4 (default: embed). */
  embedSubtitles?: boolean;
  /** Descriptive MP4 metadata atoms; only the provided fields are written. */
  metadata?: SceneOutputMetadata;
}

export interface SceneRedaction {
  /** CSS selector; matching elements are masked before/while captured (main frame and same-origin iframes). */
  selector: string;
  /** Optional step names/ids; omit = always active at scene level. */
  steps?: string[];
  /** mosaic (pixelate img/video; blur fallback), blur, cover. */
  mode?: "mosaic" | "blur" | "cover";
  /** Pixel block size for mosaic (4..64). */
  blocks?: number;
  /** Blur radius in px (0..60). */
  blur?: number;
  /** Privacy cover color. */
  color?: string;
  /** Optional element-relative area (0..1). Omit to mask the whole element. */
  region?: { x?: number; y?: number; width?: number; height?: number; padding?: number };
}

export interface SceneInteractionDefaults {
  /** true = cut the human wait out of the video (default); false = keep it (manual/teaching). */
  pauseCapture?: boolean;
  /** show the prompt inside the recorded page while waiting (defaults to true when keeping). */
  showInPage?: boolean;
}

export type SetupCleanupPolicy = "default" | "always" | "never";

/** Readiness probe for a setup service (VS Code serverReadyAction analog). */
export interface SceneSetupReady {
  /** TCP port to probe (127.0.0.1). */
  port?: number;
  /** Absolute http(s) URL to poll. */
  url?: string;
  /** Expected HTTP status for url probes; any response counts when omitted. */
  status?: number;
  /** stdout/stderr regex; service is ready when a log line matches. */
  pattern?: string;
  /** Which stream pattern watches (default: both). */
  stream?: "stdout" | "stderr";
}

/** One pre-launch service (VS Code launch.json-style). */
export interface SceneSetupLaunch {
  /** Display name; also the log file name and (docker) container slug. */
  name: string;
  type: "npx" | "docker" | "node" | "command";
  /** Accepted for launch.json familiarity; only "launch" is valid. */
  request?: "launch";
  /** npx: package/binary name (`npx --yes <package> [args…]`). */
  package?: string;
  /** command: executable (bare name resolved via PATH, or absolute path). */
  command?: string;
  /** node: program path (relative to cwd). */
  program?: string;
  /** docker: image reference. */
  image?: string;
  /** npx/command/node: command arguments. docker: extra `docker run` flags before the image. */
  args?: string[];
  /** docker: arguments appended after the image (container command). */
  imageArgs?: string[];
  /** Working directory; supports ${projectDir}/${workspaceFolder}/${runDir}/${env:VAR}. */
  cwd?: string;
  /** Extra environment variables for the process (docker: passed via -e). */
  env?: Record<string, string>;
  /** KEY=VALUE file (relative to projectDir, # comments); explicit env wins over envFile. */
  envFile?: string;
  /** docker: port mappings [bind:]host:container[/tcp|udp]. */
  ports?: string[];
  /** docker: volumes as "host:container[:ro|rw]" strings or { host, container, readOnly? }. */
  volumes?: Array<string | { host: string; container: string; readOnly?: boolean }>;
  /** docker: user-defined network (containers on it resolve each other by name). */
  network?: string;
  /** docker: extra container labels (defaults include service + project hash). */
  labels?: Record<string, string>;
  /** docker: image pull policy. */
  pull?: "missing" | "always" | "never";
  /** docker: pass --init (PID 1 signal reaping). */
  init?: boolean;
  /** Readiness probe; when the probe already passes the service is reused, not spawned. */
  ready?: SceneSetupReady;
  /** Readiness wait timeout in ms (1000..120000, default 30000). */
  timeoutMs?: number;
  /** One-shot prepare step (non-docker): wait for exit 0 before starting later services. */
  wait?: boolean;
  /** auto (default): stop when the run ends per the cleanup policy; keep: preserve (inspect). */
  stop?: "auto" | "keep";
  /** Files/directories to delete when this service is stopped (junk: sqlite/uploads/logs…). */
  cleanPaths?: string[];
}

/** One Playwright assertion (setup.verify entries and verify steps share this shape). */
export interface SceneVerifyAssert {
  kind: "title" | "url" | "visible" | "hidden" | "text" | "count" | "attribute" | "status";
  selector?: string;
  /** Expected value (title/text/attribute); regex source when regex:true. */
  value?: string;
  /** URL substring (or regex source when regex:true). */
  pattern?: string;
  /** attribute: attribute name. */
  name?: string;
  /** count comparison operator (default "=="). */
  op?: "==" | ">=" | "<=" | ">" | "<";
  /** status: expected HTTP status code. */
  status?: number;
  /** Treat value/pattern as a regular expression. */
  regex?: boolean;
  /** text: substring match instead of exact equality. */
  contains?: boolean;
  /** status: request URL (absolute, or relative resolved against the verify entry url). */
  url?: string;
}

/** One pre-flight verify pass entry (runs before recording; not part of the video). */
export interface SceneSetupVerifyEntry {
  name?: string;
  /** Optional navigation before asserting (absolute URL). */
  url?: string;
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  /** Overall assertion budget in ms (1000..120000, default 10000). */
  timeoutMs?: number;
  asserts: SceneVerifyAssert[];
}

/** Pre-launch environment block: services + file cleanup + post-run script + pre-flight verification. */
export interface SceneSetup {
  /** Cleanup policy: default (per-service stop) / always (force all) / never (keep for inspection). */
  cleanup?: SetupCleanupPolicy;
  launch?: SceneSetupLaunch[];
  /** Run-level junk files/directories to delete when cleanup applies (app uploads/exports/temp dbs…). */
  clean?: string[];
  /** Cleanup-phase script (trusted scripts/*.mjs, postDebugTask analog): runs while services are still up. */
  postComplete?: { module: string; entry?: string; args?: Record<string, unknown>; timeoutMs?: number };
  verify?: SceneSetupVerifyEntry[];
}

export interface SceneFilmCue {
  /** Cue start on the film timeline (ms). */
  at: number;
  /** Narration text (TTS audio + burned/soft subtitle). */
  text: string;
  /** Minimum on-screen hold from the cue start (ms); the subtitle/step runs max(ms, narration duration). */
  ms?: number;
  /** Optional TTS voice override for this cue. */
  voice?: string;
}

/** Seek-driven local HTML animation (surface=film): every frame is rendered by calling `seek(t, frame)`. */
export interface SceneFilm {
  /** Project-relative HTML entry (e.g. "film/index.html"), no ".." and no absolute path. */
  src: string;
  /** Total film duration in ms (100..3600000). */
  durationMs: number;
  /** Render frame rate (5..60; default 30). */
  fps?: number;
  /** Global function path called per frame: default "__seek" (fn(tSeconds, frameIndex), may return a Promise). */
  seek?: string;
  /** How long to wait for the seek function after page load (ms, 500..120000; default 15000). */
  seekTimeoutMs?: number;
  /** Page background CSS color (default "#000000"). */
  background?: string;
  /** Narration cues on the film timeline, sorted by ascending `at`. */
  cues?: SceneFilmCue[];
}

export interface DemoScene {
  /** Explicit scene format marker; absent on legacy files (kept valid). */
  aitiFormat?: string;
  name: string;
  /** browser (default), desktop system recording (ffmpeg x11grab), or film (seek-driven local HTML animation). */
  surface?: "browser" | "desktop" | "film";
  /** surface=film: seek-driven local HTML movie source. */
  film?: SceneFilm;
  system?: SceneSystem;
  /** Visible browser window for hybrid desktop + browser-* steps. */
  browser?: SceneBrowser;
  /** Language of the base narration/prompt fields. Defaults to zh-CN. */
  baseLanguage?: string;
  /** Active language for a run (narration/subtitles). */
  language?: string;
  target: SceneTarget;
  interaction?: SceneInteractionDefaults;
  /** Pre-launch environment: services (npx/docker/node/command), file cleanup, pre-flight Playwright verification. */
  setup?: SceneSetup;
  /** Privacy masks applied to the live page before capture (CSS + canvas mosaic). */
  redact?: SceneRedaction[];
  pacing?: ScenePacing;
  capture?: SceneCapture;
  /** Authoring-time generative media provider configuration. */
  generation?: {
    /** ASR engine hint for generated-video subtitles. */
    asrEngine?: string;
    provider?: "mock" | "openai" | "zhipu" | "pollinations" | "cloudflare";
    baseUrl?: string;
    model?: string;
    apiKeyEnv?: string;
    /** aiti-secret-vault alias; resolved server-side at provider-call time. */
    apiKeyVault?: string;
    /** Cloudflare account id (provider=cloudflare). */
    accountId?: string;
    timeoutMs?: number;
    fallback?: Array<"mock" | "openai" | "zhipu" | "pollinations" | "cloudflare">;
    /** Generation-phase parallelism (1..4). Recording/compose stay serial. */
    concurrency?: number;
    /** Auto-generate upstream ai-gen references when they have no candidates. */
    cascade?: boolean;
    /** Upper bound of newly generated candidates per request (1..32). */
    maxNewCandidates?: number;
  };
  tts?: {
    engine?: string;
    voice?: string;
    rate?: string;
    pitch?: string;
    baseUrl?: string;
    model?: string;
    apiKeyEnv?: string;
    /** aiti-secret-vault alias; resolved once per narration synthesis. */
    apiKeyVault?: string;
    voices?: string[];
    /** Language hint for engines that need it (sarvam target_language_code etc.). */
    lang?: string;
  };
  /** TTS-input polyphone rewrite table (project-wide default; subtitles keep original text). */
  pronounce?: ScenePronounce;
  cursor?: false | SceneCursor;
  overlays?: SceneOverlayDefaults;
  /** mode: post (default, burn during compose) | overlay (desktop caption window recorded on screen) | off (do not burn; sidecar SRT/VTT and optional soft track still apply). */
  subtitle?: { mode?: "post" | "overlay" | "off"; style?: string; lang?: string; fontName?: string; fontSize?: number; stripTrailingPeriod?: boolean };
  output?: SceneOutput;
  /** Optional runtime dynamic-step resolution config. */
  dynamic?: { resolveAt?: string; [key: string]: unknown };
  vars?: Record<string, string | number | boolean>;
  steps: SceneStep[];
  onError?: "abort" | "skip" | "ai-fix";
  heal?: { maxFixes?: number; resumeMode?: "restart" | "resume" };
  /** Recording check-gate policy (guard/expect defaults). Defaults are globally enforced. */
  checks?: SceneChecks;
}

/** Whether compose should burn subtitle cues into the video frames. */
export function shouldBurnSubtitles(scene: Pick<DemoScene, "surface" | "subtitle">): boolean {
  const mode = scene.subtitle?.mode || "post";
  if (mode === "off") return false;
  if (scene.surface === "desktop" && mode === "overlay") return false;
  return true;
}

export interface SceneChecks {
  /** Add implicit guard/expect gates (default true). */
  defaults?: boolean;
  /** Cover policy for steps without any check (default "error"). */
  require?: "off" | "warn" | "error";
  /** Let failures enter the AI repair loop (default true). */
  aiFix?: boolean;
  /** Pause capture while checks wait: auto (default) | always | never. */
  pauseCapture?: "auto" | "always" | "never";
  /** Per-gate wait budget in ms (1000..120000, default 30000). */
  maxWaitMs?: number;
  /** Busy detection for the implicit idle check. */
  idle?: { quietMs?: number; busySelectors?: string[]; network?: boolean };
  /** Default onFail for implicit gates: abort (default) | ai-fix | mark | skip-step. */
  onFail?: "abort" | "ai-fix" | "mark" | "skip-step";
}

// ── presentation catalog (Argo parity) ──────────────────────────────────────

export const ZONES = ["top-left", "top-right", "bottom-left", "bottom-right", "bottom-center", "center"] as const;
export const OVERLAY_TYPES = ["lower-third", "headline-card", "callout", "badge", "arrow", "image-card", "block"] as const;
/** Curated block set (Argo's overlay-block concept, lightweight HTML/CSS). */
export const OVERLAY_BLOCKS = [
  "x-post", "macos-notification", "yt-lower-third", "data-chart", "spotify-card", "logo-outro",
  "instagram-follow", "tiktok-follow", "reddit-post", "flowchart", "app-showcase", "ui-3d-reveal",
  "custom",
] as const;
export const OVERLAY_MOTIONS = ["none", "fade-in", "slide-in"] as const;
export const FX_TYPES = ["spotlight", "focus-ring", "dim-around", "confetti"] as const;
export const CONFETTI_SPREADS = ["burst", "rain"] as const;
export const ARROW_DIRECTIONS = ["up", "down", "left", "right", "up-left", "up-right", "down-left", "down-right"] as const;
export const TRANSITION_TYPES = [
  "fade-through-black", "dissolve", "wipe-left", "wipe-right",
  // ffmpeg-native "shader-lite" transitions (duration preserving, no WebGL pre-render)
  "flash-white", "chromatic", "glitch",
] as const;
export const EXPORT_FORMATS = ["1:1", "9:16", "gif"] as const;
export const SUBTITLE_STYLES = ["bottom-bar", "bottom-box", "top-bar", "minimal"] as const;
export const TTS_ENGINES = ["edge", "openai", "local", "elevenlabs", "gemini", "sarvam", "kokoro"] as const;
export const INTERACTION_KINDS = ["confirm", "choose", "input"] as const;
export const VIDEO_PRESETS = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"] as const;
export const DEFAULT_TTS = { voice: "zh-CN-XiaoxiaoNeural", rate: "+0%", pitch: "+0Hz" };

/** Action primitive catalog (v1): required fields, optional numeric/string fields. */
export const ACTIONS: Record<string, { req: string[]; opt: string[]; ai?: boolean; desc: string }> = {
  "goto":      { req: ["url"], opt: ["waitUntil", "timeoutMs"], desc: "Navigate to a URL" },
  "click":     { req: ["selector"], opt: ["button", "clickCount", "timeoutMs"], desc: "Click an element" },
  "dblclick":  { req: ["selector"], opt: ["timeoutMs"], desc: "Double-click an element" },
  "hover":     { req: ["selector"], opt: ["timeoutMs"], desc: "Hover an element" },
  "type":      { req: ["selector", "text"], opt: ["delayMs", "timeoutMs"], desc: "Type text into an input (clicks to focus first)" },
  "press":     { req: ["key"], opt: ["selector"], desc: "Press a key (optionally focused on a selector first)" },
  "scroll":    { req: [], opt: ["selector", "dy", "dx", "timeoutMs"], desc: "Scroll an element (or the window when no selector)" },
  "wait":      { req: ["ms"], opt: [], desc: "Wait a fixed number of milliseconds" },
  "waitFor":   { req: ["selector"], opt: ["state", "timeoutMs"], desc: "Wait for an element state (visible|hidden|attached|detached)" },
  "select":    { req: ["selector", "value"], opt: ["timeoutMs"], desc: "Select an option in a native <select> (option value; label also accepted by Playwright)" },
  "highlight": { req: ["selector"], opt: ["ms", "color", "timeoutMs"], desc: "Draw attention to an element (outline box for ms)" },
  "evaluate":  { req: ["fn"], opt: ["timeoutMs"], desc: "Evaluate a page expression; truthy result = pass (readiness assertion)" },
  "screenshot":{ req: [], opt: ["name"], desc: "Take a named screenshot artifact" },
  "switch-page": { req: [], opt: ["to", "urlContains", "titleContains", "index", "timeoutMs"], desc: "Switch the captured page: to=opener|popup|last, or match urlContains/titleContains/index (filters combine)" },
  "ai-decide": { req: ["id", "prompt", "output"], opt: ["context", "schema", "timeout", "onTimeout", "until", "pace"], ai: true, desc: "Decision point: AI picks a value at runtime (writes a var); ask-human fallback; `until` re-checks the page and feeds failures back" },
  "user-confirm": { req: ["prompt"], opt: ["id", "detail", "kind", "options", "output", "timeout", "onTimeout", "onCancel", "pauseCapture", "showInPage"], desc: "Pause and ask the human via a floating confirm/choose/input card; click continue to resume" },
  "script":    { req: ["module"], opt: ["entry", "args", "timeoutMs", "check"], desc: "Run an exported function from a project-local scripts/*.mjs with the Playwright page/context" },
  "verify":    { req: ["asserts"], opt: ["url", "waitUntil", "timeoutMs"], desc: "Playwright assertions (title/url/visible/hidden/text/count/attribute/status); the step fails listing every failed assert. surface=desktop asserts the hybrid visible browser window (needs scene.browser or an absolute url)" },
  "inspect":   { req: ["selectors"], opt: ["all", "name"], desc: "Report selector geometry (count/visible/boundingBox) + viewport/scroll/dpr; writes shots/inspect-<step>.json" },
  "dynamic":   { req: ["module"], opt: ["entry", "args", "timeoutMs", "maxSteps"], desc: "Run a trusted project-local resolver at runtime and insert returned steps" },
  "media":     { req: ["kind", "src"], opt: ["durationMs", "fit", "background", "subtitle", "audioVolume", "trimStartMs"], desc: "Use a static image/audio/video asset as a media segment" },
  "include":   { req: ["project"], opt: ["run", "record", "audioVolume"], desc: "Include another video-studio project's run as a video segment (expands to media; record:true records it first, ignored in check mode)" },
  "ai-gen-image": { req: ["id", "prompt"], opt: ["src", "refs", "negative", "profile", "model", "size", "seed", "count", "pick", "style", "durationMs", "fit", "background", "subtitle", "audioVolume", "loop"], desc: "AI image step (P0 mock materializes to a media segment)" },
  "ai-gen-video": { req: ["id", "prompt"], opt: ["src", "refs", "negative", "profile", "model", "size", "seed", "count", "pick", "style", "durationMs", "fit", "background", "subtitle", "audioVolume", "loop", "fps", "audio"], desc: "AI video step (P0 mock materializes to a media segment)" },
  "os-launch": { req: ["app"], opt: ["args", "waitForWindow", "timeoutMs"], desc: "Launch a whitelisted desktop application" },
  "os-focus":  { req: [], opt: ["title", "class", "timeoutMs"], desc: "Focus a window by title/class" },
  "os-window": { req: ["title"], opt: ["x", "y", "width", "height"], desc: "Move/resize a window by title (wmctrl)" },
  "os-overlay": { req: [], opt: ["cmd", "x", "y", "width", "height", "url", "alwaysOnTop", "clickThrough", "zoom"], desc: "Control the interactive system.overlayWindow (move/resize/navigate/set/close)" },
  "os-click":  { req: ["at"], opt: ["button", "count", "window"], desc: "Click at capture-region or window-relative coordinates" },
  "os-dblclick": { req: ["at"], opt: ["button", "window"], desc: "Double-click at capture-region or window-relative coordinates" },
  "os-rightclick": { req: ["at"], opt: ["window"], desc: "Right-click at capture-region or window-relative coordinates" },
  "os-drag":   { req: ["from", "to"], opt: ["button", "window"], desc: "Drag between capture-region or window-relative coordinates" },
  "os-scroll": { req: ["at"], opt: ["dy", "dx", "window"], desc: "Scroll at capture-region or window-relative coordinates" },
  "os-type":   { req: ["text"], opt: ["delayMs", "ime"], desc: "Type text (non-ASCII/clipboard IME supported)" },
  "os-key":    { req: ["key"], opt: [], desc: "Press a key combination (xdotool syntax)" },
  "os-wait":   { req: ["ms"], opt: [], desc: "Wait a fixed number of milliseconds" },
  "os-waitFor": { req: ["title"], opt: ["timeoutMs"], desc: "Wait for a window title to appear" },
  "os-screenshot": { req: [], opt: ["name"], desc: "Capture a desktop screenshot artifact" },
  "browser-open": { req: [], opt: ["url", "waitUntil", "timeoutMs"], desc: "Open a visible Chromium window on the desktop" },
  "browser-goto": { req: ["url"], opt: ["waitUntil", "timeoutMs"], desc: "Navigate the visible browser page" },
  "browser-click": { req: ["selector"], opt: ["button", "clickCount", "timeoutMs"], desc: "Click in the visible browser via Playwright" },
  "browser-type": { req: ["selector", "text"], opt: ["delayMs", "timeoutMs"], desc: "Type into the visible browser via Playwright" },
  "browser-key": { req: ["key"], opt: [], desc: "Press a key in the visible browser" },
  "browser-waitFor": { req: ["selector"], opt: ["state", "timeoutMs"], desc: "Wait for a browser element state" },
  "browser-scroll": { req: [], opt: ["selector", "dy", "dx", "timeoutMs"], desc: "Scroll the visible browser page" },
  "browser-evaluate": { req: ["fn"], opt: ["timeoutMs"], desc: "Evaluate a browser expression" },
  "browser-screenshot": { req: [], opt: ["name"], desc: "Screenshot the visible browser page" },
};

/** Common step fields accepted by every action (narration/pacing/presentation). */
export const STEP_COMMON = ["action", "id", "name", "narration", "narrationI18n", "textI18n", "promptI18n", "detailI18n", "voice", "model", "pronounce", "pace", "when", "dependsOn", "shot", "frame", "followPopup", "overlay", "fx", "annotate", "camera", "playbackSpeed", "redact", "origin", "executedDuringDemo", "replay", "guard", "expect", "checks"] as const;

const NARRATION_MAX = 600;
const STEPS_MAX = 300;

export interface ValidatedScene {
  ok: boolean;
  scene: DemoScene | null;
  errors: string[];
  warnings: string[];
}

function isHttpUrl(s: string): boolean {
  try { const u = new URL(s); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}

function asInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function asNum(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

const isHexColor = (v: unknown) => typeof v === "string" && /^#[0-9a-fA-F]{3,8}$/.test(v);

/** Validate one typed overlay cue (record-time in-page overlay). */
export function validateOverlay(cue: unknown, tag: string, overlays: SceneOverlayDefaults | undefined, errors: string[], warnings: string[]): void {
  if (!cue || typeof cue !== "object" || Array.isArray(cue)) { errors.push(`${tag}: object`); return; }
  const c = cue as Record<string, unknown>;
  const type = String(c.type || "");
  if (!(OVERLAY_TYPES as readonly string[]).includes(type)) {
    errors.push(`${tag}.type: one of ${OVERLAY_TYPES.join("|")} (got ${JSON.stringify(c.type)})`);
    return;
  }
  if (c.placement !== undefined && !(ZONES as readonly string[]).includes(String(c.placement))) {
    errors.push(`${tag}.placement: one of ${ZONES.join("|")}`);
  }
  if (c.motion !== undefined && !(OVERLAY_MOTIONS as readonly string[]).includes(String(c.motion))) {
    errors.push(`${tag}.motion: one of ${OVERLAY_MOTIONS.join("|")}`);
  }
  if (c.ms !== undefined) {
    const n = asInt(c.ms);
    if (n === null || n < 100 || n > 60000) errors.push(`${tag}.ms: 100..60000`);
  }
  if (c.color !== undefined && !isHexColor(c.color)) errors.push(`${tag}.color: hex color like "#ef4444"`);
  if (c.autoBackground !== undefined && typeof c.autoBackground !== "boolean") errors.push(`${tag}.autoBackground: boolean`);
  if (c.theme !== undefined && !["auto", "dark", "light"].includes(String(c.theme))) errors.push(`${tag}.theme: auto|dark|light`);
  if (c.snapshotDelayMs !== undefined) {
    const n = asInt(c.snapshotDelayMs);
    if (n === null || n < 0 || n > 5000) errors.push(`${tag}.snapshotDelayMs: 0..5000`);
  }
  if (c.animate !== undefined && typeof c.animate !== "boolean") errors.push(`${tag}.animate: boolean`);
  if (c.animationMs !== undefined) {
    const n = asInt(c.animationMs);
    if (n === null || n < 100 || n > 5000) errors.push(`${tag}.animationMs: 100..5000`);
  }
  if (c.animationFps !== undefined) {
    const n = asInt(c.animationFps);
    if (n === null || n < 2 || n > 20) errors.push(`${tag}.animationFps: 2..20`);
  }
  if (c.animate === true && ["lower-third", "callout", "headline-card", "badge", "arrow"].includes(type)) {
    warnings.push(`${tag}.animate is ignored for burned-in overlay types`);
  }
  if (c.size !== undefined) {
    const n = asInt(c.size);
    if (n === null || n < 16 || n > 200) errors.push(`${tag}.size: 16..200`);
  }
  const textKeys: Record<string, string[]> = {
    "lower-third": ["text"], "callout": ["text"], "badge": ["text"],
    "headline-card": ["title"], "arrow": [], "image-card": ["src"], "block": [],
  };
  for (const k of textKeys[type]) {
    if (typeof c[k] !== "string" || !String(c[k]).trim()) errors.push(`${tag}: type "${type}" needs "${k}"`);
  }
  for (const k of ["text", "title", "kicker", "body", "label"] as const) {
    if (c[k] !== undefined && typeof c[k] !== "string") errors.push(`${tag}.${k}: string`);
  }
  if (type === "arrow" && c.direction !== undefined && !(ARROW_DIRECTIONS as readonly string[]).includes(String(c.direction))) {
    errors.push(`${tag}.direction: one of ${ARROW_DIRECTIONS.join("|")}`);
  }
  if (type === "image-card" && typeof c.src === "string" && !/\{\{/.test(c.src)) {
    if (!isHttpUrl(c.src) && !/^[A-Za-z0-9._/-]+$/.test(c.src)) warnings.push(`${tag}.src: relative path or http(s) URL expected`);
  }
  if (type === "block") {
    if (!(OVERLAY_BLOCKS as readonly string[]).includes(String(c.block))) {
      errors.push(`${tag}.block: one of ${OVERLAY_BLOCKS.join("|")} (got ${JSON.stringify(c.block)})`);
    }
    if (c.block === "custom") {
      if (typeof c.src !== "string" || !c.src.trim()) errors.push(`${tag}.src: local HTML file path required for block "custom"`);
      else if (c.src.startsWith("/") || c.src.includes("..")) errors.push(`${tag}.src: relative path inside the project (no absolute paths / "..")`);
    }
    if (c.props !== undefined && (!c.props || typeof c.props !== "object" || Array.isArray(c.props))) errors.push(`${tag}.props: object`);
    if (c.props && typeof c.props === "object") {
      const props = c.props as Record<string, unknown>;
      if (c.block === "data-chart") {
        for (const k of ["labels", "values"] as const) {
          if (props[k] !== undefined && !Array.isArray(props[k])) errors.push(`${tag}.props.${k}: array`);
        }
      }
    }
  } else if (c.props !== undefined) {
    warnings.push(`${tag}.props only applies to type "block"`);
  }
  if (overlays?.defaultPlacement && c.placement === undefined) {
    const d = String(overlays.defaultPlacement);
    if (!(ZONES as readonly string[]).includes(d)) warnings.push(`overlays.defaultPlacement "${d}" unknown — will use bottom-center`);
  }
}

/** Validate one DOM effect entry (spotlight / focus-ring / dim-around / confetti). */
export function validateFx(item: unknown, tag: string, errors: string[], warnings: string[]): void {
  if (!item || typeof item !== "object" || Array.isArray(item)) { errors.push(`${tag}: object`); return; }
  const f = item as Record<string, unknown>;
  const type = String(f.type || "");
  if (!(FX_TYPES as readonly string[]).includes(type)) {
    errors.push(`${tag}.type: one of ${FX_TYPES.join("|")} (got ${JSON.stringify(f.type)})`);
    return;
  }
  if (type !== "confetti" && (typeof f.selector !== "string" || !f.selector.trim())) errors.push(`${tag}: type "${type}" needs "selector"`);
  if (f.selector !== undefined && typeof f.selector !== "string") errors.push(`${tag}.selector: string`);
  if (f.color !== undefined && !isHexColor(f.color)) errors.push(`${tag}.color: hex color`);
  if (f.dim !== undefined) {
    const n = asNum(f.dim);
    if (n === null || n < 0 || n > 0.95) errors.push(`${tag}.dim: 0..0.95`);
  }
  if (f.padding !== undefined) {
    const n = asInt(f.padding);
    if (n === null || n < 0 || n > 60) errors.push(`${tag}.padding: 0..60`);
  }
  if (f.ms !== undefined) {
    const n = asInt(f.ms);
    if (n === null || n < 100 || n > 60000) errors.push(`${tag}.ms: 100..60000`);
  }
  if (type === "confetti") {
    if (f.spread !== undefined && !(CONFETTI_SPREADS as readonly string[]).includes(String(f.spread))) {
      errors.push(`${tag}.spread: burst|rain`);
    }
    if (f.emoji !== undefined) {
      const ok = typeof f.emoji === "string" || (Array.isArray(f.emoji) && f.emoji.length <= 3 && f.emoji.every((e) => typeof e === "string"));
      if (!ok) errors.push(`${tag}.emoji: string or array of up to 3 strings`);
    }
  }
  if (type !== "confetti" && f.spread !== undefined) warnings.push(`${tag}.spread only applies to confetti`);
}

/** Validate a step camera move (post-export ffmpeg zoompan). */
export function validateCamera(cam: unknown, tag: string, errors: string[]): void {
  if (typeof cam === "boolean") return; // allow true/false toggles in future; boolean true = default move
  if (!cam || typeof cam !== "object" || Array.isArray(cam)) { errors.push(`${tag}: object`); return; }
  const c = cam as Record<string, unknown>;
  if (c.selector !== undefined && typeof c.selector !== "string") errors.push(`${tag}.selector: string`);
  if (c.scale !== undefined) {
    const n = asNum(c.scale);
    if (n === null || n < 1 || n > 4) errors.push(`${tag}.scale: 1..4`);
  }
  for (const k of ["durationMs", "holdMs"] as const) {
    if (c[k] !== undefined) {
      const n = asInt(c[k]);
      if (n === null || n < (k === "durationMs" ? 100 : 0) || n > 10000) errors.push(`${tag}.${k}: ${k === "durationMs" ? "100" : "0"}..10000`);
    }
  }
}

/** Validate a redaction rule array (shared by scene-level and step-level rules). */
export function validateRedactRules(raw: unknown, tag: string, errors: string[]): void {
  if (!Array.isArray(raw)) { errors.push(`${tag}: array of mask rules`); return; }
  if (raw.length > 20) { errors.push(`${tag}: at most 20 rules`); return; }
  raw.forEach((item, i) => {
    const t = `${tag}[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) { errors.push(`${t}: object`); return; }
    const r = item as Record<string, unknown>;
    if (typeof r.selector !== "string" || !r.selector.trim()) errors.push(`${t}.selector: CSS selector required`);
    else if (/[{}]/.test(r.selector)) errors.push(`${t}.selector: braces are not allowed`);
    if (r.steps !== undefined) {
      if (!Array.isArray(r.steps) || r.steps.length === 0) errors.push(`${t}.steps: non-empty array of step names/ids`);
      else if (r.steps.length > 20) errors.push(`${t}.steps: at most 20 step names/ids`);
      else r.steps.forEach((name, j) => {
        if (typeof name !== "string" || !name.trim()) errors.push(`${t}.steps[${j}]: non-empty string`);
        else if (name.length > 80) errors.push(`${t}.steps[${j}]: too long`);
      });
    }
    if (r.mode !== undefined && !["mosaic", "blur", "cover"].includes(String(r.mode))) errors.push(`${t}.mode: mosaic|blur|cover`);
    if (r.blocks !== undefined) { const n = asInt(r.blocks); if (n === null || n < 4 || n > 64) errors.push(`${t}.blocks: 4..64`); }
    if (r.blur !== undefined) { const n = asInt(r.blur); if (n === null || n < 0 || n > 60) errors.push(`${t}.blur: 0..60`); }
    if (r.color !== undefined && !isHexColor(r.color)) errors.push(`${t}.color: hex color`);
    if (r.region !== undefined) {
      const reg = r.region as Record<string, unknown>;
      if (!reg || typeof reg !== "object" || Array.isArray(reg)) errors.push(`${t}.region: object`);
      else {
        for (const k of ["x", "y", "width", "height"] as const) {
          if (reg[k] === undefined) continue;
          const n = asNum(reg[k]);
          if (n === null || n < 0 || n > 1) errors.push(`${t}.region.${k}: 0..1`);
        }
        if (reg.width !== undefined && asNum(reg.width) === 0) errors.push(`${t}.region.width: > 0`);
        if (reg.height !== undefined && asNum(reg.height) === 0) errors.push(`${t}.region.height: > 0`);
        if (reg.padding !== undefined) { const n = asInt(reg.padding); if (n === null || n < 0 || n > 200) errors.push(`${t}.region.padding: 0..200`); }
        const x = asNum(reg.x) ?? 0, w = asNum(reg.width) ?? 1;
        const y = asNum(reg.y) ?? 0, h = asNum(reg.height) ?? 1;
        if (x + w > 1.001 || y + h > 1.001) errors.push(`${t}.region: x+width and y+height must be <= 1`);
      }
    }
  });
}

const VERIFY_KINDS = ["title", "url", "visible", "hidden", "text", "count", "attribute", "status"] as const;
const VERIFY_OPS = ["==", ">=", "<=", ">", "<"] as const;
const CLEAN_DENYLIST = ["scene.json", "scripts", "assets", "blocks", "auth", ".git"];

/** Validate one Playwright verify assertion (shared by setup.verify entries and verify steps). */
export function validateVerifyAssert(raw: unknown, tag: string, errors: string[]): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) { errors.push(`${tag}: object`); return; }
  const a = raw as Record<string, unknown>;
  const kind = String(a.kind || "");
  if (!(VERIFY_KINDS as readonly string[]).includes(kind)) { errors.push(`${tag}.kind: ${VERIFY_KINDS.join("|")}`); return; }
  if (a.regex !== undefined && typeof a.regex !== "boolean") errors.push(`${tag}.regex: boolean`);
  if (kind === "title" || kind === "text" || kind === "attribute") {
    if (typeof a.value !== "string" || !a.value) errors.push(`${tag}.value: non-empty string required for kind=${kind}`);
    else if (a.value.length > 500) errors.push(`${tag}.value: <=500 chars`);
  }
  if (kind === "url" && (typeof a.pattern !== "string" || !a.pattern)) errors.push(`${tag}.pattern: non-empty string required for kind=url`);
  if (kind === "visible" || kind === "hidden" || kind === "text" || kind === "count" || kind === "attribute") {
    if (typeof a.selector !== "string" || !a.selector.trim()) errors.push(`${tag}.selector: CSS selector required for kind=${kind}`);
    else if (/[{}]/.test(a.selector)) errors.push(`${tag}.selector: braces are not allowed`);
  }
  if (kind === "text" && a.contains !== undefined && typeof a.contains !== "boolean") errors.push(`${tag}.contains: boolean`);
  if (kind === "count") {
    if (a.op !== undefined && !(VERIFY_OPS as readonly string[]).includes(String(a.op))) errors.push(`${tag}.op: ${VERIFY_OPS.join("|")}`);
    const n = asInt(a.value);
    if (n === null || n < 0) errors.push(`${tag}.value: non-negative integer required for kind=count`);
  }
  if (kind === "attribute" && (typeof a.name !== "string" || !a.name.trim())) errors.push(`${tag}.name: attribute name required for kind=attribute`);
  if (kind === "status") {
    const n = asInt(a.status);
    if (n === null || n < 100 || n > 599) errors.push(`${tag}.status: 100..599 required for kind=status`);
    if (a.url !== undefined && (typeof a.url !== "string" || !a.url.trim())) errors.push(`${tag}.url: string`);
  }
}

/** Validate a verify assertion list (setup.verify entries and verify steps). */
export function validateVerifyAsserts(raw: unknown, tag: string, errors: string[]): void {
  if (!Array.isArray(raw) || raw.length === 0) { errors.push(`${tag}: non-empty array required`); return; }
  if (raw.length > 20) { errors.push(`${tag}: at most 20 asserts`); return; }
  raw.forEach((a, i) => {
    // native CheckItem (idle/script/fn/gone/… or explicit native:true): same engine as guard/expect.
    if (isNativeCheck(a)) { validateCheckList([a], `${tag}[${i}] (native)`, errors, "browser"); return; }
    validateVerifyAssert(a, `${tag}[${i}]`, errors);
  });
}

const SELECTOR_STATES = ["visible", "attached", "hidden", "detached", "enabled", "disabled", "stable"] as const;
const WINDOW_STATES = ["exists", "absent", "focused", "title", "geometry"] as const;

/** Validate one step.guard / step.expect list (runner/checks.mjs vocabulary). */
export function validateCheckList(raw: unknown, tag: string, errors: string[], surface: "browser" | "desktop" = "browser"): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) { errors.push(`${tag}: array`); return; }
  if (raw.length > 30) { errors.push(`${tag}: at most 30 items`); return; }
  raw.forEach((item, k) => {
    const t = `${tag}[${k}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) { errors.push(`${t}: object`); return; }
    const e = item as Record<string, unknown>;
    const kind = String(e.kind || "");
    const allowed = surface === "desktop" ? DESKTOP_CHECK_KINDS : BROWSER_CHECK_KINDS;
    if (!allowed.has(kind)) { errors.push(`${t}.kind: ${[...allowed].join("|")} (surface=${surface})`); return; }
    if (!checkKindAllowed(kind, surface)) errors.push(`${t}.kind: ${kind} is not available on surface=${surface}`);
    if (e.onFail !== undefined && !CHECK_ONFAIL.has(String(e.onFail))) errors.push(`${t}.onFail: ${[...CHECK_ONFAIL].join("|")}`);
    if (String(e.onFail) === "skip-segment" && typeof e.segment !== "string") errors.push(`${t}.segment: string required for skip-segment`);
    if (e.timeoutMs !== undefined) { const n = asInt(e.timeoutMs); if (n === null || n < 500 || n > 120000) errors.push(`${t}.timeoutMs: 500..120000`); }
    if (e.intervalMs !== undefined) { const n = asInt(e.intervalMs); if (n === null || n < 50 || n > 5000) errors.push(`${t}.intervalMs: 50..5000`); }
    if (e.retry !== undefined) {
      const r = e.retry as Record<string, unknown>;
      if (!r || typeof r !== "object" || Array.isArray(r)) errors.push(`${t}.retry: object`);
      else {
        if (r.attempts !== undefined) { const n = asInt(r.attempts); if (n === null || n < 0 || n > 5) errors.push(`${t}.retry.attempts: 0..5`); }
        if (r.backoffMs !== undefined) { const n = asInt(r.backoffMs); if (n === null || n < 0 || n > 10000) errors.push(`${t}.retry.backoffMs: 0..10000`); }
      }
    }
    if (e.vars !== undefined && typeof e.vars !== "boolean" && (!e.vars || typeof e.vars !== "object" || Array.isArray(e.vars) || Object.values(e.vars as Record<string, unknown>).some((v) => typeof v !== "string"))) {
      errors.push(`${t}.vars: boolean or { varName: resultKey }`);
    }
    if (kind === "text") {
      if (typeof e.text !== "string" && !Array.isArray(e.any)) errors.push(`${t}: text or any[] required`);
      if (Array.isArray(e.any) && (e.any.length === 0 || e.any.some((x) => typeof x !== "string"))) errors.push(`${t}.any: non-empty string[]`);
      if (e.regex !== undefined && typeof e.regex !== "boolean") errors.push(`${t}.regex: boolean`);
    } else if (kind === "selector") {
      if (typeof e.selector !== "string" || !e.selector.trim()) errors.push(`${t}.selector: string required`);
      if (e.state !== undefined && !(SELECTOR_STATES as readonly string[]).includes(String(e.state))) errors.push(`${t}.state: ${SELECTOR_STATES.join("|")}`);
    } else if (kind === "gone") {
      if (typeof e.selector !== "string" || !e.selector.trim()) errors.push(`${t}.selector: string required`);
    } else if (kind === "count") {
      if (typeof e.selector !== "string" || !e.selector.trim()) errors.push(`${t}.selector: string required`);
      if (e.op !== undefined && !(VERIFY_OPS as readonly string[]).includes(String(e.op))) errors.push(`${t}.op: ${VERIFY_OPS.join("|")}`);
      const n = asInt(e.n); if (n === null || n < 0) errors.push(`${t}.n: non-negative integer`);
    } else if (kind === "attribute") {
      if (typeof e.selector !== "string" || !e.selector.trim()) errors.push(`${t}.selector: string required`);
      if (typeof e.name !== "string" || !e.name.trim()) errors.push(`${t}.name: string required`);
      if (typeof e.value !== "string") errors.push(`${t}.value: string required`);
    } else if (kind === "title" || kind === "url") {
      if (typeof e.value !== "string" || !e.value) errors.push(`${t}.value: non-empty string required`);
      if (e.regex !== undefined && typeof e.regex !== "boolean") errors.push(`${t}.regex: boolean`);
    } else if (kind === "fn") {
      if (typeof e.fn !== "string" || !e.fn.trim()) errors.push(`${t}.fn: string required`);
    } else if (kind === "idle") {
      if (e.quietMs !== undefined) { const n = asInt(e.quietMs); if (n === null || n < 0 || n > 10000) errors.push(`${t}.quietMs: 0..10000`); }
      if (e.busySelectors !== undefined && (!Array.isArray(e.busySelectors) || e.busySelectors.some((x) => typeof x !== "string"))) errors.push(`${t}.busySelectors: string[]`);
      if (e.network !== undefined && typeof e.network !== "boolean") errors.push(`${t}.network: boolean`);
      if (e.animations !== undefined && typeof e.animations !== "boolean") errors.push(`${t}.animations: boolean`);
      if (e.selector !== undefined && typeof e.selector !== "string") errors.push(`${t}.selector: string`);
    } else if (kind === "window") {
      if (e.title !== undefined && typeof e.title !== "string") errors.push(`${t}.title: string`);
      if (e.state !== undefined && !(WINDOW_STATES as readonly string[]).includes(String(e.state))) errors.push(`${t}.state: ${WINDOW_STATES.join("|")}`);
      if (e.class !== undefined && typeof e.class !== "string") errors.push(`${t}.class: string`);
      if (e.text !== undefined && typeof e.text !== "string") errors.push(`${t}.text: string`);
      for (const key of ["x", "y", "width", "height", "tolerance"] as const) {
        if (e[key] !== undefined && asInt(e[key]) === null) errors.push(`${t}.${key}: integer`);
      }
    } else if (kind === "status") {
      if (typeof e.url !== "string" || !e.url.trim()) errors.push(`${t}.url: string required`);
      const n = asInt(e.status); if (n === null || n < 100 || n > 599) errors.push(`${t}.status: 100..599`);
      if (e.method !== undefined && typeof e.method !== "string") errors.push(`${t}.method: string`);
    } else if (kind === "script") {
      const modulePath = String(e.module ?? "").trim();
      if (!modulePath) errors.push(`${t}.module: project-relative scripts/*.mjs required`);
      else {
        if (/^[a-z][a-z0-9+.-]*:/i.test(modulePath) || modulePath.startsWith("/") || modulePath.startsWith("\\")) errors.push(`${t}.module: must be relative under scripts/`);
        if (!modulePath.startsWith("scripts/") || modulePath.split("/").some((part) => part === "..")) errors.push(`${t}.module: path must be scripts/<file>.mjs`);
        if (!/\.mjs$/i.test(modulePath)) errors.push(`${t}.module: .mjs required`);
      }
      if (e.entry !== undefined && (typeof e.entry !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(e.entry))) errors.push(`${t}.entry: exported function name`);
      if (e.args !== undefined && (!e.args || typeof e.args !== "object" || Array.isArray(e.args))) errors.push(`${t}.args: object`);
    }
  });
}

/**
 * Static safety check for cleanPaths/setup.clean entries (paths stay relative; the runner
 * re-checks realpath containment against projectDir/runDir before deleting).
 */
export function validateCleanPath(raw: unknown, tag: string, errors: string[]): void {
  if (typeof raw !== "string" || !raw.trim()) { errors.push(`${tag}: non-empty path string`); return; }
  const p = raw.trim();
  if (p.length > 1024) { errors.push(`${tag}: <=1024 chars`); return; }
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) errors.push(`${tag}: relative path required (prefix with ${"${projectDir}"} or ${"${runDir}"})`);
  if (p.split(/[\\/]/).some((part) => part === "..")) errors.push(`${tag}: ".." segments are not allowed`);
  // denylist applies to the first real path segment (project-structural files/dirs)
  const first = p.split(/[\\/]/)[0].replace(/^\$\{[^}]*\}$/, "");
  const flat = (first ? `${first}/${p.split(/[\\/]/).slice(1).join("/")}` : p.split(/[\\/]/).slice(1).join("/")).toLowerCase();
  for (const d of CLEAN_DENYLIST) {
    if (flat === d || flat.startsWith(`${d}/`)) { errors.push(`${tag}: "${d}" is project-structural and cannot be cleaned`); return; }
  }
}

/**
 * Validate the pre-launch setup block (services / file cleanup / post-run script / pre-flight verify).
 *
 * The setup lifecycle itself is surface-agnostic (both runners share runner/env-setup.mjs); only
 * `setup.verify` differs: a desktop recording has no live page, so page-based asserts need an
 * explicit absolute url (the preflight runs in a throwaway headless browser) while node-side
 * `status` asserts work everywhere. `opts.surface` selects those rules.
 */
export function validateSetup(raw: unknown, tag: string, errors: string[], warnings: string[], opts: { surface?: "browser" | "desktop" } = {}): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) { errors.push(`${tag}: object`); return; }
  const s = raw as Record<string, unknown>;
  const desktop = opts.surface === "desktop";
  if (s.cleanup !== undefined && !["default", "always", "never"].includes(String(s.cleanup))) errors.push(`${tag}.cleanup: default|always|never`);
  if (s.launch !== undefined) {
    if (!Array.isArray(s.launch)) { errors.push(`${tag}.launch: array`); }
    else {
      if (s.launch.length > 8) errors.push(`${tag}.launch: at most 8 services`);
      s.launch.forEach((e, i) => {
        const t = `${tag}.launch[${i}]`;
        if (!e || typeof e !== "object" || Array.isArray(e)) { errors.push(`${t}: object`); return; }
        const en = e as Record<string, unknown>;
        if (typeof en.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(en.name)) errors.push(`${t}.name: slug (letters/digits/._-, max 64) required`);
        const type = String(en.type || "");
        if (!["npx", "docker", "node", "command"].includes(type)) { errors.push(`${t}.type: npx|docker|node|command`); return; }
        if (en.request !== undefined && String(en.request) !== "launch") errors.push(`${t}.request: only "launch" is supported`);
        const reqField = ({ npx: "package", docker: "image", node: "program", command: "command" } as Record<string, string>)[type];
        if (typeof en[reqField] !== "string" || !String(en[reqField]).trim()) errors.push(`${t}.${reqField}: required for type=${type}`);
        if (type === "npx" && typeof en.package === "string" && !/^(@[A-Za-z0-9_-]+\/)?[A-Za-z0-9._/-]+$/.test(en.package)) errors.push(`${t}.package: npm package or binary name`);
        for (const k of ["args", "imageArgs", "ports", "cleanPaths"] as const) {
          if (en[k] !== undefined && (!Array.isArray(en[k]) || en[k].some((x) => typeof x !== "string"))) errors.push(`${t}.${k}: string[]`);
        }
        if (Array.isArray(en.args) && en.args.length > 64) errors.push(`${t}.args: at most 64 entries`);
        if (Array.isArray(en.imageArgs) && en.imageArgs.length > 64) errors.push(`${t}.imageArgs: at most 64 entries`);
        if (Array.isArray(en.ports)) {
          if (en.ports.length > 32) errors.push(`${t}.ports: at most 32 mappings`);
          en.ports.forEach((p, j) => {
            if (typeof p !== "string" || !/^(?:(?:127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):)?\d{1,5}:\d{1,5}(?:\/(?:tcp|udp))?$/.test(p)) {
              errors.push(`${t}.ports[${j}]: "[bind:]host:container[/tcp|udp]" port mapping required`);
            }
          });
        }
        if (en.volumes !== undefined) {
          if (!Array.isArray(en.volumes)) errors.push(`${t}.volumes: array`);
          else en.volumes.forEach((v, j) => {
            if (typeof v === "string") {
              if (!v.trim() || v.includes("\n")) errors.push(`${t}.volumes[${j}]: non-empty single-line string required`);
            } else if (!v || typeof v !== "object" || Array.isArray(v)) {
              errors.push(`${t}.volumes[${j}]: string or {host,container,readOnly?}`);
            } else {
              const o = v as Record<string, unknown>;
              if (typeof o.host !== "string" || !o.host.trim()) errors.push(`${t}.volumes[${j}].host: non-empty string required`);
              if (typeof o.container !== "string" || !o.container.trim()) errors.push(`${t}.volumes[${j}].container: non-empty string required`);
              if (o.readOnly !== undefined && typeof o.readOnly !== "boolean") errors.push(`${t}.volumes[${j}].readOnly: boolean`);
            }
          });
        }
        if (en.network !== undefined && (typeof en.network !== "string" || !en.network.trim())) errors.push(`${t}.network: non-empty string`);
        if (en.pull !== undefined && !["missing", "always", "never"].includes(String(en.pull))) errors.push(`${t}.pull: missing|always|never`);
        if (en.init !== undefined && typeof en.init !== "boolean") errors.push(`${t}.init: boolean`);
        if (en.labels !== undefined) {
          if (!en.labels || typeof en.labels !== "object" || Array.isArray(en.labels)) errors.push(`${t}.labels: object of strings`);
          else {
            for (const [k, v] of Object.entries(en.labels as Record<string, unknown>)) {
              if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(k)) errors.push(`${t}.labels.${k}: invalid label key`);
              if (typeof v !== "string") errors.push(`${t}.labels.${k}: string value required`);
            }
          }
        }
        if (type !== "docker") {
          for (const k of ["volumes", "network", "labels", "pull", "init"] as const) {
            if (en[k] !== undefined) errors.push(`${t}.${k}: docker services only`);
          }
        }
        if (Array.isArray(en.cleanPaths)) {
          if (en.cleanPaths.length > 20) errors.push(`${t}.cleanPaths: at most 20 paths`);
          en.cleanPaths.forEach((p, j) => validateCleanPath(p, `${t}.cleanPaths[${j}]`, errors));
        }
        if (en.cwd !== undefined && (typeof en.cwd !== "string" || !en.cwd.trim())) errors.push(`${t}.cwd: non-empty string`);
        if (en.envFile !== undefined) {
          if (typeof en.envFile !== "string" || !en.envFile.trim()) errors.push(`${t}.envFile: non-empty path string`);
          else {
            const p = en.envFile.trim();
            if (p.length > 1024) errors.push(`${t}.envFile: <=1024 chars`);
            if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) errors.push(`${t}.envFile: relative path required (resolved against the project directory)`);
            if (p.split(/[\\/]/).some((part) => part === "..")) errors.push(`${t}.envFile: ".." segments are not allowed`);
          }
        }
        if (en.env !== undefined) {
          if (!en.env || typeof en.env !== "object" || Array.isArray(en.env)) errors.push(`${t}.env: object of strings`);
          else {
            const entries = Object.entries(en.env as Record<string, unknown>);
            if (entries.length > 32) errors.push(`${t}.env: at most 32 variables`);
            for (const [k, v] of entries) {
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) errors.push(`${t}.env.${k}: invalid variable name`);
              if (typeof v !== "string") errors.push(`${t}.env.${k}: string value required`);
            }
          }
        }
        if (en.ready !== undefined) {
          const r = en.ready as Record<string, unknown>;
          if (!r || typeof r !== "object" || Array.isArray(r)) errors.push(`${t}.ready: object`);
          else {
            if (!["port", "url", "pattern"].some((k) => r[k] !== undefined)) errors.push(`${t}.ready: one of port/url/pattern required`);
            if (r.port !== undefined) { const n = asInt(r.port); if (n === null || n < 1 || n > 65535) errors.push(`${t}.ready.port: 1..65535`); }
            if (r.url !== undefined && (typeof r.url !== "string" || !/^https?:\/\//i.test(String(r.url)))) errors.push(`${t}.ready.url: absolute http(s) URL`);
            if (r.status !== undefined) { const n = asInt(r.status); if (n === null || n < 100 || n > 599) errors.push(`${t}.ready.status: 100..599`); }
            if (r.pattern !== undefined && (typeof r.pattern !== "string" || !r.pattern || String(r.pattern).length > 200)) errors.push(`${t}.ready.pattern: pattern string <=200`);
            if (r.pattern !== undefined && type === "docker") errors.push(`${t}.ready.pattern: not supported for docker (detached container) — use port or url`);
            if (r.stream !== undefined && !["stdout", "stderr"].includes(String(r.stream))) errors.push(`${t}.ready.stream: stdout|stderr`);
          }
        }
        if (en.timeoutMs !== undefined) { const n = asInt(en.timeoutMs); if (n === null || n < 1000 || n > 120000) errors.push(`${t}.timeoutMs: 1000..120000`); }
        if (en.wait !== undefined && typeof en.wait !== "boolean") errors.push(`${t}.wait: boolean`);
        if (en.wait === true && type === "docker") errors.push(`${t}.wait: docker services are detached; use ready instead`);
        if (en.wait === true && en.ready !== undefined) errors.push(`${t}.wait: cannot be combined with ready (use wait for one-shot prepare steps)`);
        if (en.stop !== undefined && !["auto", "keep"].includes(String(en.stop))) errors.push(`${t}.stop: auto|keep`);
      });
    }
  }
  if (s.clean !== undefined) {
    if (!Array.isArray(s.clean)) errors.push(`${tag}.clean: array of paths`);
    else {
      if (s.clean.length > 50) errors.push(`${tag}.clean: at most 50 paths`);
      s.clean.forEach((p, j) => validateCleanPath(p, `${tag}.clean[${j}]`, errors));
    }
  }
  if (s.postComplete !== undefined) {
    const pc = s.postComplete as Record<string, unknown>;
    if (!pc || typeof pc !== "object" || Array.isArray(pc)) errors.push(`${tag}.postComplete: object`);
    else {
      const modulePath = String(pc.module ?? "").trim();
      if (!modulePath) errors.push(`${tag}.postComplete.module: project-relative scripts/*.mjs required`);
      else {
        if (/^[a-z][a-z0-9+.-]*:/i.test(modulePath) || modulePath.startsWith("/") || modulePath.startsWith("\\")) errors.push(`${tag}.postComplete.module: must be relative under scripts/`);
        if (!modulePath.startsWith("scripts/") || modulePath.split("/").some((part) => part === "..")) errors.push(`${tag}.postComplete.module: path must be scripts/<file>.mjs`);
        if (!/\.mjs$/i.test(modulePath)) errors.push(`${tag}.postComplete.module: .mjs required`);
      }
      if (pc.entry !== undefined && String(pc.entry).trim() && (typeof pc.entry !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(pc.entry))) errors.push(`${tag}.postComplete.entry: exported function name`);
      if (pc.args !== undefined && (!pc.args || typeof pc.args !== "object" || Array.isArray(pc.args))) errors.push(`${tag}.postComplete.args: object`);
      if (pc.timeoutMs !== undefined) { const n = asInt(pc.timeoutMs); if (n === null || n < 1000 || n > 120000) errors.push(`${tag}.postComplete.timeoutMs: 1000..120000`); }
    }
  }
  if (s.verify !== undefined) {
    if (!Array.isArray(s.verify)) errors.push(`${tag}.verify: array`);
    else {
      if (s.verify.length > 10) errors.push(`${tag}.verify: at most 10 entries`);
      s.verify.forEach((e, i) => {
        const t = `${tag}.verify[${i}]`;
        if (!e || typeof e !== "object" || Array.isArray(e)) { errors.push(`${t}: object`); return; }
        const en = e as Record<string, unknown>;
        if (en.name !== undefined && (typeof en.name !== "string" || en.name.length > 80)) errors.push(`${t}.name: string <=80`);
        if (en.url !== undefined && (typeof en.url !== "string" || !/^https?:\/\//i.test(String(en.url)))) errors.push(`${t}.url: absolute http(s) URL`);
        if (en.waitUntil !== undefined && !["load", "domcontentloaded", "networkidle"].includes(String(en.waitUntil))) errors.push(`${t}.waitUntil: load|domcontentloaded|networkidle`);
        if (en.timeoutMs !== undefined) { const n = asInt(en.timeoutMs); if (n === null || n < 1000 || n > 120000) errors.push(`${t}.timeoutMs: 1000..120000`); }
        if (desktop) {
          const pageKinds = (Array.isArray(en.asserts) ? en.asserts : [])
            .map((a) => (a && typeof a === "object" ? String((a as Record<string, unknown>).kind || "") : ""))
            .filter((k) => k && k !== "status");
          if (pageKinds.length && typeof en.url !== "string") {
            errors.push(`${t}.url: required on surface=desktop for page-based asserts (${[...new Set(pageKinds)].join("/")}) — the preflight runs in a throwaway headless browser`);
          }
        }
        validateVerifyAsserts(en.asserts, `${t}.asserts`, errors);
      });
      if (desktop) warnings.push(`${tag}.verify: surface=desktop runs page-based asserts in a throwaway headless browser (the recorded desktop has no DOM)`);
    }
  }
  if (!(Array.isArray(s.launch) && s.launch.length) && !(Array.isArray(s.clean) && s.clean.length) && !(Array.isArray(s.verify) && s.verify.length) && !s.postComplete) {
    warnings.push(`${tag}: empty setup (no launch/clean/postComplete/verify)`);
  }
}

/** Validate a raw scene object. Returns ok=false with concrete errors when unusable. */
export function validateScene(raw: unknown, opts?: { checksMode?: "on" | "off" }): ValidatedScene {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, scene: null, errors: ["scene must be a JSON object"], warnings };
  }
  const s = raw as Record<string, unknown>;
  const filmSurface = s.surface === "film";

  // type marker (P1b): absent = legacy scene (accepted); known value = ours;
  // unknown version warns (forward-compatible); malformed type errors.
  if (s.aitiFormat !== undefined) {
    if (typeof s.aitiFormat !== "string" || !/^video-studio-scene@\d+$/.test(s.aitiFormat)) {
      errors.push("aitiFormat: must be a video-studio-scene@<version> string");
    } else if (s.aitiFormat !== SCENE_FORMAT) {
      warnings.push(`aitiFormat: unknown scene version ${s.aitiFormat} (this build supports ${SCENE_FORMAT})`);
    }
  }

  // name
  if (typeof s.name !== "string" || !s.name.trim()) errors.push("name: non-empty string required");

  // narration language metadata
  if (s.baseLanguage !== undefined && !isLanguageId(s.baseLanguage)) errors.push("baseLanguage: BCP-47 string (e.g. zh-CN)");
  if (s.language !== undefined && !isLanguageId(s.language)) errors.push("language: BCP-47 string (e.g. en-US)");

  // target
  const t = s.target as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object") errors.push("target: object required");
  else {
    if (filmSurface) {
      if (t.url !== undefined && (typeof t.url !== "string" || (t.url !== "" && !isHttpUrl(t.url)))) errors.push("target.url: absolute http(s) URL required when provided");
    }
    else if (s.surface !== "desktop" && (typeof t.url !== "string" || !isHttpUrl(t.url))) errors.push("target.url: absolute http(s) URL required");
    else if (s.surface === "desktop" && t.url !== undefined && (typeof t.url !== "string" || (t.url !== "" && !isHttpUrl(t.url)))) errors.push("target.url: absolute http(s) URL required");
    if (t.viewport !== undefined) {
      const v = t.viewport as Record<string, unknown>;
      const w = asInt(v?.width), h = asInt(v?.height);
      if (!w || w < 200 || w > 3840) errors.push("target.viewport.width: 200..3840 required");
      if (!h || h < 200 || h > 2160) errors.push("target.viewport.height: 200..2160 required");
      if (v?.deviceScaleFactor !== undefined) {
        const d = Number(v.deviceScaleFactor);
        if (!(d >= 1 && d <= 4)) errors.push("target.viewport.deviceScaleFactor: 1..4");
      }
    }
    if (t.storageState !== undefined && typeof t.storageState !== "string") errors.push("target.storageState: string (path relative to project root)");
    if (t.browserLanguage !== undefined && !isLanguageId(t.browserLanguage)) errors.push("target.browserLanguage: BCP-47 string (e.g. en-US) — browser language override; unset follows the scene's active language");
    const displayRaw = String(t.display ?? "");
    const displayMatch = /^vnc:(\d{1,5})$/.exec(displayRaw);
    const displayOk = t.display === undefined || t.display === "host" || t.display === "vnc"
      || (!!displayMatch && Number(displayMatch[1]) >= 1 && Number(displayMatch[1]) <= 65535);
    if (!displayOk) errors.push("target.display: host|vnc|vnc:<1..65535>");
    if (typeof t.display === "string" && t.display.startsWith("vnc") && t.headless !== false) warnings.push("target.display=vnc* forces target.headless=false (the browser must be headed to show/operate on the virtual display)");
    if (t.browser !== undefined && t.browser !== "chromium") errors.push(`target.browser: only "chromium" in v1 (got ${JSON.stringify(t.browser)})`);
    if (t.headless !== undefined && typeof t.headless !== "boolean") errors.push("target.headless: boolean");
    for (const k of ["isMobile", "hasTouch"] as const) {
      if (t[k] !== undefined && typeof t[k] !== "boolean") errors.push(`target.${k}: boolean`);
    }
  }

  // capture (CDP jpeg-stitch vs recordVideo)
  if (s.capture !== undefined) {
    const v = s.capture as Record<string, unknown>;
    if (typeof v !== "object" || !v) errors.push("capture: object");
    else {
      if (v.mode !== undefined && !["jpeg-stitch", "video"].includes(String(v.mode))) errors.push("capture.mode: jpeg-stitch|video");
      if (v.fps !== undefined) {
        const n = asInt(v.fps);
        if (n === null || n < 10 || n > 60) errors.push("capture.fps: 10..60");
      }
      if (v.quality !== undefined) {
        const n = asInt(v.quality);
        if (n === null || n < 40 || n > 100) errors.push("capture.quality: 40..100");
      }
      if (v.followPopup !== undefined && typeof v.followPopup !== "boolean") errors.push("capture.followPopup: boolean");
      if (v.readySelector !== undefined && (typeof v.readySelector !== "string" || !v.readySelector.trim())) errors.push("capture.readySelector: non-empty selector");
      if (v.settleMs !== undefined) { const n = asInt(v.settleMs); if (n === null || n < 0 || n > 10000) errors.push("capture.settleMs: 0..10000"); }
      if (v.readyTimeoutMs !== undefined) { const n = asInt(v.readyTimeoutMs); if (n === null || n < 1000 || n > 600000) errors.push("capture.readyTimeoutMs: 1000..600000"); }
      if (v.readySelector !== undefined && s.surface === "desktop") warnings.push("capture.readySelector is ignored on the desktop surface (no page DOM)");
    }
  }

  // cursor highlight
  if (s.cursor !== undefined && s.cursor !== false) {
    const v = s.cursor as Record<string, unknown>;
    if (typeof v !== "object" || Array.isArray(v)) errors.push("cursor: false or object");
    else {
      if (v.mode !== undefined && !["continuous", "click"].includes(String(v.mode))) errors.push("cursor.mode: continuous|click");
      if (v.color !== undefined && !isHexColor(v.color)) errors.push(`cursor.color: hex color`);
      if (v.radius !== undefined) {
        const n = asInt(v.radius);
        if (n === null || n < 4 || n > 80) errors.push("cursor.radius: 4..80");
      }
      if (v.opacity !== undefined) {
        const n = asNum(v.opacity);
        if (n === null || n < 0 || n > 1) errors.push("cursor.opacity: 0..1");
      }
      for (const k of ["pulse", "clickRipple"] as const) {
        if (v[k] !== undefined && typeof v[k] !== "boolean") errors.push(`cursor.${k}: boolean`);
      }
    }
  }

  // overlay defaults
  const overlays = s.overlays as SceneOverlayDefaults | undefined;
  if (overlays !== undefined) {
    if (!overlays || typeof overlays !== "object" || Array.isArray(overlays)) errors.push("overlays: object");
    else {
      if (overlays.theme !== undefined && !["auto", "dark", "light"].includes(String(overlays.theme))) errors.push("overlays.theme: auto|dark|light");
      if (overlays.autoBackground !== undefined && typeof overlays.autoBackground !== "boolean") errors.push("overlays.autoBackground: boolean");
      if (overlays.defaultPlacement !== undefined && !(ZONES as readonly string[]).includes(String(overlays.defaultPlacement))) {
        errors.push(`overlays.defaultPlacement: one of ${ZONES.join("|")}`);
      }
    }
  }

  // generation
  if (s.generation !== undefined) {
    const v = s.generation as Record<string, unknown>;
    if (!v || typeof v !== "object" || Array.isArray(v)) errors.push("generation: object");
    else {
      if (v.provider !== undefined && !["mock", "openai", "zhipu", "pollinations", "cloudflare"].includes(String(v.provider))) errors.push("generation.provider: mock|openai|zhipu|pollinations|cloudflare");
      if (v.model !== undefined && (typeof v.model !== "string" || !v.model.trim())) errors.push("generation.model: non-empty string (registry ref \"provider/model\" or a provider model id)");
      if (v.baseUrl !== undefined && (typeof v.baseUrl !== "string" || !isHttpUrl(v.baseUrl))) errors.push("generation.baseUrl: absolute http(s) URL");
      if (v.model !== undefined && typeof v.model !== "string") errors.push("generation.model: string");
      if (v.apiKeyEnv !== undefined && (typeof v.apiKeyEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(v.apiKeyEnv))) errors.push("generation.apiKeyEnv: env var name like OPENAI_API_KEY");
      if (v.apiKeyVault !== undefined && (typeof v.apiKeyVault !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(v.apiKeyVault))) errors.push("generation.apiKeyVault: vault alias [A-Za-z0-9_.-]{1,64}");
      if (v.accountId !== undefined && typeof v.accountId !== "string") errors.push("generation.accountId: string");
      if (v.timeoutMs !== undefined) { const n = asInt(v.timeoutMs); if (n === null || n < 1000 || n > 600000) errors.push("generation.timeoutMs: 1000..600000"); }
      if (v.fallback !== undefined) {
        if (!Array.isArray(v.fallback)) errors.push("generation.fallback: array");
        else for (const x of v.fallback) if (!["mock", "openai", "zhipu", "pollinations", "cloudflare"].includes(String(x))) errors.push(`generation.fallback: unknown provider ${JSON.stringify(x)}`);
      }
      if (v.concurrency !== undefined) {
        const n = asInt(v.concurrency);
        if (n === null || n < 1 || n > 4) errors.push("generation.concurrency: 1..4 (default 1 = serial)");
      }
      if (v.cascade !== undefined && typeof v.cascade !== "boolean") errors.push("generation.cascade: boolean");
      if (v.maxNewCandidates !== undefined) {
        const n = asInt(v.maxNewCandidates);
        if (n === null || n < 1 || n > 32) errors.push("generation.maxNewCandidates: 1..32");
      }
    }
  }

  // tts
  if (s.tts !== undefined) {
    const v = s.tts as Record<string, unknown>;
    if (typeof v !== "object" || !v) errors.push("tts: object");
    else {
      if (v.engine !== undefined && !(TTS_ENGINES as readonly string[]).includes(String(v.engine))) errors.push(`tts.engine: ${TTS_ENGINES.join("|")}`);
      if (v.voice !== undefined && typeof v.voice !== "string") errors.push("tts.voice: string");
      for (const k of ["rate", "pitch"] as const) {
        if (v[k] !== undefined && (typeof v[k] !== "string" || !/^[+-]?\d+(\.\d+)?(%|Hz|st)$/.test(v[k] as string))) errors.push(`tts.${k}: expects e.g. "+0%" / "+10%" / "-5Hz"`);
      }
      if (v.baseUrl !== undefined && (typeof v.baseUrl !== "string" || !isHttpUrl(v.baseUrl))) errors.push("tts.baseUrl: absolute http(s) URL (OpenAI-compatible /v1/audio/speech server)");
      if (v.model !== undefined && typeof v.model !== "string") errors.push("tts.model: string");
      if (v.apiKeyEnv !== undefined && (typeof v.apiKeyEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(v.apiKeyEnv))) errors.push("tts.apiKeyEnv: env var name like OPENAI_API_KEY");
      if (v.apiKeyVault !== undefined && (typeof v.apiKeyVault !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(v.apiKeyVault))) errors.push("tts.apiKeyVault: vault alias [A-Za-z0-9_.-]{1,64}");
      if (v.voices !== undefined && (!Array.isArray(v.voices) || v.voices.some((x) => typeof x !== "string"))) errors.push("tts.voices: string[]");
      if ((v.engine === "openai" || v.engine === "gemini") && v.baseUrl === undefined) {
        warnings.push(`tts.engine=${v.engine} without baseUrl → vendor default endpoint will be used`);
      }
      if (v.lang !== undefined && typeof v.lang !== "string") errors.push("tts.lang: string (BCP-47, e.g. zh-CN / hi-IN)");
    }
  }

  // pronunciation rewrite table (TTS input only; displayed subtitles keep the original text)
  if (s.pronounce !== undefined) {
    const v = s.pronounce as Record<string, unknown>;
    if (typeof v !== "object" || !v) errors.push("pronounce: object");
    else {
      if (v.useDefaults !== undefined && typeof v.useDefaults !== "boolean") errors.push("pronounce.useDefaults: boolean");
      if (v.rules !== undefined) {
        if (!Array.isArray(v.rules)) errors.push("pronounce.rules: array");
        else {
          const rv = validateRules(v.rules as PolyphoneRule[]);
          errors.push(...rv.errors.map((e) => `pronounce.${e}`));
          warnings.push(...rv.warnings.map((w) => `pronounce.${w}`));
        }
      }
    }
  }

  // subtitle / output
  if (s.subtitle !== undefined) {
    const v = s.subtitle as Record<string, unknown>;
    if (typeof v !== "object" || !v) errors.push("subtitle: object");
    else {
      if (v.style !== undefined && !(SUBTITLE_STYLES as readonly string[]).includes(String(v.style))) {
        warnings.push(`subtitle.style "${String(v.style)}": unknown template, bottom-bar will be used`);
      }
      if (v.mode !== undefined && !["post", "overlay", "off"].includes(String(v.mode))) errors.push("subtitle.mode: post|overlay|off");
      if (v.fontName !== undefined && typeof v.fontName !== "string") errors.push("subtitle.fontName: string");
      if (v.stripTrailingPeriod !== undefined && typeof v.stripTrailingPeriod !== "boolean") errors.push("subtitle.stripTrailingPeriod: boolean");
      if (v.fontSize !== undefined) {
        const n = asInt(v.fontSize);
        if (n === null || n < 10 || n > 60) errors.push("subtitle.fontSize: 10..60");
      }
    }
  }
  if (s.output !== undefined) {
    const v = s.output as Record<string, unknown>;
    if (typeof v !== "object" || !v) errors.push("output: object");
    else {
      if (v.format !== undefined && v.format !== "mp4") errors.push(`output.format: only "mp4" in v1`);
      if (v.crf !== undefined) {
        const c = asInt(v.crf);
        if (c === null || c < 14 || c > 32) errors.push("output.crf: 14..32");
      }
      if (v.preset !== undefined && !(VIDEO_PRESETS as readonly string[]).includes(String(v.preset))) errors.push(`output.preset: ${VIDEO_PRESETS.join("|")}`);
      if (v.gpu !== undefined && typeof v.gpu !== "boolean") errors.push("output.gpu: boolean");
      if (v.speed !== undefined) warnings.push("output.speed: reserved (use output.speedRamp / step.playbackSpeed instead)");
      if (v.motionBlur !== undefined && typeof v.motionBlur !== "boolean") {
        const mb = v.motionBlur as Record<string, unknown>;
        if (!mb || typeof mb !== "object") errors.push("output.motionBlur: boolean or {intensity}");
        else if (mb.intensity !== undefined) {
          const n = asNum(mb.intensity);
          if (n === null || n < 0 || n > 1) errors.push("output.motionBlur.intensity: 0..1");
        }
      }
      if (v.sharpen !== undefined && typeof v.sharpen !== "boolean") {
        const sh = v.sharpen as Record<string, unknown>;
        if (!sh || typeof sh !== "object") errors.push("output.sharpen: boolean or {strength}");
        else if (sh.strength !== undefined) {
          const n = asNum(sh.strength);
          if (n === null || n < 0 || n > 1) errors.push("output.sharpen.strength: 0..1");
        }
      }
      if (v.frame !== undefined) {
        const fr = v.frame as Record<string, unknown>;
        if (!fr || typeof fr !== "object") errors.push("output.frame: object");
        else {
          if (fr.padding !== undefined) {
            const n = asInt(fr.padding);
            if (n === null || n < 0 || n > 160) errors.push("output.frame.padding: 0..160");
          }
          if (fr.borderRadius !== undefined) {
            const n = asInt(fr.borderRadius);
            if (n === null || n < 0 || n > 60) errors.push("output.frame.borderRadius: 0..60");
          }
          if (fr.shadow !== undefined) {
            const n = asNum(fr.shadow);
            if (n === null || n < 0 || n > 1) errors.push("output.frame.shadow: 0..1");
          }
          if (fr.background !== undefined) {
            const bg = fr.background as Record<string, unknown>;
            if (!bg || typeof bg !== "object") errors.push("output.frame.background: object");
            else {
              if (bg.type !== undefined && !["auto", "solid", "gradient"].includes(String(bg.type))) errors.push("output.frame.background.type: auto|solid|gradient");
              if (bg.type === "solid" && !isHexColor(bg.value)) errors.push(`output.frame.background.value: hex color for solid`);
              if (bg.type === "gradient" && typeof bg.value !== "string") errors.push("output.frame.background.value: CSS linear-gradient(...) string");
            }
          }
        }
      }
      if (v.transition !== undefined) {
        const tr = v.transition as Record<string, unknown>;
        if (!tr || typeof tr !== "object") errors.push("output.transition: object");
        else {
          if (tr.type !== undefined && !(TRANSITION_TYPES as readonly string[]).includes(String(tr.type))) errors.push(`output.transition.type: ${TRANSITION_TYPES.join("|")}`);
          if (tr.durationMs !== undefined) {
            const n = asInt(tr.durationMs);
            if (n === null || n < 200 || n > 5000) errors.push("output.transition.durationMs: 200..5000");
          }
        }
      }
      if (v.speedRamp !== undefined) {
        const sr = v.speedRamp as Record<string, unknown>;
        if (!sr || typeof sr !== "object") errors.push("output.speedRamp: object");
        else {
          if (sr.gapSpeed !== undefined) {
            const n = asNum(sr.gapSpeed);
            if (n === null || n < 1 || n > 10) errors.push("output.speedRamp.gapSpeed: 1..10");
          }
          if (sr.minGapMs !== undefined) {
            const n = asInt(sr.minGapMs);
            if (n === null || n < 0 || n > 10000) errors.push("output.speedRamp.minGapMs: 0..10000");
          }
        }
      }
      if (v.audio !== undefined) {
        const au = v.audio as Record<string, unknown>;
        if (!au || typeof au !== "object") errors.push("output.audio: object");
        else {
          if (au.loudnorm !== undefined && typeof au.loudnorm !== "boolean") errors.push("output.audio.loudnorm: boolean");
          if (au.music !== undefined && typeof au.music !== "string") errors.push("output.audio.music: path relative to project root");
          if (au.musicVolume !== undefined) {
            const n = asNum(au.musicVolume);
            if (n === null || n < 0 || n > 1) errors.push("output.audio.musicVolume: 0..1");
          }
          if (au.musicCredit !== undefined && (typeof au.musicCredit !== "string" || au.musicCredit.length > 512)) {
            errors.push("output.audio.musicCredit: string (max 512 chars)");
          }
          if (au.musicTerms !== undefined && (typeof au.musicTerms !== "string" || au.musicTerms.length > 512)) {
            errors.push("output.audio.musicTerms: string (max 512 chars)");
          }
          if (au.duck !== undefined) {
            if (typeof au.duck === "boolean") { /* ok: true = defaults, false = off */ }
            else if (!au.duck || typeof au.duck !== "object" || Array.isArray(au.duck)) errors.push("output.audio.duck: boolean or {db,attackMs,releaseMs}");
            else {
              const dk = au.duck as Record<string, unknown>;
              for (const key of Object.keys(dk)) {
                if (!["db", "attackMs", "releaseMs"].includes(key)) errors.push(`output.audio.duck.${key}: unknown key`);
              }
              if (dk.db !== undefined) {
                const n = asNum(dk.db);
                if (n === null || n < 1 || n > 30) errors.push("output.audio.duck.db: 1..30");
              }
              if (dk.attackMs !== undefined) {
                const n = asInt(dk.attackMs);
                if (n === null || n < 5 || n > 2000) errors.push("output.audio.duck.attackMs: 5..2000");
              }
              if (dk.releaseMs !== undefined) {
                const n = asInt(dk.releaseMs);
                if (n === null || n < 5 || n > 5000) errors.push("output.audio.duck.releaseMs: 5..5000");
              }
            }
          }
        }
      }
      if (v.formats !== undefined) {
        if (!Array.isArray(v.formats) || v.formats.some((f) => !(EXPORT_FORMATS as readonly string[]).includes(String(f)))) {
          errors.push(`output.formats: array of ${EXPORT_FORMATS.join("|")}`);
        }
      }
      if (v.chapters !== undefined && typeof v.chapters !== "boolean") errors.push("output.chapters: boolean");
      if (v.embedSubtitles !== undefined && typeof v.embedSubtitles !== "boolean") errors.push("output.embedSubtitles: boolean");
      if (v.metadata !== undefined) {
        const md = v.metadata as Record<string, unknown>;
        if (!md || typeof md !== "object" || Array.isArray(md)) errors.push("output.metadata: object");
        else {
          for (const key of ["title", "artist", "description", "comment", "copyright"]) {
            const val = md[key];
            if (val === undefined) continue;
            if (typeof val !== "string") errors.push(`output.metadata.${key}: string`);
            else if (val.length > 512) errors.push(`output.metadata.${key}: max 512 chars`);
          }
          for (const key of Object.keys(md)) {
            if (!["title", "artist", "description", "comment", "copyright"].includes(key)) errors.push(`output.metadata.${key}: unknown key`);
          }
        }
      }
    }
  }

  // vars
  if (s.vars !== undefined) {
    const v = s.vars;
    if (typeof v !== "object" || !v || Array.isArray(v)) errors.push("vars: object of string|number|boolean");
    else {
      for (const [k, val] of Object.entries(v)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) errors.push(`vars.${k}: identifier-like name required`);
        if (!["string", "number", "boolean"].includes(typeof val)) errors.push(`vars.${k}: string|number|boolean`);
      }
    }
  }

  // privacy masks (scene-level; optional steps filter)
  if (s.redact !== undefined) validateRedactRules(s.redact, "redact", errors);

  // pacing controls
  if (s.pacing !== undefined) {
    const v = s.pacing as Record<string, unknown>;
    if (typeof v !== "object" || !v || Array.isArray(v)) errors.push("pacing: object");
    else {
      const ranges: Record<string, [number, number]> = { preStepMs: [0, 10000], settleMs: [0, 5000], minStepMs: [0, 60000], postStepMs: [0, 10000], typingDelayMs: [0, 500] };
      for (const [k, [min, max]] of Object.entries(ranges)) {
        if (v[k] === undefined) continue;
        const n = asInt(v[k]);
        if (n === null || n < min || n > max) errors.push(`pacing.${k}: ${min}..${max}`);
      }
      if (v.holdScale !== undefined) {
        const n = asNum(v.holdScale);
        if (n === null || n < 0.5 || n > 3) errors.push("pacing.holdScale: 0.5..3");
      }
    }
  }

  // runtime dynamic resolver defaults
  if (s.dynamic !== undefined) {
    const v = s.dynamic as Record<string, unknown>;
    if (typeof v !== "object" || !v || Array.isArray(v)) errors.push("dynamic: object");
    else {
      if (v.narrationPolicy !== undefined && v.narrationPolicy !== "preempt" && v.narrationPolicy !== "continue") errors.push("dynamic.narrationPolicy: preempt|continue");
      if (v.resolveAt !== undefined && v.resolveAt !== "runtime" && v.resolveAt !== "plan") errors.push("dynamic.resolveAt: runtime|plan");
    }
  }

  if (s.browser !== undefined) {
    const b = s.browser as Record<string, unknown>;
    if (!b || typeof b !== "object" || Array.isArray(b)) errors.push("browser: object");
    else {
      if (b.url !== undefined && (typeof b.url !== "string" || !isHttpUrl(b.url))) errors.push("browser.url: absolute http(s) URL");
      for (const k of ["width", "height"] as const) {
        if (b[k] !== undefined) { const n = asInt(b[k]); if (n === null || n < 200 || n > 3840) errors.push(`browser.${k}: 200..3840`); }
      }
      if (b.title !== undefined && typeof b.title !== "string") errors.push("browser.title: string");
      if (b.appMode !== undefined && typeof b.appMode !== "boolean") errors.push("browser.appMode: boolean");
      if (b.kiosk !== undefined && typeof b.kiosk !== "boolean") errors.push("browser.kiosk: boolean");
      if (b.profile !== undefined && (typeof b.profile !== "string" || b.profile.startsWith("/") || b.profile.split("/").some((p) => p === ".."))) errors.push("browser.profile: relative path");
      if (b.captureSegments !== undefined && typeof b.captureSegments !== "boolean") errors.push("browser.captureSegments: boolean");
      if (b.segmentTransition !== undefined) {
        const t = b.segmentTransition as Record<string, unknown>;
        if (!t || typeof t !== "object" || Array.isArray(t)) errors.push("browser.segmentTransition: object");
        else {
          if (t.type !== undefined && !["none", "dip", "fade", "crossfade", "wipe-left", "wipe-right"].includes(String(t.type))) errors.push("browser.segmentTransition.type: none|dip|fade|crossfade|wipe-left|wipe-right");
          if (t.ms !== undefined) { const n = asInt(t.ms); if (n === null || n < 50 || n > 1000) errors.push("browser.segmentTransition.ms: 50..1000"); }
        }
      }
      if (b.args !== undefined && (!Array.isArray(b.args) || b.args.some((a) => typeof a !== "string"))) errors.push("browser.args: string[]");
    }
  }
  if (s.surface !== undefined && s.surface !== "browser" && s.surface !== "desktop" && s.surface !== "film") errors.push("surface: browser|desktop|film");
  if (s.film !== undefined) {
    const fm = s.film as Record<string, unknown>;
    if (!fm || typeof fm !== "object" || Array.isArray(fm)) errors.push("film: object");
    else {
      const knownFilm = new Set(["src", "durationMs", "fps", "seek", "background", "cues", "seekTimeoutMs"]);
      for (const k of Object.keys(fm)) if (!knownFilm.has(k)) warnings.push(`film.${k}: unknown field (typo?)`);
      const src = fm.src;
      if (typeof src !== "string" || !src.trim()) errors.push("film.src: project-relative HTML path required (e.g. film/index.html)");
      else {
        if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("/") || src.startsWith("\\")) errors.push("film.src: must be relative to the project root");
        if (src.split(/[\\/]/).some((part) => part === "..")) errors.push("film.src: path must not contain ..");
        if (!/\.html?$/i.test(src)) errors.push("film.src: .html file required");
      }
      const dur = asInt(fm.durationMs);
      if (dur === null || dur < 100 || dur > 3600000) errors.push("film.durationMs: 100..3600000 required");
      if (fm.fps !== undefined) { const n = asInt(fm.fps); if (n === null || n < 5 || n > 60) errors.push("film.fps: 5..60"); }
      if (fm.seek !== undefined && (typeof fm.seek !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(fm.seek))) {
        errors.push("film.seek: global function path (e.g. __seek or app.render)");
      }
      if (fm.seekTimeoutMs !== undefined) {
        const n = asInt(fm.seekTimeoutMs);
        if (n === null || n < 500 || n > 120000) errors.push("film.seekTimeoutMs: 500..120000");
      }
      if (fm.background !== undefined) {
        if (typeof fm.background !== "string" || fm.background.length > 64 || /[{};]/.test(fm.background)) errors.push("film.background: CSS color string (max 64, no ; { })");
      }
      if (fm.cues !== undefined) {
        if (!Array.isArray(fm.cues)) errors.push("film.cues: array");
        else {
          if (fm.cues.length > 200) errors.push("film.cues: at most 200 cues");
          let lastAt = -1;
          (fm.cues as unknown[]).forEach((rawCue, i) => {
            const tag = `film.cues[${i}]`;
            if (!rawCue || typeof rawCue !== "object" || Array.isArray(rawCue)) { errors.push(`${tag}: object`); return; }
            const c = rawCue as Record<string, unknown>;
            const at = asInt(c.at);
            if (at === null || at < 0 || (dur !== null && at > dur)) errors.push(`${tag}.at: 0..${dur ?? "durationMs"} required`);
            else {
              if (at < lastAt) errors.push(`${tag}.at: cues must be sorted by ascending at`);
              lastAt = at;
            }
            if (typeof c.text !== "string" || !c.text.trim()) errors.push(`${tag}.text: non-empty narration text required`);
            else if (c.text.length > 2000) errors.push(`${tag}.text: max 2000 chars`);
            if (c.ms !== undefined) { const n = asInt(c.ms); if (n === null || n < 0 || n > 600000) errors.push(`${tag}.ms: 0..600000`); }
            if (c.voice !== undefined && typeof c.voice !== "string") errors.push(`${tag}.voice: string`);
            for (const k of Object.keys(c)) if (!["at", "text", "ms", "voice"].includes(k)) warnings.push(`${tag}.${k}: unknown field (typo?)`);
          });
        }
      }
    }
  }
  if (filmSurface) {
    if (!s.film) errors.push("film: object required when surface=film");
    if (s.setup !== undefined) errors.push("setup: not supported on surface=film");
    if (s.capture !== undefined) warnings.push("capture: ignored on surface=film (frames are rendered at film.fps)");
    const dsf = Number((s.target as Record<string, any> | undefined)?.viewport?.deviceScaleFactor);
    if (Number.isFinite(dsf) && dsf !== 1) warnings.push("target.viewport.deviceScaleFactor is ignored on surface=film");
  }
  if (s.surface === "desktop") {
    if (!s.system || typeof s.system !== "object" || Array.isArray(s.system)) errors.push("system: object required when surface=desktop");
    else {
      const sys = s.system as Record<string, any>;
      if (sys.driver !== undefined && !["native", "mcp"].includes(String(sys.driver))) errors.push("system.driver: native|mcp");
      const cap = sys.capture;
      if (cap !== undefined) {
        if (!cap || typeof cap !== "object" || Array.isArray(cap)) errors.push("system.capture: object");
        else {
          if (cap.fps !== undefined) { const n = asInt(cap.fps); if (n === null || n < 5 || n > 60) errors.push("system.capture.fps: 5..60"); }
          if (cap.window !== undefined && (typeof cap.window !== "string" || !cap.window.trim())) errors.push("system.capture.window: non-empty title");
          if (cap.cursor !== undefined && typeof cap.cursor !== "boolean") errors.push("system.capture.cursor: boolean");
          if (cap.follow !== undefined && typeof cap.follow !== "boolean") errors.push("system.capture.follow: boolean");
          if (cap.monitor !== undefined && (typeof cap.monitor !== "string" || !cap.monitor.trim())) errors.push("system.capture.monitor: monitor name/primary");
          if (cap.region !== undefined) {
            const r = cap.region;
            if (!r || typeof r !== "object" || ["x", "y", "width", "height"].some((k) => asInt(r[k]) === null)) errors.push("system.capture.region: integer x/y/width/height");
          }
        }
      }
      if (sys.caption !== undefined) {
        const cap2 = sys.caption;
        if (!cap2 || typeof cap2 !== "object" || Array.isArray(cap2)) errors.push("system.caption: object");
        else {
          if (cap2.backend !== undefined && !["gtk", "shared", "widget", "auto"].includes(String(cap2.backend))) errors.push("system.caption.backend: gtk|shared|widget|auto");
          if (cap2.desktopWidgetBin !== undefined && typeof cap2.desktopWidgetBin !== "string") errors.push("system.caption.desktopWidgetBin: string");
          if (cap2.style !== undefined) {
            const st = cap2.style;
            if (!st || typeof st !== "object" || Array.isArray(st)) errors.push("system.caption.style: object");
            else {
              const inRange = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
              if (st.fontSize !== undefined && !inRange(st.fontSize, 10, 120)) errors.push("system.caption.style.fontSize: number 10..120");
              if (st.fontWeight !== undefined && !inRange(st.fontWeight, 100, 900)) errors.push("system.caption.style.fontWeight: number 100..900");
              if (st.radius !== undefined && !inRange(st.radius, 0, 80)) errors.push("system.caption.style.radius: number 0..80");
              for (const key of ["color", "background"] as const) {
                const value = st[key];
                if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 64)) errors.push(`system.caption.style.${key}: non-empty string <=64 chars`);
              }
            }
          }
        }
      }
      if (sys.redact !== undefined) {
        const rules = sys.redact;
        if (!Array.isArray(rules)) errors.push("system.redact: array");
        else rules.forEach((rule: any, index: number) => {
          const tag = `system.redact[${index}]`;
          if (!rule || typeof rule !== "object" || Array.isArray(rule)) { errors.push(`${tag}: object`); return; }
          const region = rule.region;
          if (!region || typeof region !== "object" || Array.isArray(region)) { errors.push(`${tag}.region: object`); return; }
          for (const key of ["x", "y", "width", "height"] as const) {
            const value = asInt(region[key]);
            if (value === null || (key === "width" || key === "height" ? value < 8 : value < 0)) errors.push(`${tag}.region.${key}: non-negative integer (>=8 for width/height)`);
          }
          if (rule.color !== undefined && (typeof rule.color !== "string" || !rule.color.trim() || rule.color.length > 64)) errors.push(`${tag}.color: non-empty string <=64 chars`);
          if (rule.opacity !== undefined && (typeof rule.opacity !== "number" || !Number.isFinite(rule.opacity) || rule.opacity < 0 || rule.opacity > 1)) errors.push(`${tag}.opacity: number 0..1`);
          if (rule.pattern !== undefined && !["solid", "grid", "stripes"].includes(String(rule.pattern))) errors.push(`${tag}.pattern: solid|grid|stripes`);
          if (rule.mode !== undefined && !["cover", "mosaic"].includes(String(rule.mode))) errors.push(`${tag}.mode: cover|mosaic`);
          if (rule.blocks !== undefined) { const n = asInt(rule.blocks); if (n === null || n < 4 || n > 64) errors.push(`${tag}.blocks: 4..64`); }
        });
      }
      if (sys.overlayWindow !== undefined) {
        const ow = sys.overlayWindow;
        if (!ow || typeof ow !== "object" || Array.isArray(ow)) errors.push("system.overlayWindow: object");
        else {
          if (typeof ow.src !== "string" || !ow.src.trim() || !/\.html$/i.test(ow.src) || ow.src.startsWith("/") || ow.src.split("/").some((p) => p === "..")) errors.push("system.overlayWindow.src: relative .html path required");
          for (const k of ["x", "y"] as const) if (ow[k] !== undefined && (asInt(ow[k]) === null || asInt(ow[k])! < 0)) errors.push(`system.overlayWindow.${k}: non-negative integer`);
          for (const k of ["width", "height"] as const) if (ow[k] !== undefined) { const n = asInt(ow[k]); if (n === null || n < 100 || n > 3840) errors.push(`system.overlayWindow.${k}: 100..3840`); }
          if (ow.title !== undefined && (typeof ow.title !== "string" || ow.title.length > 120)) errors.push("system.overlayWindow.title: string <=120");
          if (ow.interactive !== undefined && typeof ow.interactive !== "boolean") errors.push("system.overlayWindow.interactive: boolean");
          if (ow.exit !== undefined) {
            if (!ow.exit || typeof ow.exit !== "object" || Array.isArray(ow.exit)) errors.push("system.overlayWindow.exit: object");
            else {
              if (ow.exit.type !== undefined && !["slide-left", "slide-right", "slide-up", "slide-down", "fade"].includes(String(ow.exit.type))) errors.push("system.overlayWindow.exit.type: slide-left|slide-right|slide-up|slide-down|fade");
              if (ow.exit.durationMs !== undefined) { const n = asInt(ow.exit.durationMs); if (n === null || n < 100 || n > 3000) errors.push("system.overlayWindow.exit.durationMs: 100..3000"); }
            }
          }
          if (ow.enter !== undefined) {
            if (!ow.enter || typeof ow.enter !== "object" || Array.isArray(ow.enter)) errors.push("system.overlayWindow.enter: object");
            else {
              if (ow.enter.type !== undefined && !["slide-left", "slide-right", "slide-up", "slide-down", "fade"].includes(String(ow.enter.type))) errors.push("system.overlayWindow.enter.type: slide-left|slide-right|slide-up|slide-down|fade");
              if (ow.enter.durationMs !== undefined) { const n = asInt(ow.enter.durationMs); if (n === null || n < 100 || n > 3000) errors.push("system.overlayWindow.enter.durationMs: 100..3000"); }
            }
          }
        }
      }
      if (sys.mcp !== undefined) {
        const m = sys.mcp;
        if (!m || typeof m !== "object" || Array.isArray(m)) errors.push("system.mcp: object");
        else {
          if (m.command !== undefined && (typeof m.command !== "string" || !m.command.trim())) errors.push("system.mcp.command: non-empty string");
          if (m.args !== undefined && (!Array.isArray(m.args) || m.args.some((a) => typeof a !== "string"))) errors.push("system.mcp.args: string[]");
          if (m.tool !== undefined && (typeof m.tool !== "string" || !m.tool.trim())) errors.push("system.mcp.tool: non-empty string");
        }
      }
      if (sys.audio !== undefined) {
        if (!sys.audio || typeof sys.audio !== "object" || Array.isArray(sys.audio)) errors.push("system.audio: object");
        else {
          if (sys.audio.system !== undefined && typeof sys.audio.system !== "boolean") errors.push("system.audio.system: boolean");
          if (sys.audio.monitor !== undefined && typeof sys.audio.monitor !== "string") errors.push("system.audio.monitor: string");
          if (sys.audio.device !== undefined && typeof sys.audio.device !== "string") errors.push("system.audio.device: string");
          if (sys.audio.volume !== undefined) { const n = asNum(sys.audio.volume); if (n === null || n < 0 || n > 1) errors.push("system.audio.volume: 0..1"); }
        }
      }
    }
  }

  // scene-level interaction defaults (cut vs keep the human wait)
  if (s.interaction !== undefined) {
    const v = s.interaction as Record<string, unknown>;
    if (typeof v !== "object" || !v || Array.isArray(v)) errors.push("interaction: object");
    else for (const k of ["pauseCapture", "showInPage"] as const) {
      if (v[k] !== undefined && typeof v[k] !== "boolean") errors.push(`interaction.${k}: boolean`);
    }
  }

  // pre-launch environment (setup): services / file cleanup / post-run script / pre-flight verify.
  // Supported on both surfaces — the lifecycle is shared; only setup.verify tightens on desktop
  // (no live page to assert against, so page-based asserts must carry an absolute url).
  if (s.setup !== undefined && !filmSurface) validateSetup(s.setup, "setup", errors, warnings, { surface: s.surface === "desktop" ? "desktop" : "browser" });

  // recording check-gate policy (guard/expect defaults are enforced globally)
  if (s.checks !== undefined) {
    const c = s.checks as Record<string, unknown>;
    if (!c || typeof c !== "object" || Array.isArray(c)) errors.push("checks: object");
    else {
      if (c.defaults !== undefined && typeof c.defaults !== "boolean") errors.push("checks.defaults: boolean");
      if (c.require !== undefined && !["off", "warn", "error"].includes(String(c.require))) errors.push("checks.require: off|warn|error");
      if (c.aiFix !== undefined && typeof c.aiFix !== "boolean") errors.push("checks.aiFix: boolean");
      if (c.pauseCapture !== undefined && !["auto", "always", "never"].includes(String(c.pauseCapture))) errors.push("checks.pauseCapture: auto|always|never");
      if (c.maxWaitMs !== undefined) { const n = asInt(c.maxWaitMs); if (n === null || n < 1000 || n > 120000) errors.push("checks.maxWaitMs: 1000..120000"); }
      if (c.onFail !== undefined && !["abort", "ai-fix", "mark", "skip-step"].includes(String(c.onFail))) errors.push("checks.onFail: abort|ai-fix|mark|skip-step");
      if (c.idle !== undefined) {
        const idle = c.idle as Record<string, unknown>;
        if (!idle || typeof idle !== "object" || Array.isArray(idle)) errors.push("checks.idle: object");
        else {
          if (idle.quietMs !== undefined) { const n = asInt(idle.quietMs); if (n === null || n < 0 || n > 10000) errors.push("checks.idle.quietMs: 0..10000"); }
          if (idle.busySelectors !== undefined && (!Array.isArray(idle.busySelectors) || idle.busySelectors.some((x) => typeof x !== "string"))) errors.push("checks.idle.busySelectors: string[]");
          if (idle.network !== undefined && typeof idle.network !== "boolean") errors.push("checks.idle.network: boolean");
        }
      }
    }
  }

  // steps
  const steps = s.steps;
  if (filmSurface) {
    if (!Array.isArray(steps) || steps.length > 0) errors.push("steps: must be an empty array on surface=film (use film.cues for narration)");
  } else if (!Array.isArray(steps) || steps.length === 0) {
    errors.push("steps: non-empty array required");
  } else {
    if (steps.length > STEPS_MAX) errors.push(`steps: more than ${STEPS_MAX} steps`);
    const varsDeclared = (s.vars as Record<string, unknown>) || {};
    let narrated = 0;
    const stepRefs = new Set<string>();
    /** first static index for each id/name, used by dependsOn ordering checks */
    const stepIndexByRef = new Map<string, number>();
    steps.forEach((st, i) => {
      if (!st || typeof st !== "object" || Array.isArray(st)) return;
      const step = st as Record<string, unknown>;
      for (const ref of [step.name, step.id]) {
        const key = typeof ref === "string" ? ref.trim() : "";
        if (key && !stepIndexByRef.has(key)) stepIndexByRef.set(key, i);
      }
    });
    steps.forEach((st, i) => {
      const tag = `steps[${i}]`;
      if (!st || typeof st !== "object" || Array.isArray(st)) { errors.push(`${tag}: object`); return; }
      const step = st as Record<string, unknown>;
      if (typeof step.name === "string" && step.name.trim()) stepRefs.add(step.name.trim());
      if (typeof step.id === "string" && step.id.trim()) stepRefs.add(step.id.trim());
      const action = typeof step.action === "string" ? step.action : "";
      const spec = ACTIONS[action];
      if (!spec) { errors.push(`${tag}.action: unknown "${action}" (known: ${Object.keys(ACTIONS).join(", ")})`); return; }
      // step.guard / step.expect: pre/post gates share one assertion vocabulary
      // (runner/checks.mjs). Explicit items always run; implicit defaults are
      // added by the runner unless the step opts out with checks:"off".
      const surface = s.surface === "desktop" ? "desktop" : "browser";
      if (step.checks !== undefined && step.checks !== "off" && step.checks !== false) {
        errors.push(`${tag}.checks: only "off" (or false) is accepted on a step`);
      }
      validateCheckList(step.guard, `${tag}.guard`, errors, surface);
      validateCheckList(step.expect, `${tag}.expect`, errors, surface);
      for (const f of spec.req) {
        const v = step[f];
        if (v === undefined || v === null || v === "") errors.push(`${tag}: action "${action}" needs "${f}"`);
      }
      if (action === "ai-decide") {
        if (typeof step.output !== "string" || !/^var:[A-Za-z_][A-Za-z0-9_]*$/.test(step.output)) {
          errors.push(`${tag}.output: "var:<name>" required`);
        } else if (!(step.output.slice(4) in varsDeclared)) {
          warnings.push(`${tag}.output "${step.output}": var not declared in vars (will be created at runtime)`);
        }
        if (step.context !== undefined) {
          const ctxArr = Array.isArray(step.context) ? step.context : null;
          if (!ctxArr || ctxArr.some((c) => !["screenshot", "dom", "vars"].includes(String(c)))) errors.push(`${tag}.context: subset of ["screenshot","dom","vars"]`);
        }
        if (step.until !== undefined) {
          // `until` is one assertion or a list of them (all must hold)
          const rawUntil = step.until;
          const untilArr = Array.isArray(rawUntil) ? rawUntil : [rawUntil];
          if (!untilArr.length) errors.push(`${tag}.until: at least one assertion required`);
          for (const [ui, entry] of untilArr.entries()) {
            const u = entry as Record<string, unknown> | undefined;
            const utag = Array.isArray(rawUntil) ? `${tag}.until[${ui}]` : `${tag}.until`;
            if (!u || typeof u !== "object" || Array.isArray(u)) { errors.push(`${utag}: object required`); continue; }
            const desktopUntil = s.surface === "desktop";
            if (desktopUntil) {
              if (u.window !== undefined && (typeof u.window !== "string" || !u.window.trim())) errors.push(`${utag}.window: non-empty window title`);
              if (u.state !== undefined && !["exists", "absent", "focused", "title"].includes(String(u.state))) errors.push(`${utag}.state: exists|absent|focused|title on surface=desktop`);
              if (u.state === "title" && typeof u.text !== "string") errors.push(`${utag}.text: required when state=title`);
              if (!u.window && !u.selector) errors.push(`${utag}: surface=desktop needs until.window (window title)`);
            } else {
              if (typeof u.selector !== "string" || !u.selector.trim()) errors.push(`${utag}.selector: non-empty CSS selector`);
              if (u.state !== undefined && !["visible", "hidden", "attached", "detached", "text"].includes(String(u.state))) errors.push(`${utag}.state: visible|hidden|attached|detached|text`);
              if (u.state === "text" && typeof u.text !== "string") errors.push(`${utag}.text: required when state=text`);
            }
            if (u.timeoutMs !== undefined && (asInt(u.timeoutMs) === null || Number(u.timeoutMs) < 100 || Number(u.timeoutMs) > 10000)) errors.push(`${utag}.timeoutMs: 100..10000`);
            if (u.retries !== undefined && (asInt(u.retries) === null || Number(u.retries) < 0 || Number(u.retries) > 6)) errors.push(`${utag}.retries: 0..6`);
          }
        }
        if (step.schema !== undefined) {
          const sc = step.schema as Record<string, unknown>;
          const stype = sc?.type;
          if (!["string", "object"].includes(String(stype))) errors.push(`${tag}.schema.type: string|object in v1`);
          if (stype === "object" && step.output && !String(step.output).startsWith("var:")) errors.push(`${tag}.schema object requires var: output`);
          if (sc?.enum !== undefined && (!Array.isArray(sc.enum) || !sc.enum.length)) errors.push(`${tag}.schema.enum: non-empty array`);
        }
        if (step.timeout !== undefined && (asInt(step.timeout) === null || (asInt(step.timeout) as number) < 5 || (asInt(step.timeout) as number) > 600)) errors.push(`${tag}.timeout: 5..600 seconds`);
        if (step.onTimeout !== undefined && !["ask-human", "abort"].includes(String(step.onTimeout))) errors.push(`${tag}.onTimeout: ask-human|abort`);
      }
      if (action === "goto" && typeof step.url === "string" && !/\{\{/.test(step.url) && !isHttpUrl(step.url)) errors.push(`${tag}.url: absolute http(s) URL or {{template}}`);
      if (action === "waitFor") {
        const st2 = step.state;
        if (st2 !== undefined && !["visible", "hidden", "attached", "detached"].includes(String(st2))) errors.push(`${tag}.state: visible|hidden|attached|detached`);
      }
      if (action === "scroll") {
        const dy = step.dy === undefined ? 0 : asInt(step.dy);
        const dx = step.dx === undefined ? 0 : asInt(step.dx);
        if (dy === null || dx === null) errors.push(`${tag}.dy/.dx: integers`);
        else if (!dy && !dx) errors.push(`${tag}: at least one of dy/dx (non-zero)`);
      }
      if (action === "wait" && asInt(step.ms) === null) errors.push(`${tag}.ms: integer`);
      if (action === "switch-page") {
        if (step.to !== undefined && !["opener", "popup", "last"].includes(String(step.to))) errors.push(`${tag}.to: opener|popup|last`);
        for (const k of ["urlContains", "titleContains"]) if (step[k] !== undefined && typeof step[k] !== "string") errors.push(`${tag}.${k}: string`);
        if (step.index !== undefined) { const n = asInt(step.index); if (n === null || n < 0) errors.push(`${tag}.index: integer >= 0`); }
        if (step.to === undefined && step.urlContains === undefined && step.titleContains === undefined && step.index === undefined) errors.push(`${tag}: switch-page needs one of to/urlContains/titleContains/index`);
      }
      if (step.followPopup !== undefined && typeof step.followPopup !== "boolean") errors.push(`${tag}.followPopup: boolean`);
      if (step.frame !== undefined && (typeof step.frame !== "string" || !step.frame.trim())) errors.push(`${tag}.frame: non-empty iframe selector`);
      if (s.surface === "desktop" && !action.startsWith("os-") && !action.startsWith("browser-") && action !== "ai-decide" && action !== "wait" && action !== "verify") errors.push(`${tag}.action: surface=desktop requires os-*, browser-*, ai-decide, wait or verify actions (got ${action})`);
      if ((action.startsWith("os-") || action.startsWith("browser-")) && s.surface !== "desktop") errors.push(`${tag}.action: ${action} requires surface=desktop`);
      if (action === "os-launch") {
        if (typeof step.app !== "string" || !step.app.trim()) errors.push(`${tag}.app: non-empty string`);
        if (step.args !== undefined && (!Array.isArray(step.args) || step.args.some((a) => typeof a !== "string"))) errors.push(`${tag}.args: string[]`);
      }
      if (["os-click", "os-dblclick", "os-rightclick"].includes(action)) {
        const at = step.at as Record<string, unknown> | undefined;
        if (!at || typeof at !== "object" || (at.x === undefined && at.px === undefined)) errors.push(`${tag}.at: object with x/y or px`);
      }
      if (action === "os-drag") {
        for (const k of ["from", "to"]) {
          const p = step[k] as Record<string, unknown> | undefined;
          if (!p || typeof p !== "object" || (p.x === undefined && p.px === undefined)) errors.push(`${tag}.${k}: object with x/y or px`);
        }
      }
      if (action === "browser-goto" && typeof step.url === "string" && !/\{\{/.test(step.url) && !isHttpUrl(step.url)) errors.push(`${tag}.url: absolute http(s) URL`);
      if (action === "browser-click") {
        if (step.button !== undefined && !["left", "right", "middle"].includes(String(step.button))) errors.push(`${tag}.button: left|right|middle`);
        if (step.clickCount !== undefined) { const n = asInt(step.clickCount); if (n === null || n < 1 || n > 5) errors.push(`${tag}.clickCount: 1..5`); }
      }
      if (action === "browser-type") {
        if (typeof step.text !== "string") errors.push(`${tag}.text: string`);
        if (step.delayMs !== undefined) { const n = asInt(step.delayMs); if (n === null || n < 0 || n > 500) errors.push(`${tag}.delayMs: 0..500`); }
      }
      if (action === "browser-waitFor" && step.state !== undefined && !["visible", "hidden", "attached", "detached"].includes(String(step.state))) errors.push(`${tag}.state: visible|hidden|attached|detached`);
      if (action === "browser-evaluate" && typeof step.fn !== "string") errors.push(`${tag}.fn: string`);
      if (action === "browser-screenshot" && step.name !== undefined && typeof step.name !== "string") errors.push(`${tag}.name: string`);
      if (action === "os-type") {
        if (typeof step.text !== "string") errors.push(`${tag}.text: string`);
        if (step.ime !== undefined && !["auto", "clipboard"].includes(String(step.ime))) errors.push(`${tag}.ime: auto|clipboard`);
      }
      if (["os-click", "os-dblclick", "os-rightclick", "os-drag", "os-scroll"].includes(action) && step.window !== undefined && typeof step.window !== "string") errors.push(`${tag}.window: string`);
      if (action === "os-key" && (typeof step.key !== "string" || !/^[A-Za-z0-9+_-]+$/.test(step.key))) errors.push(`${tag}.key: xdotool key combination`);
      if (action === "os-wait" && asInt(step.ms) === null) errors.push(`${tag}.ms: integer`);
      if (action === "os-waitFor" && typeof step.title !== "string") errors.push(`${tag}.title: string`);
      if (action === "os-screenshot" && step.name !== undefined && typeof step.name !== "string") errors.push(`${tag}.name: string`);

      for (const f of ["timeoutMs", "delayMs", "ms"] as const) {
        if (step[f] !== undefined && asInt(step[f]) === null) errors.push(`${tag}.${f}: integer`);
      }
      if (step.narration !== undefined) {
        if (typeof step.narration !== "string") errors.push(`${tag}.narration: string`);
        else if (step.narration.length > NARRATION_MAX) errors.push(`${tag}.narration: > ${NARRATION_MAX} chars`);
        else {
          narrated++;
          if (step.narration.trim().length > 160) warnings.push(`${tag}.narration: very long (${step.narration.length} chars) — consider splitting into two steps`);
        }
      }
      for (const key of ["narrationI18n", "textI18n", "promptI18n", "detailI18n"] as const) {
        const map = step[key];
        if (map === undefined) continue;
        if (!map || typeof map !== "object" || Array.isArray(map)) errors.push(`${tag}.${key}: object of BCP-47 → string`);
        else for (const [lang, text] of Object.entries(map as Record<string, unknown>)) {
          if (!isLanguageId(lang)) errors.push(`${tag}.${key}: invalid language key ${JSON.stringify(lang)}`);
          if (typeof text !== "string") errors.push(`${tag}.${key}.${lang}: string`);
          else if (text.length > NARRATION_MAX) errors.push(`${tag}.${key}.${lang}: > ${NARRATION_MAX} chars`);
        }
      }
      if (step.pace !== undefined) {
        const pc = step.pace as Record<string, unknown>;
        if (!pc || typeof pc !== "object") errors.push(`${tag}.pace: object`);
        else for (const f of ["preMs", "postMs"] as const) {
          if (pc[f] !== undefined) {
            const n = asInt(pc[f]);
            if (n === null || n < 0 || n > 10000) errors.push(`${tag}.pace.${f}: 0..10000`);
          }
        }
      }
      if (step.name !== undefined && (typeof step.name !== "string" || !step.name.trim())) errors.push(`${tag}.name: non-empty string`);
      if (step.origin !== undefined && String(step.origin) !== "dynamic") errors.push(`${tag}.origin: dynamic`);
      if (step.executedDuringDemo !== undefined && typeof step.executedDuringDemo !== "boolean") errors.push(`${tag}.executedDuringDemo: boolean`);
      if (step.replay !== undefined && String(step.replay) !== "skip") errors.push(`${tag}.replay: skip`);
      if (step.name !== undefined && typeof step.name === "string" && step.name.length > 80) errors.push(`${tag}.name: max 80 chars`);
      if (step.redact !== undefined) validateRedactRules(step.redact, `${tag}.redact`, errors);
      if (action === "script") {
        const modulePath = String(step.module ?? "").trim();
        if (!modulePath) errors.push(`${tag}.module: project-relative scripts/*.mjs required`);
        else {
          if (/^[a-z][a-z0-9+.-]*:/i.test(modulePath) || modulePath.startsWith("/") || modulePath.startsWith("\\")) errors.push(`${tag}.module: must be relative under scripts/`);
          if (!modulePath.startsWith("scripts/") || modulePath.split("/").some((part) => part === "..")) errors.push(`${tag}.module: path must be scripts/<file>.mjs`);
          if (!/\.mjs$/i.test(modulePath)) errors.push(`${tag}.module: .mjs required`);
        }
        if (step.entry !== undefined && String(step.entry).trim() && (typeof step.entry !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(step.entry))) errors.push(`${tag}.entry: exported function name`);
        if (step.args !== undefined && (!step.args || typeof step.args !== "object" || Array.isArray(step.args))) errors.push(`${tag}.args: object`);
        if (step.timeoutMs !== undefined) {
          const n = asInt(step.timeoutMs);
          if (n === null || n < 1000 || n > 600000) errors.push(`${tag}.timeoutMs: 1000..600000`);
        }
        if (step.check !== undefined && !["run", "skip"].includes(String(step.check))) errors.push(`${tag}.check: run|skip`);
      }
      if (action === "verify") {
        validateVerifyAsserts(step.asserts, `${tag}.asserts`, errors);
        if (step.url !== undefined && (typeof step.url !== "string" || (!/^https?:\/\//i.test(step.url) && !/\{\{/.test(step.url)))) errors.push(`${tag}.url: absolute http(s) URL or {{template}}`);
        if (step.waitUntil !== undefined && !["load", "domcontentloaded", "networkidle"].includes(String(step.waitUntil))) errors.push(`${tag}.waitUntil: load|domcontentloaded|networkidle`);
        if (step.timeoutMs !== undefined) { const n = asInt(step.timeoutMs); if (n === null || n < 1000 || n > 120000) errors.push(`${tag}.timeoutMs: 1000..120000`); }
        if (s.surface === "desktop") {
          // desktop has no live page: the step asserts the hybrid visible browser window
          if (typeof step.url === "string" && /\{\{/.test(step.url)) errors.push(`${tag}.url: {{templates}} are browser-surface only — use an absolute URL on surface=desktop (the desktop runner does not interpolate vars)`);
          else if (step.url === undefined && !s.browser) errors.push(`${tag}: verify on surface=desktop needs scene.browser or an absolute url (assertions target the visible browser window)`);
        }
      }
      if (action === "dynamic") {
        const modulePath = String(step.module ?? "").trim();
        if (!modulePath) errors.push(`${tag}.module: project-relative scripts/*.mjs required`);
        else {
          if (/^[a-z][a-z0-9+.-]*:/i.test(modulePath) || modulePath.startsWith("/") || modulePath.startsWith("\\")) errors.push(`${tag}.module: must be relative under scripts/`);
          if (!modulePath.startsWith("scripts/") || modulePath.split("/").some((part) => part === "..")) errors.push(`${tag}.module: path must be scripts/<file>.mjs`);
          if (!/\.mjs$/i.test(modulePath)) errors.push(`${tag}.module: .mjs required`);
        }
        if (step.entry !== undefined && String(step.entry).trim() && (typeof step.entry !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(step.entry))) errors.push(`${tag}.entry: exported function name`);
        if (step.args !== undefined && (!step.args || typeof step.args !== "object" || Array.isArray(step.args))) errors.push(`${tag}.args: object`);
        if (step.timeoutMs !== undefined) {
          const n = asInt(step.timeoutMs);
          if (n === null || n < 1000 || n > 600000) errors.push(`${tag}.timeoutMs: 1000..600000`);
        }
        if (step.maxSteps !== undefined) {
          const n = asInt(step.maxSteps);
          if (n === null || n < 1 || n > 50) errors.push(`${tag}.maxSteps: 1..50`);
        }
      }
      if (action === "ai-gen-image" || action === "ai-gen-video") {
        const id = String(step.id || "").trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) errors.push(`${tag}.id: slug (letters/digits/._-, max 64) required`);
        if (typeof step.prompt !== "string" || !step.prompt.trim() || step.prompt.length > 2000) errors.push(`${tag}.prompt: 1..2000 characters required`);
        if (step.src !== undefined) {
          const src = String(step.src).trim();
          if (!src) errors.push(`${tag}.src: empty`);
          else if (/^https?:\/\//i.test(src)) { /* remote assets are allowed */ }
          else if (src.startsWith("/") || src.split("/").some((part) => part === "..")) errors.push(`${tag}.src: relative path under assets/ required`);
          else if (!/^assets\//.test(src) || !/\.(png|jpe?g|webp|gif|mp4|webm|mov|m4v)$/i.test(src)) errors.push(`${tag}.src: assets/ image/video path required`);
        }
        if (step.durationMs !== undefined) { const n = asInt(step.durationMs); if (n === null || n < 100 || n > 600000) errors.push(`${tag}.durationMs: 100..600000`); }
        if (step.count !== undefined) { const n = asInt(step.count); if (n === null || n < 1 || n > 8) errors.push(`${tag}.count: 1..8`); }
        if (step.pick !== undefined && !/^(auto|c[1-8])$/i.test(String(step.pick))) errors.push(`${tag}.pick: auto|c1..c8`);
        if (step.seed !== undefined && (!Number.isFinite(Number(step.seed)) || Number(step.seed) < 0)) errors.push(`${tag}.seed: non-negative number`);
        if (step.refs !== undefined) {
          if (!Array.isArray(step.refs)) errors.push(`${tag}.refs: array`);
          else step.refs.forEach((r, j) => { if (!r || typeof r !== "object" || !String((r as any).from || "").trim()) errors.push(`${tag}.refs[${j}].from: required`); });
        }
        if (action === "ai-gen-video") {
          if (step.fps !== undefined) { const n = asInt(step.fps); if (n === null || n < 8 || n > 30) errors.push(`${tag}.fps: 8..30`); }
          if (step.audio !== undefined && !["mute", "keep"].includes(String(step.audio))) errors.push(`${tag}.audio: mute|keep`);
        }
      }
      if (action === "include") {
        const project = String(step.project ?? "").trim();
        if (!project) errors.push(`${tag}.project: non-empty project id required`);
        else if (project.startsWith("/") || project.split(/[\\/]/).some((p) => p === "..")) errors.push(`${tag}.project: relative project id (no absolute path, no ..)`);
        if (step.run !== undefined && !/^(latest|\d{8}-\d{6}-[a-z0-9]{4})$/.test(String(step.run))) errors.push(`${tag}.run: "latest" or a run id`);
        if (step.record !== undefined && typeof step.record !== "boolean") errors.push(`${tag}.record: boolean`);
        if (step.subtitles !== undefined && !["auto", "always", "none"].includes(String(step.subtitles))) errors.push(`${tag}.subtitles: auto|always|none`);
        if (step.audioVolume !== undefined) { const n = asNum(step.audioVolume); if (n === null || n < 0 || n > 1) errors.push(`${tag}.audioVolume: 0..1`); }
      }
      if (action === "media") {
        if (!["image", "audio", "video"].includes(String(step.kind))) errors.push(`${tag}.kind: image|audio|video`);
        const src = String(step.src ?? "").trim();
        if (!src) errors.push(`${tag}.src: image path under assets/ or http(s) URL required`);
        else if (!/^https?:\/\//i.test(src)) {
          if (src.startsWith("/") || src.startsWith("\\") || src.split("/").some((p) => p === "..")) errors.push(`${tag}.src: local image must stay under assets/`);
          if (step.kind === "image" && !/\.(png|jpe?g|webp|gif)$/i.test(src)) errors.push(`${tag}.src: supported image extension required`);
          if (step.kind === "audio" && !/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(src)) errors.push(`${tag}.src: supported audio extension required`);
          if (step.kind === "video" && !/\.(mp4|webm|mov|m4v)$/i.test(src)) errors.push(`${tag}.src: supported video extension required`);
        }
        if (step.durationMs === undefined) errors.push(`${tag}.durationMs: required for image/audio`);
        else {
          const n = asInt(step.durationMs);
          if (n === null || n < 100 || n > 600000) errors.push(`${tag}.durationMs: 100..600000`);
        }
        if (step.fit !== undefined && !["contain", "cover"].includes(String(step.fit))) errors.push(`${tag}.fit: contain|cover`);
        if (step.background !== undefined && !isHexColor(step.background)) errors.push(`${tag}.background: hex color`);
        if (step.audioVolume !== undefined) { const n = asNum(step.audioVolume); if (n === null || n < 0 || n > 1) errors.push(`${tag}.audioVolume: 0..1`); }
        if (step.trimStartMs !== undefined) { const n = asInt(step.trimStartMs); if (n === null || n < 0 || n > 600000) errors.push(`${tag}.trimStartMs: 0..600000`); }
        if (step.loop !== undefined && typeof step.loop !== "boolean") errors.push(`${tag}.loop: boolean`);
        if (step.capture !== undefined && typeof step.capture !== "boolean") errors.push(`${tag}.capture: boolean`);
        if (step.capture === true && step.action !== "media") errors.push(`${tag}.capture: only media action`);
        if (step.poster !== undefined) {
          if (typeof step.poster !== "string" || !step.poster.trim()) errors.push(`${tag}.poster: non-empty path or URL`);
          else if (String(step.kind || "image") !== "audio") errors.push(`${tag}.poster: only media kind audio`);
          else if (!/^https?:\/\//i.test(step.poster) && (step.poster.startsWith("/") || step.poster.split("/").some((p) => p === ".."))) errors.push(`${tag}.poster: relative path under assets/`);
          else if (!/^https?:\/\//i.test(step.poster) && !/\.(png|jpe?g|webp|gif)$/i.test(step.poster)) errors.push(`${tag}.poster: image path required`);
        }
        if (step.subtitle !== undefined) {
          const sub = step.subtitle as Record<string, unknown>;
          if (!sub || typeof sub !== "object" || Array.isArray(sub)) errors.push(`${tag}.subtitle: object`);
          else {
            if (sub.text !== undefined && typeof sub.text !== "string") errors.push(`${tag}.subtitle.text: string`);
            if (sub.src !== undefined) {
              if (typeof sub.src !== "string" || !/\.(srt|vtt)$/i.test(sub.src)) errors.push(`${tag}.subtitle.src: .srt/.vtt path required`);
              else if (sub.src.startsWith("/") || sub.src.split("/").some((p) => p === "..")) errors.push(`${tag}.subtitle.src: relative path under assets/`);
            }
            if (sub.offsetMs !== undefined) { const n = asInt(sub.offsetMs); if (n === null || n < 0 || n > 600000) errors.push(`${tag}.subtitle.offsetMs: 0..600000`); }
            if (sub.mode !== undefined && !["explicit", "asr", "tts", "off"].includes(String(sub.mode))) errors.push(`${tag}.subtitle.mode: explicit|asr|tts|off`);
            if (sub.asrEngine !== undefined && !["mock", "local", "cloud"].includes(String(sub.asrEngine))) errors.push(`${tag}.subtitle.asrEngine: mock|local|cloud`);
            if (sub.alignAi !== undefined && typeof sub.alignAi !== "boolean") errors.push(`${tag}.subtitle.alignAi: boolean`);
            if (sub.hotwords !== undefined && typeof sub.hotwords !== "string") errors.push(`${tag}.subtitle.hotwords: string`);
            if (sub.position !== undefined && !["top", "bottom"].includes(String(sub.position))) errors.push(`${tag}.subtitle.position: top|bottom`);
            if (sub.language !== undefined && typeof sub.language !== "string") errors.push(`${tag}.subtitle.language: string`);
            if (sub.segments !== undefined) {
              if (!Array.isArray(sub.segments)) errors.push(`${tag}.subtitle.segments: array`);
              else {
                let prev = -1;
                (sub.segments as Record<string, unknown>[]).forEach((sg, j) => {
                  if (!sg || typeof sg !== "object" || Array.isArray(sg)) { errors.push(`${tag}.subtitle.segments[${j}]: object`); return; }
                  const text = String(sg.text || "").trim();
                  const s0 = asInt(sg.startMs); const e0 = asInt(sg.endMs);
                  if (!text) errors.push(`${tag}.subtitle.segments[${j}].text: non-empty string`);
                  if (s0 === null || e0 === null || s0 < 0 || e0 <= s0) errors.push(`${tag}.subtitle.segments[${j}]: 0 <= startMs < endMs`);
                  else {
                    if (s0 < prev) errors.push(`${tag}.subtitle.segments[${j}]: overlapping or out of order`);
                    prev = e0;
                  }
                  if (sg.source !== undefined && !["explicit", "asr", "tts"].includes(String(sg.source))) errors.push(`${tag}.subtitle.segments[${j}].source: explicit|asr|tts`);
                  if (sg.textI18n !== undefined) {
                    if (!sg.textI18n || typeof sg.textI18n !== "object" || Array.isArray(sg.textI18n)) errors.push(`${tag}.subtitle.segments[${j}].textI18n: object`);
                    else for (const [lang, val] of Object.entries(sg.textI18n as Record<string, unknown>)) {
                      if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang)) errors.push(`${tag}.subtitle.segments[${j}].textI18n: BCP-47 keys`);
                      if (typeof val !== "string") errors.push(`${tag}.subtitle.segments[${j}].textI18n.${lang}: string`);
                    }
                  }
                });
              }
            }
            for (const k of ["maxCharsPerLine", "maxLines", "minDurationMs", "maxDurationMs"] as const) {
              if (sub[k] !== undefined) { const n = asInt(sub[k]); if (n === null || n < 1) errors.push(`${tag}.subtitle.${k}: positive integer`); }
            }
            if (sub.text === undefined && sub.src === undefined && sub.segments === undefined) warnings.push(`${tag}.subtitle: text/src/segments required when set`);
          }
        }
      }
      if (step.voice !== undefined && typeof step.voice !== "string") errors.push(`${tag}.voice: string`);
      if (step.model !== undefined && typeof step.model !== "string") errors.push(`${tag}.model: string`);
      if (step.pronounce !== undefined) {
        const pv = step.pronounce as Record<string, unknown>;
        if (typeof pv !== "object" || !pv) errors.push(`${tag}.pronounce: object`);
        else if (pv.rules !== undefined) {
          if (!Array.isArray(pv.rules)) errors.push(`${tag}.pronounce.rules: array`);
          else {
            const rv = validateRules(pv.rules as PolyphoneRule[]);
            errors.push(...rv.errors.map((e) => `${tag}.pronounce.${e}`));
            warnings.push(...rv.warnings.map((w) => `${tag}.pronounce.${w}`));
          }
        }
      }
      if (action === "user-confirm") {
        const kind = String(step.kind || "confirm");
        if (!(INTERACTION_KINDS as readonly string[]).includes(kind)) errors.push(`${tag}.kind: confirm|choose|input`);
        if (typeof step.prompt !== "string" || !String(step.prompt).trim()) errors.push(`${tag}.prompt: non-empty string`);
        if (step.detail !== undefined && typeof step.detail !== "string") errors.push(`${tag}.detail: string`);
        if (kind === "choose") {
          if (!Array.isArray(step.options) || step.options.length < 1 || step.options.length > 8 || step.options.some((o) => typeof o !== "string" || !o.trim())) {
            errors.push(`${tag}.options: 1..8 non-empty strings required for kind=choose`);
          }
        } else if (step.options !== undefined) warnings.push(`${tag}.options only applies to kind=choose`);
        if (step.output !== undefined && (typeof step.output !== "string" || !/^var:[A-Za-z_][A-Za-z0-9_]*$/.test(step.output))) errors.push(`${tag}.output: "var:<name>"`);
        if ((kind === "choose" || kind === "input") && !step.output) warnings.push(`${tag}.output: choose/input results are not stored (add "var:name")`);
        if (step.timeout !== undefined) {
          const n = asInt(step.timeout);
          if (n === null || n < 0 || n > 3600) errors.push(`${tag}.timeout: 0..3600 seconds (0 = no timeout)`);
        }
        if (step.onTimeout !== undefined && !["abort", "continue"].includes(String(step.onTimeout))) errors.push(`${tag}.onTimeout: abort|continue`);
        if (step.onCancel !== undefined && !["abort", "continue"].includes(String(step.onCancel))) errors.push(`${tag}.onCancel: abort|continue`);
        if (step.pauseCapture !== undefined && typeof step.pauseCapture !== "boolean") errors.push(`${tag}.pauseCapture: boolean`);
        if (step.showInPage !== undefined && typeof step.showInPage !== "boolean") errors.push(`${tag}.showInPage: boolean`);
      }
      if (step.overlay !== undefined) validateOverlay(step.overlay, `${tag}.overlay`, overlays, errors, warnings);
      if (step.fx !== undefined) {
        if (!Array.isArray(step.fx)) errors.push(`${tag}.fx: array of effect objects`);
        else step.fx.forEach((f, j) => validateFx(f, `${tag}.fx[${j}]`, errors, warnings));
      }
      if (step.camera !== undefined) validateCamera(step.camera, `${tag}.camera`, errors);
      if (step.annotate !== undefined) {
        const ann = normalizeAnnotate(step.annotate);
        for (const e of ann.errors) errors.push(`${tag}.annotate: ${e}`);
        for (const w of ann.warnings) warnings.push(`${tag}.annotate: ${w}`);
        if (action === "media") warnings.push(`${tag}.annotate: ignored on media steps`);
        if (action.startsWith("os-") && ann.config.marks.some((m) => m.selector)) {
          warnings.push(`${tag}.annotate: selector needs a DOM; use rect/at on desktop (os-*) steps`);
        }
        if (ann.config.surface === "widget") {
          if (String(s.surface || "") !== "desktop") warnings.push(`${tag}.annotate.surface "widget" needs the desktop surface; browser steps use in-page marks`);
          if (ann.config.marks.some((m) => m.selector)) warnings.push(`${tag}.annotate.surface "widget": selector needs a DOM; use rect/at`);
        }
        if (String(s.surface || "") === "desktop" && action.startsWith("browser-")) {
          warnings.push(`${tag}.annotate: browser-* steps on the desktop surface do not render annotations (use an os-* step or the browser surface)`);
        }
        if (ann.config.from && action !== "ai-decide") {
          // The var may be produced by an earlier ai-decide step; only hint when it is not declared.
          const name = String(ann.config.from).slice(4);
          if (!(name in varsDeclared)) warnings.push(`${tag}.annotate.from "${name}": var not declared in vars (must be filled by an earlier ai-decide)`);
        }
      }
      if (action === "inspect") {
        if (!Array.isArray(step.selectors) || step.selectors.length < 1 || step.selectors.length > 20 || step.selectors.some((sel) => typeof sel !== "string" || !sel.trim())) {
          errors.push(`${tag}.selectors: 1..20 non-empty strings`);
        }
        if (step.all !== undefined && typeof step.all !== "boolean") errors.push(`${tag}.all: boolean`);
        if (step.name !== undefined && (typeof step.name !== "string" || step.name.length > 80)) errors.push(`${tag}.name: string <=80`);
      }
      if (step.playbackSpeed !== undefined) {
        const n = asNum(step.playbackSpeed);
        if (n === null || n < 0.25 || n > 4) errors.push(`${tag}.playbackSpeed: 0.25..4`);
      }
      if (step.when !== undefined) {
        const w = String(step.when);
        // v1 grammar: vars.<name> with optional nested path (vars.result.win).
        // The runner resolves dotted paths (lookupPath); the validator must not be stricter.
        const m = /^!?vars\.[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.exec(w);
        if (!m) errors.push(`${tag}.when: only "vars.<name>[.<path>]" or "!vars.<name>[.<path>]" in v1`);
        else {
          const root = w.replace(/^!/, "").slice("vars.".length).split(".")[0];
          if (!w.startsWith("!") && !(root in varsDeclared)) {
            warnings.push(`${tag}.when "${w}": var not declared in vars (step always skipped)`);
          }
        }
      }
      if (step.dependsOn !== undefined) {
        if (!Array.isArray(step.dependsOn)) errors.push(`${tag}.dependsOn: array of step ids/names`);
        else {
          const seen = new Set<string>();
          for (const raw of step.dependsOn) {
            if (typeof raw !== "string" || !raw.trim()) { errors.push(`${tag}.dependsOn: non-empty strings`); continue; }
            const dep = raw.trim();
            if (dep === String(step.id || "").trim() || dep === String(step.name || "").trim()) {
              errors.push(`${tag}.dependsOn: self-reference "${dep}"`);
              continue;
            }
            if (seen.has(dep)) { errors.push(`${tag}.dependsOn: duplicate "${dep}"`); continue; }
            seen.add(dep);
            const depIndex = stepIndexByRef.get(dep);
            if (depIndex === undefined) errors.push(`${tag}.dependsOn: unknown step "${dep}"`);
            else if (depIndex >= i) errors.push(`${tag}.dependsOn: "${dep}" must be an earlier step (forward dependencies are not supported)`);
          }
        }
      }
      // unknown fields (catches typos like selctor)
      const known = new Set([...STEP_COMMON, ...spec.req, ...spec.opt]);
      for (const k of Object.keys(step)) {
        if (!known.has(k)) warnings.push(`${tag}: unknown field "${k}" for action "${action}" (typo?)`);
      }
    });
    if (narrated === 0) warnings.push("steps: no narration — the final video will be silent (no TTS, no subtitles)");
    // global check policy: every gated action needs an explicit or implicit guard/expect.
    const sceneSurface: "browser" | "desktop" = s.surface === "desktop" ? "desktop" : "browser";
    const checksCfg = normalizeChecksConfig(s.checks);
    if (checksCfg.require !== "off" && opts?.checksMode !== "off") {
      const report = checksCfg.require === "error" ? errors : warnings;
      (steps as Record<string, unknown>[]).forEach((step, i) => {
        const action = String(step?.action || "");
        if (CHECK_EXEMPT_ACTIONS.has(action) || action.startsWith("browser-")) return;
        // launch/focus without a window title has nothing to assert against yet;
        // coordinate input without a target window has no window state to gate.
        if ((action === "os-launch" || action === "os-focus") && !String(step.title || step.waitForWindow || step.class || "")) return;
        if (DESKTOP_INPUT_ACTIONS.has(action) && !String(step.window || "")) return;
        if (stepHasEffectiveChecks(step, sceneSurface, checksCfg)) return;
        report.push(`steps[${i}]: no guard/expect and no implicit check for action "${action}" (add guard/expect, set checks:"off", or scene.checks.require:"off")`);
      });
    }
    // ai-gen refs: require known upstream ids (or a static asset), reject self/cycles.
    const genById = new Map<string, number>();
    (s.steps as Record<string, unknown>[]).forEach((step, i) => {
      if (step?.action !== "ai-gen-image" && step?.action !== "ai-gen-video") return;
      const id = String(step.id || "").trim();
      if (!id) return;
      if (genById.has(id)) errors.push(`steps[${i}].id: duplicate ai-gen id "${id}"`);
      else genById.set(id, i);
    });
    const genRefs = new Map<number, string[]>();
    (s.steps as Record<string, unknown>[]).forEach((step, i) => {
      if (!Array.isArray(step.refs)) return;
      const froms: string[] = [];
      for (const raw of step.refs) {
        const from = String((raw as Record<string, unknown>)?.from || "").trim();
        if (!from) continue;
        if (from === String(step.id || "")) { errors.push(`steps[${i}].refs: self-reference "${from}"`); continue; }
        if (genById.has(from)) froms.push(from);
        else if (!/^assets\//.test(from) && !/^https?:\/\//i.test(from)) errors.push(`steps[${i}].refs: unknown ai-gen id or static asset "${from}"`);
      }
      if (froms.length) genRefs.set(i, froms);
    });
    const visiting = new Set<number>();
    const visited = new Set<number>();
    const visit = (i: number): void => {
      if (visited.has(i)) return;
      if (visiting.has(i)) { errors.push(`steps[${i}].refs: dependency cycle`); return; }
      visiting.add(i);
      for (const from of genRefs.get(i) || []) visit(genById.get(from) as number);
      visiting.delete(i); visited.add(i);
    };
    for (const i of genRefs.keys()) visit(i);

    if (Array.isArray(s.redact)) {
      s.redact.forEach((raw, i) => {
        const r = raw as Record<string, unknown>;
        if (!Array.isArray(r.steps)) return;
        const missing = r.steps.filter((n) => typeof n === "string" && !stepRefs.has(n));
        if (missing.length) warnings.push(`redact[${i}].steps: no matching step name/id for ${missing.map((n) => JSON.stringify(n)).join(", ")}`);
      });
    }
    const baseLang = String(s.baseLanguage || DEFAULT_BASE_LANGUAGE);
    const activeLang = String(s.language || baseLang);
    if (activeLang !== baseLang) {
      const missing = (s.steps as Record<string, unknown>[]).filter((step) => typeof step.narration === "string" && !(step.narrationI18n as Record<string, string> | undefined)?.[activeLang]).length;
      if (missing) warnings.push(`language ${activeLang}: ${missing} narration step(s) missing translation — falling back to ${baseLang}`);
    }
  }

  // onError / heal
  if (s.onError !== undefined && !["abort", "skip", "ai-fix"].includes(String(s.onError))) errors.push(`onError: abort|skip|ai-fix (got ${JSON.stringify(s.onError)})`);
  if (s.heal !== undefined) {
    const v = s.heal as Record<string, unknown>;
    if (typeof v !== "object" || !v) errors.push("heal: object");
    else {
      if (v.maxFixes !== undefined && (asInt(v.maxFixes) === null || (asInt(v.maxFixes) as number) < 0)) errors.push("heal.maxFixes: non-negative integer");
      if (v.resumeMode !== undefined && !["restart", "resume"].includes(String(v.resumeMode))) errors.push("heal.resumeMode: restart|resume");
    }
  }

  if (errors.length) return { ok: false, scene: null, errors, warnings };
  return { ok: true, scene: s as unknown as DemoScene, errors, warnings };
}

// ── expression helpers (templates + when) ────────────────────────────────────

/** Resolve a dotted path against a scope object ("target.url", "vars.appName"). */
export function lookupPath(path: string, scope: Record<string, unknown>): unknown {
  let cur: unknown = scope;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export interface InterpResult { text: string; missing: string[] }

/** Replace {{dotted.path}} placeholders from the scene scope. Missing vars are reported. */
export function interpolate(tpl: string, scope: Record<string, unknown>): InterpResult {
  const missing: string[] = [];
  const text = String(tpl).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}/g, (_m, path: string) => {
    const v = lookupPath(path, scope);
    if (v === undefined || v === null || v === "") { missing.push(path); return ""; }
    return String(v);
  });
  return { text, missing };
}

/** Evaluate a v1 `when` expression: "vars.x" (truthy) or "!vars.x". Empty = true. */
export function evalWhen(expr: string | undefined, vars: Record<string, unknown> | undefined): boolean {
  const e = String(expr ?? "").trim();
  if (!e) return true;
  const neg = e.startsWith("!");
  const path = neg ? e.slice(1).trim() : e;
  const v = lookupPath(path, { vars: vars ?? {} });
  return neg ? !v : !!v;
}

/** Starter scene template for new projects (safe read-only target). */
export function defaultScene(name: string, pacing?: ScenePacing, language: string = DEFAULT_BASE_LANGUAGE): DemoScene {
  const active = normalizeLanguage(language, DEFAULT_BASE_LANGUAGE);
  return {
    aitiFormat: SCENE_FORMAT,
    name,
    baseLanguage: DEFAULT_BASE_LANGUAGE,
    language: active,
    target: {
      url: "https://example.com/",
      // CDP screencast throughput scales with surface pixels: 1x sustains ~60fps at
      // 720p while 2x (2560x1440) drops to ~13fps. Opt into 2 only for static/zoom shots.
      viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
      browser: "chromium",
      headless: true,
    },
    capture: { mode: "jpeg-stitch", fps: 30, quality: 82 },
    pacing: pacingValues(pacing),
    tts: { ...DEFAULT_TTS, voice: defaultVoiceForLanguage(active), lang: active },
    cursor: { mode: "continuous", color: "#3b82f6", radius: 20, pulse: true, clickRipple: true, opacity: 0.5 },
    overlays: { theme: "auto", autoBackground: true, defaultPlacement: "bottom-center" },
    subtitle: { style: "bottom-bar", lang: active },
    output: { format: "mp4", crf: 21, preset: "medium", gpu: true, chapters: true },
    vars: {},
    steps: [
      { action: "goto", url: "{{target.url}}", narration: "打开目标页面", narrationI18n: { "en-US": "Open the target page" } },
      { action: "waitFor", selector: "h1", narration: "等待页面加载完成", narrationI18n: { "en-US": "Wait for the page to load" } },
      { action: "highlight", selector: "h1", ms: 1500, narration: "这是页面的主标题", narrationI18n: { "en-US": "This is the page headline" } },
      { action: "wait", ms: 700, narration: "演示到这里结束", narrationI18n: { "en-US": "That is the end of the demo" } },
      { action: "screenshot", name: "final" },
    ],
    onError: "abort",
    heal: { maxFixes: 3, resumeMode: "restart" },
  };
}
