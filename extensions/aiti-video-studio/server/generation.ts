/**
 * Generative media P0a — deterministic mock materialization.
 *
 * AI generation is an authoring-time concern. This module turns `ai-gen-image` /
 * `ai-gen-video` steps into normal `media` steps before the deterministic record
 * pipeline starts. P0a uses a local ffmpeg color card (no network, no keys); the
 * provider/candidate wall from the full plan comes later.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveBin } from "./tools.ts";
import { resolveVaultSecret } from "./vault.ts";
import { transcribeAudio, type AsrResult } from "./asr.ts";
import { alignSubtitlesWithAi, type InvokeAI } from "./subtitle-align.ts";
import type { DemoScene, SceneStep } from "./scene.ts";
import { findRegistryModel, listRegistryModels, type ResolvedGeneration } from "./generation-registry.ts";

/**
 * Host image-generation bridge (pi-web `ctx.core.generateImages` + listImageModels).
 *
 * pi already models image generation models (`openrouter-images` ships built in),
 * and pi-web now exposes them to extensions. Registering the host API here lets a
 * scene name one of those models directly (`generation.model:
 * "openrouter/openai/gpt-image-1"`) with no Video Studio registry entry and no
 * separate key: credentials come from the host's own auth for that provider.
 */
export interface CoreImageApi {
  listImageModels?(): Promise<Array<{ provider: string; id: string; name?: string; output: string[]; available: boolean }>>;
  generateImages?(input: {
    provider?: string; modelId?: string; prompt?: string;
    images?: Array<{ mimeType: string; data: string }>;
    n?: number; size?: string; seed?: number; apiKey?: string; timeoutMs?: number; caller?: string;
  }): Promise<{ ok: boolean; provider: string; model: string; images: Array<{ mimeType: string; data: string }>; texts: string[]; error?: string }>;
}

let coreImageApi: CoreImageApi | null = null;
/** Set once from the extension startup (absent on hosts without the capability). */
export function setCoreImageApi(api: CoreImageApi | null | undefined): void {
  coreImageApi = api && typeof api.generateImages === "function" ? api : null;
}

/** True when the host can generate images itself. */
export function coreImageAvailable(): boolean {
  return coreImageApi !== null;
}

/** Host image models (pi built-in catalog + providers other extensions registered). */
export async function listCoreImageModels(): Promise<Array<{ ref: string; provider: string; modelId: string; name?: string; output: string[]; available: boolean }>> {
  if (!coreImageApi?.listImageModels) return [];
  try {
    const rows = await coreImageApi.listImageModels();
    return rows.map((m) => ({
      ref: `${m.provider}/${m.id}`,
      provider: m.provider,
      modelId: m.id,
      ...(m.name ? { name: m.name } : {}),
      output: m.output,
      available: m.available,
    }));
  } catch {
    return [];
  }
}

function dimensions(scene: DemoScene, size?: unknown): { width: number; height: number } {
  const vp = scene.target?.viewport || { width: 1280, height: 720 };
  const baseW = Math.max(64, Math.round(Number(vp.width) || 1280));
  const baseH = Math.max(64, Math.round(Number(vp.height) || 720));
  const raw = String(size || "").trim();
  const m = /^(\d+)x(\d+)$/i.exec(raw);
  if (m) return { width: Math.max(64, Math.min(4096, Number(m[1]))), height: Math.max(64, Math.min(4096, Number(m[2]))) };
  if (raw === "16:9") return { width: 1280, height: 720 };
  if (raw === "9:16") return { width: 720, height: 1280 };
  if (raw === "1:1") return { width: 900, height: 900 };
  return { width: baseW, height: baseH };
}

function colorFor(step: SceneStep): string {
  const h = createHash("sha256").update(String(step.prompt || "") + String(step.seed || "")).digest("hex");
  return h.slice(0, 6);
}

function localSrc(src: string): boolean {
  return !/^https?:\/\//i.test(src) && src.startsWith("assets/") && !src.split("/").some((p) => p === "..");
}

function fingerprintOf(step: SceneStep, kind: string, count: number, refs: Array<{ from: string; file?: string }>, provider: string): string {
  return createHash("sha256").update(JSON.stringify({
    prompt: step.prompt || "", seed: step.seed ?? null, size: step.size || "", count, kind, provider,
    refs: refs.map((r) => ({ from: r.from, file: r.file || "" })),
  })).digest("hex").slice(0, 16);
}

/** OpenAI-compatible image generation (authoring-time only). */
async function generateOpenAIImages(scene: DemoScene, step: SceneStep, count: number, width: number, height: number, dir: string, id: string, projectDir: string): Promise<string[]> {
  const cfg = scene.generation || {};
  const base = String(cfg.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const endpoint = /\/images\/generations$/.test(base) ? base : `${base}/images/generations`;
  const key = cfg.apiKeyVault
    ? await resolveVaultSecret(cfg.apiKeyVault, { cwd: projectDir })
    : process.env[String(cfg.apiKeyEnv || "OPENAI_API_KEY")] || "";
  if (!key) throw new Error(cfg.apiKeyVault ? `generation provider openai could not read vault alias "${cfg.apiKeyVault}"` : `generation provider openai needs ${String(cfg.apiKeyEnv || "OPENAI_API_KEY")}`);
  const aspect = width / Math.max(1, height);
  const size = Math.abs(aspect - 1) < 0.1 ? "1024x1024" : aspect > 1 ? "1536x1024" : "1024x1536";
  const timeout = Math.max(1000, Math.min(600000, Number(cfg.timeoutMs) || 120000));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: cfg.model || "gpt-image-1", prompt: String(step.prompt || ""), n: count, size, response_format: "b64_json", output_format: "png" }),
      signal: ac.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`image provider HTTP ${res.status}: ${text.slice(0, 300)}`);
    let data: any;
    try { data = JSON.parse(text); } catch { throw new Error("image provider returned non-JSON"); }
    const rows = Array.isArray(data?.data) ? data.data : [];
    const files: string[] = [];
    for (let i = 0; i < rows.length && i < count; i++) {
      const b64 = String(rows[i]?.b64_json || "");
      if (!b64) throw new Error("image provider response missing b64_json");
      const rel = `assets/gen/${id}/c${i + 1}.png`;
      writeFileSync(join(dir, `c${i + 1}.png`), Buffer.from(b64, "base64"));
      files.push(rel);
    }
    if (!files.length) throw new Error("image provider returned no images");
    return files;
  } finally { clearTimeout(timer); }
}

/** Zhipu BigModel image generation (cogview-3-flash); returns temp URL candidates. */
async function generateZhipuImages(scene: DemoScene, step: SceneStep, count: number, dir: string, id: string, projectDir: string): Promise<string[]> {
  const cfg = scene.generation || {};
  const base = String(cfg.baseUrl || "https://open.bigmodel.cn/api/paas/v4").replace(/\/+$/, "");
  const endpoint = /\/images\/generations$/.test(base) ? base : `${base}/images/generations`;
  const key = cfg.apiKeyVault
    ? await resolveVaultSecret(cfg.apiKeyVault, { cwd: projectDir })
    : process.env[String(cfg.apiKeyEnv || "ZHIPU_API_KEY")] || "";
  if (!key) throw new Error(cfg.apiKeyVault ? `generation provider zhipu could not read vault alias "${cfg.apiKeyVault}"` : `generation provider zhipu needs ${String(cfg.apiKeyEnv || "ZHIPU_API_KEY")}`);
  const size = /^\d+x\d+$/.test(String(step.size || "")) ? String(step.size) : "1024x1024";
  const timeout = Math.max(1000, Math.min(600000, Number(cfg.timeoutMs) || 120000));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: cfg.model || "cogview-3-flash", prompt: String(step.prompt || ""), size, watermark_enabled: false }),
      signal: ac.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`zhipu image HTTP ${res.status}: ${text.slice(0, 300)}`);
    let data: any;
    try { data = JSON.parse(text); } catch { throw new Error("zhipu image returned non-JSON"); }
    const rows = Array.isArray(data?.data) ? data.data : [];
    const files: string[] = [];
    for (let i = 0; i < rows.length && i < count; i++) {
      const url = String(rows[i]?.url || "");
      const b64 = String(rows[i]?.b64_json || "");
      let buf: Buffer;
      if (url) {
        const ac2 = new AbortController();
        const t2 = setTimeout(() => ac2.abort(), timeout);
        try {
          const img = await fetch(url, { signal: ac2.signal });
          if (!img.ok) throw new Error(`zhipu image download HTTP ${img.status}`);
          buf = Buffer.from(await img.arrayBuffer());
        } finally { clearTimeout(t2); }
      } else if (b64) buf = Buffer.from(b64, "base64");
      else throw new Error("zhipu image response missing url/b64_json");
      const rel = `assets/gen/${id}/c${i + 1}.jpg`;
      writeFileSync(join(dir, `c${i + 1}.jpg`), buf);
      files.push(rel);
    }
    if (!files.length) throw new Error("zhipu image returned no images");
    return files;
  } finally { clearTimeout(timer); }
}

/** Anonymous Pollinations image endpoint (no key; best-effort fallback). */
async function generatePollinationsImages(scene: DemoScene, step: SceneStep, count: number, width: number, height: number, dir: string, id: string): Promise<string[]> {
  const cfg = scene.generation || {};
  const base = String(cfg.baseUrl || "https://image.pollinations.ai/prompt").replace(/\/+$/, "");
  const timeout = Math.max(1000, Math.min(600000, Number(cfg.timeoutMs) || 120000));
  const files: string[] = [];
  for (let i = 0; i < count; i++) {
    const seed = String(Number(step.seed || 0) + i);
    const url = `${base}/${encodeURIComponent(String(step.prompt || ""))}?width=${width}&height=${height}&model=flux&seed=${encodeURIComponent(seed)}&nologo=true`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const res = await fetch(url, { signal: ac.signal });
      if (!res.ok) throw new Error(`pollinations HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 20) throw new Error("pollinations returned an empty image");
      const rel = `assets/gen/${id}/c${i + 1}.jpg`;
      writeFileSync(join(dir, `c${i + 1}.jpg`), buf);
      files.push(rel);
    } finally { clearTimeout(timer); }
  }
  if (!files.length) throw new Error("pollinations returned no images");
  return files;
}

/** Resolve a provider key from vault or env; never log the value. */
async function providerKey(scene: DemoScene, projectDir: string, envName: string): Promise<string> {
  const cfg = scene.generation || {};
  const key = cfg.apiKeyVault
    ? await resolveVaultSecret(cfg.apiKeyVault, { cwd: projectDir })
    : process.env[envName] || "";
  if (!key) throw new Error(cfg.apiKeyVault ? `could not read vault alias "${cfg.apiKeyVault}"` : `provider needs ${envName}`);
  return key;
}

function videoUrl(value: unknown): string {
  if (typeof value === "string" && /^https?:\/\//i.test(value)) return value;
  if (Array.isArray(value)) {
    for (const v of value) { const u = videoUrl(v); if (u) return u; }
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    for (const k of ["url", "video_url", "file_url", "download_url", "videoUrl"]) if (typeof o[k] === "string" && /^https?:\/\//i.test(o[k] as string)) return o[k] as string;
    for (const v of Object.values(o)) { const u = videoUrl(v); if (u) return u; }
  }
  return "";
}

/** Submit a Zhipu cogvideox-flash task. No polling; callers query explicitly. */
export async function submitZhipuVideo(
  scene: DemoScene,
  step: SceneStep,
  projectDir: string,
  opts: { configDir?: string } = {},
): Promise<Record<string, unknown>> {
  // The registry may supply baseUrl / credential alias; merge before reading.
  const resolved = resolveGenerationRuntime(scene, step, opts.configDir || "", "video");
  scene = applyResolved(scene, resolved);
  const cfg = scene.generation || {};
  const base = String(cfg.baseUrl || "https://open.bigmodel.cn/api/paas/v4").replace(/\/+$/, "");
  const endpoint = /\/videos\/generations$/.test(base) ? base : `${base}/videos/generations`;
  const key = await providerKey(scene, projectDir, String(cfg.apiKeyEnv || "ZHIPU_API_KEY"));
  const timeout = Math.max(1000, Math.min(600000, Number(cfg.timeoutMs) || 120000));
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: cfg.model || "cogvideox-flash", prompt: String(step.prompt || ""), ...(step.size ? { size: String(step.size) } : {}) }),
      signal: ac.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`zhipu video HTTP ${res.status}: ${text.slice(0, 300)}`);
    const data = JSON.parse(text) as Record<string, unknown>;
    const taskId = String(data.id || data.task_id || "");
    if (!taskId) throw new Error("zhipu video response missing task id");
    const id = String(step.id || "video").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 64) || "video";
    const dir = join(projectDir, "assets", "gen", id);
    mkdirSync(dir, { recursive: true });
    const meta = { id, prompt: step.prompt, kind: "video", provider: "zhipu", taskId, status: String(data.task_status || "PROCESSING"), candidates: [], pick: "c1", file: null, mock: false };
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
    return meta;
  } finally { clearTimeout(timer); }
}

/** Query once; on SUCCESS download the mp4 and update meta. Never polls. */
export async function queryZhipuVideo(
  scene: DemoScene,
  step: SceneStep,
  projectDir: string,
  opts: { configDir?: string } = {},
): Promise<Record<string, unknown>> {
  const resolved = resolveGenerationRuntime(scene, step, opts.configDir || "", "video");
  scene = applyResolved(scene, resolved);
  const cfg = scene.generation || {};
  const base = String(cfg.baseUrl || "https://open.bigmodel.cn/api/paas/v4").replace(/\/+$/, "");
  const id = String(step.id || "video").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 64) || "video";
  const dir = join(projectDir, "assets", "gen", id);
  const metaPath = join(dir, "meta.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, any>;
  if (!meta.taskId) throw new Error("no video task id in meta");
  const key = await providerKey(scene, projectDir, String(cfg.apiKeyEnv || "ZHIPU_API_KEY"));
  const timeout = Math.max(1000, Math.min(600000, Number(cfg.timeoutMs) || 120000));
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(`${base}/async-result/${encodeURIComponent(meta.taskId)}`, { headers: { authorization: `Bearer ${key}` }, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`zhipu video status HTTP ${res.status}: ${text.slice(0, 300)}`);
    const data = JSON.parse(text) as Record<string, unknown>;
    const status = String(data.task_status || data.status || "PROCESSING");
    meta.status = status;
    if (/^(SUCCESS|SUCCEEDED|DONE)$/i.test(status)) {
      const url = videoUrl(data.video_result) || videoUrl(data.result) || videoUrl(data);
      if (!url) throw new Error("zhipu video SUCCESS without a video URL");
      const img = await fetch(url, { signal: ac.signal });
      if (!img.ok) throw new Error(`zhipu video download HTTP ${img.status}`);
      const rel = `assets/gen/${id}/c1.mp4`;
      writeFileSync(join(dir, "c1.mp4"), Buffer.from(await img.arrayBuffer()));
      meta.candidates = [rel];
      meta.file = rel;
    }
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
    return meta;
  } finally { clearTimeout(timer); }
}

/** Cloudflare Workers AI image generation (e.g. flux-1-schnell). */
async function generateCloudflareImages(scene: DemoScene, step: SceneStep, count: number, dir: string, id: string, projectDir: string): Promise<string[]> {
  const cfg = scene.generation || {};
  const account = String(cfg.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  if (!account) throw new Error("generation provider cloudflare needs generation.accountId or CLOUDFLARE_ACCOUNT_ID");
  const model = String(cfg.model || "@cf/black-forest-labs/flux-1-schnell").replace(/^\/+/, "");
  const base = String(cfg.baseUrl || "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
  const endpoint = `${base}/accounts/${encodeURIComponent(account)}/ai/run/${model}`;
  const key = await providerKey(scene, projectDir, String(cfg.apiKeyEnv || "CLOUDFLARE_API_TOKEN"));
  const timeout = Math.max(1000, Math.min(600000, Number(cfg.timeoutMs) || 120000));
  const files: string[] = [];
  for (let i = 0; i < count; i++) {
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ prompt: String(step.prompt || ""), ...(step.seed !== undefined ? { seed: Number(step.seed) + i } : {}) }),
        signal: ac.signal,
      });
      const ct = String(res.headers.get("content-type") || "");
      if (!res.ok) throw new Error(`cloudflare image HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      let buf: Buffer;
      if (/image\//.test(ct)) buf = Buffer.from(await res.arrayBuffer());
      else {
        const data = await res.json() as any;
        const b64 = data?.result?.image || data?.image || data?.result?.b64_json || "";
        if (!b64) throw new Error("cloudflare image response missing image");
        buf = Buffer.from(String(b64), "base64");
      }
      const rel = `assets/gen/${id}/c${i + 1}.jpg`;
      writeFileSync(join(dir, `c${i + 1}.jpg`), buf);
      files.push(rel);
    } finally { clearTimeout(timer); }
  }
  return files;
}

/** Materialize mock ai-gen steps into normal media steps (browser surface only). */
/**
 * Reference images a host model can actually use.
 *
 * `refs` are resolved upstream candidates (or project assets) recorded in
 * meta.json; until now they never reached a provider. Host image models accept
 * image input, so pass the ones whose role means "look at this" — a mask is not
 * a reference and stays metadata only.
 */
function referenceImagesForCore(
  refs: Array<{ from: string; role?: string; file: string }>,
  projectDir: string,
): Array<{ mimeType: string; data: string }> {
  const usable = refs.filter((r) => {
    const role = String(r.role || "reference");
    return role === "reference" || role === "first-frame";
  });
  const out: Array<{ mimeType: string; data: string }> = [];
  for (const ref of usable) {
    const file = String(ref.file || "");
    if (!file || /^https?:\/\//i.test(file)) continue; // remote refs are not fetched here
    const abs = join(projectDir, file);
    if (!existsSync(abs)) continue;
    const mimeType = /\.jpe?g$/i.test(file) ? "image/jpeg" : /\.webp$/i.test(file) ? "image/webp" : /\.gif$/i.test(file) ? "image/gif" : "image/png";
    out.push({ mimeType, data: readFileSync(abs).toString("base64") });
  }
  return out;
}

/** Progress frames for one generation run (step granularity, event-driven). */
export interface GenerationProgressEvent {
  kind: "step-start" | "step-done" | "step-error";
  id: string;
  action: string;
  level: number;
  durationMs?: number;
  file?: string;
  error?: string;
  /** True when the step was skipped because an upstream generation failed. */
  blocked?: boolean;
}

export interface GenerationRuntimeConfig {
  /** Implementation to run (registry adapter, or the legacy scene provider). */
  adapter: string;
  /** Registry provider id when the model came from generation.model. */
  providerRef?: string;
  modelId?: string;
  baseUrl?: string;
  model?: string;
  apiKeyVault?: string;
  apiKeyEnv?: string;
  accountId?: string;
  timeoutMs?: number;
  size?: string;
  /** `registry` | `scene` | `mock` (nothing configured). */
  source: "registry" | "core" | "scene" | "mock";
  warnings: string[];
}

/**
 * Resolve how one generation step should run.
 *
 * `generation.model` ("provider/model") wins over the legacy
 * `generation.provider/baseUrl/model/apiKey*` block: when it is present the
 * registry entry supplies everything, and the legacy fields are ignored so a
 * stale scene cannot silently outvote the registry. A missing registry entry
 * warns and degrades to mock (never to a different live provider).
 */
export function resolveGenerationRuntime(
  scene: DemoScene,
  step: SceneStep,
  configDir: string,
  kind: "image" | "video",
): GenerationRuntimeConfig {
  const cfg = scene.generation || {};
  const warnings: string[] = [];
  const ref = String((cfg as { model?: unknown }).model ?? "").trim();
  const provider = String(cfg.provider || "").trim();
  const size = String(step.size || "").trim();
  if (ref) {
    const entry: ResolvedGeneration | null = configDir ? findRegistryModel(configDir, ref, kind) : null;
    if (entry) {
      return {
        adapter: entry.adapter,
        providerRef: entry.provider,
        modelId: entry.modelId,
        baseUrl: entry.baseUrl,
        model: entry.modelId,
        apiKeyVault: entry.apiKeyVault,
        apiKeyEnv: entry.apiKeyEnv,
        accountId: entry.accountId,
        timeoutMs: entry.timeoutMs,
        size: entry.size,
        source: "registry",
        warnings,
      };
    }
    // The host's own image models come next: pi ships `openrouter-images` and
    // other extensions can register more, and their credentials already live in
    // the host auth (no registry entry, no key here). Only image generation has
    // a host abstraction — video keeps the registry.
    if (kind === "image" && coreImageAvailable() && ref.includes("/")) {
      const hostProvider = ref.slice(0, ref.indexOf("/"));
      const slash = ref.indexOf("/");
      const hostModel = ref.slice(slash + 1);
      return {
        adapter: "core",
        providerRef: hostProvider,
        modelId: hostModel,
        model: hostModel,
        source: "core",
        warnings,
      };
    }
    if (!provider) {
      // Nothing else to fall back to: a typo must not silently pick a live provider.
      warnings.push(`generation.model "${ref}" is not in ${configDir ? "the generation registry" : "a generation registry (no configDir)"} for kind=${kind} — falling back to mock`);
      return { adapter: "mock", modelId: ref, source: "mock", warnings };
    }
    // Legacy interpretation: `model` is a provider-specific model id, not a
    // registry ref (routes containing "/" are common, e.g. black-forest-labs/flux).
    warnings.push(`generation.model "${ref}" is not a registry entry — using it as a provider model id`);
  }

  if (!provider) {
    // Nothing configured: mock (the zero-cost, zero-network default).
    return { adapter: "mock", source: "mock", warnings, ...(size ? { size } : {}) };
  }

  return {
    adapter: provider,
    baseUrl: String(cfg.baseUrl || "").trim() || undefined,
    model: String((cfg as { model?: unknown }).model ?? "").trim() || undefined,
    apiKeyVault: String(cfg.apiKeyVault || "").trim() || undefined,
    apiKeyEnv: String(cfg.apiKeyEnv || "").trim() || undefined,
    accountId: String(cfg.accountId || "").trim() || undefined,
    timeoutMs: Number(cfg.timeoutMs) || undefined,
    ...(size ? { size } : {}),
    source: "scene",
    warnings,
  };
}

/** Fold a resolution into the scene config, so adapters read one merged view. */
function applyResolved(scene: DemoScene, resolved: GenerationRuntimeConfig): DemoScene {
  return {
    ...scene,
    generation: {
      ...(scene.generation || {}),
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      ...(resolved.model ? { model: resolved.model } : {}),
      ...(resolved.apiKeyVault ? { apiKeyVault: resolved.apiKeyVault } : {}),
      ...(resolved.apiKeyEnv ? { apiKeyEnv: resolved.apiKeyEnv } : {}),
      ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
      ...(resolved.timeoutMs ? { timeoutMs: resolved.timeoutMs } : {}),
    },
  };
}

/** Registry models available to the panel / proxy (`/ai/models`). */
export function listGenerationModels(configDir: string, kind?: "image" | "video") {
  return configDir ? listRegistryModels(configDir, kind) : [];
}

async function materializeWithProvider(
  scene: DemoScene,
  projectDir: string,
  providerOverride = "",
  opts: {
    invokeAI?: InvokeAI;
    configDir?: string;
    onWarning?: (msg: string) => void;
    /** Caller-supplied reference images (base64) for host image models. */
    inlineImages?: Array<{ mimeType: string; data: string }>;
    /** Generation-phase parallelism (1..4). Recording/compose stay serial. */
    concurrency?: number;
    /** Abort every in-flight generation (job cancel). */
    signal?: AbortSignal;
    /** Progress callback for job events (step granularity, no polling). */
    onProgress?: (ev: GenerationProgressEvent) => void;
  } = {},
): Promise<DemoScene> {
  if (scene.surface === "desktop") return scene;
  const byId = new Map<string, SceneStep>();
  for (const raw of scene.steps) {
    const step = raw as SceneStep;
    if ((step.action === "ai-gen-image" || step.action === "ai-gen-video") && step.id) byId.set(String(step.id), step);
  }
  let ffmpeg = "";
  const generated = new Map<string, { rel: string; kind: "image" | "video" }>();
  const visiting = new Set<string>();
  const extraSubtitles = new Map<string, Record<string, unknown>>();
  /** Refs plus dependsOn entries that point at another ai-gen step (they act as reference images). */
  const effectiveRefs = (step: SceneStep): Array<{ from: string; role: string; file?: string }> => {
    const out: Array<{ from: string; role: string; file?: string }> = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(step.refs) ? step.refs : []) {
      const from = String((raw as Record<string, unknown>)?.from || "").trim();
      if (!from || seen.has(from)) continue;
      seen.add(from);
      out.push({ from, role: String((raw as Record<string, unknown>)?.role || "reference"), file: String((raw as Record<string, unknown>)?.file || "") || undefined });
    }
    for (const raw of Array.isArray(step.dependsOn) ? step.dependsOn : []) {
      const dep = String(raw || "").trim();
      if (!dep || seen.has(dep) || !byId.has(dep)) continue;
      seen.add(dep);
      out.push({ from: dep, role: "reference" });
    }
    return out;
  };
  const depsOf = (id: string): string[] => {
    const step = byId.get(id);
    if (!step) return [];
    return effectiveRefs(step).map((r) => r.from).filter((from) => byId.has(from) && from !== id);
  };
  const levelCache = new Map<string, number>();
  const levelOf = (id: string): number => {
    const hit = levelCache.get(id);
    if (hit !== undefined) return hit;
    const stack = new Set<string>();
    const walk = (cur: string): number => {
      const cachedLevel = levelCache.get(cur);
      if (cachedLevel !== undefined) return cachedLevel;
      if (stack.has(cur)) throw new Error(`ai-gen dependency cycle at "${cur}"`);
      stack.add(cur);
      let level = 0;
      for (const dep of depsOf(cur)) level = Math.max(level, walk(dep) + 1);
      stack.delete(cur);
      levelCache.set(cur, level);
      return level;
    };
    return walk(id);
  };
  const memo = new Map<string, Promise<{ rel: string; kind: "image" | "video" }>>();
  const failed = new Map<string, string>();
  const budget = {
    used: 0,
    max: Math.max(1, Math.min(32, Number((scene.generation as { maxNewCandidates?: number } | undefined)?.maxNewCandidates) || 8)),
  };
  const takeBudget = (id: string, count: number): void => {
    if (budget.used + count > budget.max) {
      throw new Error(`generation budget: ${budget.max} new candidates per request (already ${budget.used}); raise generation.maxNewCandidates or generate in batches — pending: "${id}" (+${count})`);
    }
    budget.used += count;
  };
  const checkAborted = (): void => {
    if (opts.signal?.aborted) throw new Error("generation cancelled");
  };
  function pushMaterialized(step: SceneStep): void {
    if (!step.id || !step.subtitle) return;
    extraSubtitles.set(String(step.id), step.subtitle as Record<string, unknown>);
  }

  const generateOneInner = async (step: SceneStep): Promise<{ rel: string; kind: "image" | "video" }> => {
    const id = String(step.id || "gen").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 64) || "gen";
    checkAborted();
    const cached = generated.get(id);
    if (cached) return cached;
    if (visiting.has(id)) throw new Error(`ai-gen dependency cycle at "${id}"`);
    visiting.add(id);
    const action = String(step.action || "");
    const kind: "image" | "video" = action === "ai-gen-video" ? "video" : "image";
    const explicit = String(step.src || "").trim();
    if (explicit) {
      const rel = /^https?:\/\//i.test(explicit) || localSrc(explicit) ? explicit : `assets/gen/${id}/missing.${kind === "video" ? "mp4" : "png"}`;
      const materializedStep: SceneStep = { ...step, action: "media", kind, src: rel, durationMs: Number(step.durationMs) || 4000, mediaGenerated: true };
      if (kind === "video" && String((step.subtitle as Record<string, any>)?.mode || "") === "asr" && !/^https?:\/\//i.test(rel)) {
        const t = await transcribeVideoSubtitles(scene, { ...step, src: rel }, projectDir, opts);
        materializedStep.subtitle = { ...(materializedStep.subtitle || {}), mode: "asr", segments: t.asr.segments, src: t.file };
      }
      if (kind === "video" && materializedStep.subtitle && (materializedStep.subtitle as Record<string, any>).position === undefined) {
        (materializedStep.subtitle as Record<string, any>).position = "top";
      }
      pushMaterialized(materializedStep);
      const result = { rel, kind };
      generated.set(id, result);
      visiting.delete(id);
      return result;
    }
    // Resolve reference assets first so upstream candidates exist before this step.
    const refs: Array<{ from: string; role: string; file: string }> = [];
    for (const ref of effectiveRefs(step)) {
      const upstream = byId.get(ref.from);
      if (upstream) {
        const up = await generateOne(upstream);
        refs.push({ from: ref.from, role: ref.role, file: up.rel });
      } else {
        refs.push({ from: ref.from, role: ref.role, file: ref.file || ref.from });
      }
    }
    // Snapshots let the panel/record preflight detect that an upstream candidate
    // changed after this one was generated (refsStale) without re-hashing on read.
    const refsMeta = refs.map((r) => ({
      from: r.from,
      role: r.role,
      file: r.file,
      ...(r.file && !/^https?:\/\//i.test(r.file) && localSrc(r.file)
        ? (() => { try { return { sha256: createHash("sha256").update(readFileSync(join(projectDir, r.file))).digest("hex") }; } catch { return {}; } })()
        : {}),
    }));
    if (!ffmpeg) ffmpeg = (await resolveBin("ffmpeg")) || "ffmpeg";
    const dir = join(projectDir, "assets", "gen", id);
    mkdirSync(dir, { recursive: true });
    const ext = kind === "video" ? "mp4" : "png";
    const count = Math.max(1, Math.min(8, Number(step.count) || 1));
    const pickRaw = String(step.pick || "c1").trim();
    const pick = Math.max(1, Math.min(count, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
    // Registry first (generation.model), legacy scene config otherwise. The
    // adapter decides which implementation runs; everything else (baseUrl,
    // credential alias, timeout) comes from the same resolution so a stale
    // scene field cannot half-apply.
    const resolved = resolveGenerationRuntime(scene, step, opts.configDir || "", kind);
    for (const w of resolved.warnings) opts.onWarning?.(w);
    const provider = providerOverride || resolved.adapter;
    const effScene: DemoScene = {
      ...scene,
      generation: {
        ...(scene.generation || {}),
        ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.apiKeyVault ? { apiKeyVault: resolved.apiKeyVault } : {}),
        ...(resolved.apiKeyEnv ? { apiKeyEnv: resolved.apiKeyEnv } : {}),
        ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
        ...(resolved.timeoutMs ? { timeoutMs: resolved.timeoutMs } : {}),
      },
    };
    const effStep: SceneStep = !step.size && resolved.size ? { ...step, size: resolved.size } : step;
    const { width, height } = dimensions(scene, effStep.size);
    const fingerprint = fingerprintOf(effStep, kind, count, refs, provider);
    let previous: any = null;
    try { previous = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")); } catch { /* fresh */ }
    const reuse = previous?.fingerprint === fingerprint;
    // A real (non-mock) candidate set is never replaced by a silent degradation:
    // that is how a scene generated inside pi-web (host image model) would come
    // out green when rendered later by the CLI, which has no host core API.
    const realCandidate = (): string | null => {
      if (previous?.mock === true) return null;
      const rel = String(previous?.file || "");
      if (!rel || !existsSync(join(projectDir, rel))) return null;
      if (String(previous?.prompt || "") !== String(effStep.prompt || "")) return null;
      return rel;
    };
    if (kind === "image" && resolved.source === "mock" && String((scene.generation as { model?: string } | undefined)?.model || "").trim()) {
      const kept = realCandidate();
      if (kept) {
        opts.onWarning?.(`generation.model "${String((scene.generation as { model?: string }).model)}" is not resolvable here — reusing the existing real candidates from assets/gen/${id}`);
        const result = { rel: kept, kind };
        generated.set(id, result);
        visiting.delete(id);
        return result;
      }
      const why = resolved.warnings.length ? ` (${resolved.warnings.join("; ")})` : "";
      throw new Error(`generation.model "${String((scene.generation as { model?: string }).model)}" cannot be resolved${why} — refusing to fall back to mock and overwrite the project's image candidates (video has no host path yet, so it stays mock)`);
    }
    if (provider === "core") {
      if (kind !== "image") throw new Error("generation.model: host image models cannot generate video — use the registry");
      if (reuse && Array.isArray(previous?.candidates) && previous.candidates.every((rel: string) => existsSync(join(projectDir, rel)))) {
        const oldPick = Math.max(1, Math.min(previous.candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
        const result = { rel: previous.candidates[oldPick - 1], kind };
        generated.set(id, result);
        visiting.delete(id);
        return result;
      }
      const api = coreImageApi;
      if (!api?.generateImages) throw new Error("generation.model: host image generation is unavailable");
      takeBudget(id, count);
      const prompt = String(effStep.prompt || "");
      if (!prompt.trim()) throw new Error("ai-gen-image needs a prompt for host image models");
      const hostProvider = String(resolved.providerRef || "");
      const hostModel = String(resolved.modelId || "");
      // Reference images make this image-to-image; ignored when the model takes
      // no image input (the host decides, and reports a clear error).
      const inputImages = [
        ...(opts.inlineImages || []),
        ...referenceImagesForCore(refs, projectDir),
      ];
      const r = await api.generateImages({
        ...(hostProvider ? { provider: hostProvider } : {}),
        ...(hostModel ? { modelId: hostModel } : {}),
        prompt,
        n: count,
        ...(inputImages.length ? { images: inputImages } : {}),
        ...(effStep.size ? { size: String(effStep.size) } : {}),
        ...(effStep.seed !== undefined ? { seed: Number(effStep.seed) } : {}),
        caller: "aiti-video-studio/gen",
      });
      if (!r.ok || r.images.length === 0) throw new Error(`host image generation failed: ${r.error || "no image"}`);
      const candidates: string[] = [];
      for (const [i, img] of r.images.slice(0, count).entries()) {
        const ext = img.mimeType.includes("jpeg") ? "jpg" : img.mimeType.includes("webp") ? "webp" : "png";
        const rel = `assets/gen/${id}/c${i + 1}.${ext}`;
        writeFileSync(join(projectDir, rel), Buffer.from(img.data, "base64"));
        candidates.push(rel);
      }
      const cpick = Math.max(1, Math.min(candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
      const rel = candidates[cpick - 1];
      writeFileSync(join(dir, "meta.json"), JSON.stringify({
        id, prompt: effStep.prompt, seed: effStep.seed ?? null, kind, refs: refsMeta, fingerprint,
        candidates, pick: `c${cpick}`, file: rel, mock: false, provider: `${r.provider}/${r.model}`, source: "core",
        ...(inputImages.length ? { inputImages: inputImages.length } : {}),
      }, null, 2), "utf8");
      const result = { rel, kind };
      generated.set(id, result);
      visiting.delete(id);
      return result;
    }
    if (provider === "cloudflare") {
      if (kind !== "image") throw new Error("generation.provider=cloudflare supports ai-gen-image only (video uses mock)");
      if (reuse && Array.isArray(previous?.candidates) && previous.candidates.every((rel: string) => existsSync(join(projectDir, rel)))) {
        const oldPick = Math.max(1, Math.min(previous.candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
        const result = { rel: previous.candidates[oldPick - 1], kind };
        generated.set(id, result);
        visiting.delete(id);
        return result;
      }
      takeBudget(id, count);
      const candidates = await generateCloudflareImages(effScene, effStep, count, dir, id, projectDir);
      const cpick = Math.max(1, Math.min(candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
      const rel = candidates[cpick - 1];
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, prompt: step.prompt, seed: step.seed ?? null, kind, refs: refsMeta, fingerprint, candidates, pick: `c${cpick}`, file: rel, mock: false, provider: "cloudflare" }, null, 2), "utf8");
      const result = { rel, kind };
      generated.set(id, result);
      visiting.delete(id);
      return result;
    }
    if (provider === "pollinations") {
      if (kind !== "image") throw new Error("generation.provider=pollinations supports ai-gen-image only (video uses mock)");
      if (reuse && Array.isArray(previous?.candidates) && previous.candidates.every((rel: string) => existsSync(join(projectDir, rel)))) {
        const oldPick = Math.max(1, Math.min(previous.candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
        const result = { rel: previous.candidates[oldPick - 1], kind };
        generated.set(id, result);
        visiting.delete(id);
        return result;
      }
      takeBudget(id, count);
      const candidates = await generatePollinationsImages(effScene, effStep, count, width, height, dir, id);
      const ppick = Math.max(1, Math.min(candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
      const rel = candidates[ppick - 1];
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, prompt: step.prompt, seed: step.seed ?? null, kind, refs: refsMeta, fingerprint, candidates, pick: `c${ppick}`, file: rel, mock: false, provider: "pollinations" }, null, 2), "utf8");
      const result = { rel, kind };
      generated.set(id, result);
      visiting.delete(id);
      return result;
    }
    if (provider === "zhipu") {
      if (kind === "video") {
        let meta: any = null;
        try { meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")); } catch { /* not submitted */ }
        if (meta?.status === "SUCCESS" && meta?.file && existsSync(join(projectDir, meta.file))) {
          const result = { rel: String(meta.file), kind };
          generated.set(id, result);
          visiting.delete(id);
          return result;
        }
        throw new Error(`zhipu video task for "${id}" is not ready (status=${meta?.status || "missing"}); use /gen/video/status or CLI gen-video-status`);
      }
      if (reuse && Array.isArray(previous?.candidates) && previous.candidates.every((rel: string) => existsSync(join(projectDir, rel)))) {
        const oldPick = Math.max(1, Math.min(previous.candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
        const result = { rel: previous.candidates[oldPick - 1], kind };
        generated.set(id, result);
        visiting.delete(id);
        return result;
      }
      takeBudget(id, count);
      const candidates = await generateZhipuImages(effScene, effStep, count, dir, id, projectDir);
      const zpick = Math.max(1, Math.min(candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
      const rel = candidates[zpick - 1];
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, prompt: step.prompt, seed: step.seed ?? null, kind, refs: refsMeta, fingerprint, candidates, pick: `c${zpick}`, file: rel, mock: false, provider: "zhipu", watermark: true }, null, 2), "utf8");
      const result = { rel, kind };
      generated.set(id, result);
      visiting.delete(id);
      return result;
    }
    if (provider === "openai") {
      if (kind !== "image") throw new Error("generation.provider=openai supports ai-gen-image only (video uses mock)");
      if (reuse && Array.isArray(previous?.candidates) && previous.candidates.every((rel: string) => existsSync(join(projectDir, rel)))) {
        const oldPick = Math.max(1, Math.min(previous.candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
        const oldRel = previous.candidates[oldPick - 1];
        const result = { rel: oldRel, kind };
        generated.set(id, result);
        visiting.delete(id);
        return result;
      }
      takeBudget(id, count);
      const candidates = await generateOpenAIImages(effScene, effStep, count, width, height, dir, id, projectDir);
      const pick = Math.max(1, Math.min(candidates.length, /^c(\d+)$/i.test(pickRaw) ? Number(pickRaw.slice(1)) : 1));
      const rel = candidates[pick - 1];
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, prompt: step.prompt, seed: step.seed ?? null, kind, refs: refsMeta, fingerprint, candidates, pick: `c${pick}`, file: rel, mock: false, provider: "openai" }, null, 2), "utf8");
      const result = { rel, kind };
      generated.set(id, result);
      visiting.delete(id);
      return result;
    }
    const keptVideo = kind === "video" ? realCandidate() : null;
    if (keptVideo) {
      opts.onWarning?.(`reusing the existing real video candidate from assets/gen/${id} instead of regenerating a mock card`);
      const result = { rel: keptVideo, kind };
      generated.set(id, result);
      visiting.delete(id);
      return result;
    }
    const { spawnP } = await import("./tools.ts");
    const candidates: string[] = [];
    for (let n = 1; n <= count; n++) {
      const rel = `assets/gen/${id}/c${n}.${ext}`;
      candidates.push(rel);
      const file = join(projectDir, rel);
      if (reuse && existsSync(file)) continue;
      takeBudget(id, 1);
      checkAborted();
      const color = colorFor({ ...effStep, prompt: `${effStep.prompt || ""}#${n}` });
      if (kind === "image") {
        const r = await spawnP(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=0x${color}:s=${width}x${height}:d=1`, "-frames:v", "1", file], { timeoutMs: 30_000 });
        if (r.code !== 0) throw new Error(`ai-gen-image mock failed: ${r.stderr.slice(-400)}`);
      } else {
        const fps = Math.max(8, Math.min(30, Number(effStep.fps) || 24));
        const r = await spawnP(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=0x${color}:s=${width}x${height}:d=2:r=${fps}`, "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file], { timeoutMs: 30_000 });
        if (r.code !== 0) throw new Error(`ai-gen-video mock failed: ${r.stderr.slice(-400)}`);
      }
    }
    const rel = candidates[pick - 1];
    const materializedStep: SceneStep = { ...step, action: "media", kind, src: rel, durationMs: Number(step.durationMs) || 4000, mediaGenerated: true };
    if (kind === "video" && String((step.subtitle as Record<string, any>)?.mode || "") === "asr") {
      const t = await transcribeVideoSubtitles(scene, { ...step, src: rel }, projectDir);
      materializedStep.subtitle = { ...(materializedStep.subtitle || {}), mode: "asr", segments: t.asr.segments, src: t.file };
    }
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, prompt: step.prompt, seed: step.seed ?? null, kind, refs: refsMeta, fingerprint, candidates, pick: `c${pick}`, file: rel, mock: true }, null, 2), "utf8");
    const result = { rel, kind };
    generated.set(id, result);
    visiting.delete(id);
    pushMaterialized(materializedStep);
    return result;
  };

  // ── generation-phase scheduler: topo layers + bounded concurrency ──
  // Recording/compose stay serial; only independent ai-gen tasks may overlap.
  const stepIdOf = (step: SceneStep): string => String(step.id || "gen").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 64) || "gen";
  const generateOne = (step: SceneStep): Promise<{ rel: string; kind: "image" | "video" }> => {
    const id = stepIdOf(step);
    const hit = memo.get(id);
    if (hit) return hit;
    const started = Date.now();
    const action = String(step.action || "");
    let level = 0;
    try { level = levelOf(id); } catch { level = 0; }
    try { opts.onProgress?.({ kind: "step-start", id, action, level }); } catch { /* progress is best-effort */ }
    const p = generateOneInner(step).then(
      (r) => {
        const durationMs = Date.now() - started;
        // Local accounting: how long this candidate set took (no cost data is available
        // without a provider usage contract, so we keep the wall time and counts).
        try {
          const metaPath = join(projectDir, "assets", "gen", id, "meta.json");
          const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
          meta.lastRunMs = durationMs;
          meta.updatedAt = Date.now();
          meta.candidateCount = Array.isArray(meta.candidates) ? meta.candidates.length : 0;
          writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
        } catch { /* meta is optional for explicit-src steps */ }
        try { opts.onProgress?.({ kind: "step-done", id, action, level, durationMs, file: r.rel }); } catch { /* ignored */ }
        return r;
      },
      (e) => {
        const msg = String((e as Error)?.message || e);
        try { opts.onProgress?.({ kind: "step-error", id, action, level, durationMs: Date.now() - started, error: msg }); } catch { /* ignored */ }
        throw e;
      },
    );
    memo.set(id, p);
    return p;
  };

  const genSteps: SceneStep[] = [];
  for (const raw of scene.steps) {
    const step = raw as SceneStep;
    const action = String(step.action || "");
    if (action === "ai-gen-image" || action === "ai-gen-video") genSteps.push(step);
  }
  const requestedConcurrency = Math.max(
    1,
    Math.min(4, Number(opts.concurrency ?? (scene.generation as { concurrency?: number } | undefined)?.concurrency) || 1),
  );
  const byLevel = new Map<number, SceneStep[]>();
  for (const step of genSteps) {
    let level = 0;
    try { level = levelOf(stepIdOf(step)); } catch { level = 0; }
    const row = byLevel.get(level) || [];
    row.push(step);
    byLevel.set(level, row);
  }
  const orderedLevels = [...byLevel.keys()].sort((a, b) => a - b);
  const runPool = async (tasks: SceneStep[]): Promise<void> => {
    const queue = [...tasks];
    const width = Math.max(1, Math.min(requestedConcurrency, queue.length));
    const worker = async (): Promise<void> => {
      for (;;) {
        const step = queue.shift();
        if (!step) return;
        const id = stepIdOf(step);
        checkAborted();
        try { await generateOne(step); }
        catch (e) { failed.set(id, String((e as Error)?.message || e)); }
      }
    };
    await Promise.all(Array.from({ length: width }, worker));
  };
  for (const levelIndex of orderedLevels) {
    const tasks: SceneStep[] = [];
    for (const step of byLevel.get(levelIndex) || []) {
      const id = stepIdOf(step);
      if (memo.has(id)) continue;
      const blockedBy = depsOf(id).filter((dep) => failed.has(dep));
      if (blockedBy.length) {
        const msg = `blocked by upstream generation failure: ${blockedBy.join(", ")}`;
        failed.set(id, msg);
        try { opts.onProgress?.({ kind: "step-error", id, action: String(step.action || ""), level: levelIndex, error: msg, blocked: true }); } catch { /* ignored */ }
        continue;
      }
      tasks.push(step);
    }
    await runPool(tasks);
  }
  if (failed.size) {
    const [firstId, firstError] = [...failed.entries()][0];
    throw new Error(`ai-gen "${firstId}" failed: ${firstError}`);
  }

  const steps: SceneStep[] = [];
  for (const original of scene.steps) {
    const step = original as SceneStep;
    const action = String(step.action || "");
    if (action !== "ai-gen-image" && action !== "ai-gen-video") { steps.push(step); continue; }
    const got = await generateOne(step);
    const materialized: SceneStep = { ...step, action: "media", kind: got.kind, src: got.rel, durationMs: Number(step.durationMs) || 4000, mediaGenerated: true };
    const extra = extraSubtitles.get(String(step.id || ""));
    if (extra) materialized.subtitle = { ...(materialized.subtitle || {}), ...extra };
    steps.push(materialized);
  }
  return { ...scene, steps };
}

/** Build an SRT file from segments (video-studio subtitle export). */
export function buildSrt(segments: Array<{ text: string; startMs: number; endMs: number }>): string {
  const fmt = (ms: number) => {
    const h = Math.floor(ms / 3600000); const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000); const mm = ms % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(mm).padStart(3, "0")}`;
  };
  return segments.map((x, i) => `${i + 1}\n${fmt(x.startMs)} --> ${fmt(x.endMs)}\n${x.text}\n`).join("\n");
}

/** ffprobe audio-stream check for a local media file. */
async function hasAudioTrack(ffprobe: string, file: string): Promise<boolean> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile(ffprobe, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", file], { timeout: 30_000 }, (err, stdout) => {
      resolve(!err && String(stdout).trim() === "audio");
    });
  });
}

/**
 * Transcribe an ai-gen-video candidate into subtitle segments (subtitle.mode:"asr").
 * Called from materialization and from the CLI gen-transcribe command.
 */
export async function transcribeVideoSubtitles(scene: DemoScene, step: SceneStep, projectDir: string, opts: { invokeAI?: InvokeAI; asrService?: import("./asr.ts").AsrServiceLike | null } = {}): Promise<{ asr: AsrResult; srt: string; file: string; warnings: string[] }> {
  const sub = (step.subtitle || {}) as Record<string, any>;
  const engine = String(sub.asrEngine || scene.generation?.asrEngine || "local").trim() || "local";
  const id = String(step.id || "video").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 64) || "video";
  const metaPath = join(projectDir, "assets", "gen", id, "meta.json");
  let file = "";
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta?.file && existsSync(join(projectDir, String(meta.file)))) file = join(projectDir, String(meta.file));
    } catch { /* fall through */ }
  }
  if (!file) {
    const explicit = String(step.src || "").trim();
    if (explicit && !/^https?:\/\//i.test(explicit)) {
      const abs = join(projectDir, explicit);
      if (existsSync(abs)) file = abs;
    }
  }
  if (!file) throw new Error(`ai-gen-video "${id}" has no local candidate to transcribe`);
  // ASR cache: same source + engine + prompt → reuse the stored segments/srt instead
  // of paying for (or waiting on) a second transcription during compose.
  const cachePath = join(projectDir, "assets", "gen", id, "asr.json");
  const cacheKey = createHash("sha256").update(JSON.stringify({ file, engine, prompt: String(step.prompt || ""), hotwords: String(sub.hotwords || ""), align: sub.alignAi === true })).digest("hex").slice(0, 16);
  if (!opts.invokeAI || sub.alignAi !== true) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8"));
      if (cached?.key === cacheKey && Array.isArray(cached.segments) && cached.segments.length && cached.srt && existsSync(join(projectDir, String(cached.srt)))) {
        return { asr: { segments: cached.segments, mock: cached.mock === true, engine: String(cached.engine || engine), durationMs: Number(cached.durationMs) || 0, segmentsCount: cached.segments.length }, srt: String(cached.srt), file: String(cached.srt), warnings: ["ASR cached (same audio/engine/prompt)"] };
      }
    } catch { /* no cache */ }
  }
  const { resolveBin } = await import("./tools.ts");
  const ffmpeg = (await resolveBin("ffmpeg")) || "ffmpeg";
  const ffprobe = (await resolveBin("ffprobe")) || "ffprobe";
  if (!(await hasAudioTrack(ffprobe, file))) {
    throw new Error(`ai-gen-video "${id}" has no audio track — subtitle.mode:"asr" needs a voice track (use mode "tts" or "explicit" instead)`);
  }
  const { tmpdir } = await import("node:os");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { execFile } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-asr-"));
  const wav = join(dir, "audio.wav");
  await new Promise<void>((resolve, reject) => {
    execFile(ffmpeg, ["-y", "-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "16000", wav], { timeout: 120_000 }, (err) => (err ? reject(new Error(`ffmpeg audio extract failed: ${String(err.message || err).slice(-300)}`)) : resolve()));
  });
  try {
    const asr = await transcribeAudio({
      audioFile: wav,
      prompt: String(step.prompt || ""),
      mode: engine === "local" || engine === "cloud" ? engine : "mock",
      language: sub.language,
      projectDir,
      service: opts.asrService || null,
      apiKeyVault: String(scene.generation?.apiKeyVault || ""),
      apiKeyEnv: String(scene.generation?.apiKeyEnv || ""),
    });
    const warnings: string[] = [...(asr.warnings || [])];
    let segments = asr.segments;
    if (sub.alignAi === true && opts.invokeAI && segments.length) {
      const aligned = await alignSubtitlesWithAi({
        prompt: String(step.prompt || ""),
        expectedScript: String(step.prompt || "").split(/\||[。！？!?；;]/).map((x) => x.trim()).filter(Boolean),
        hotwords: String(sub.hotwords || "").split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean),
        asrSegments: segments,
      }, opts.invokeAI);
      segments = aligned.segments;
      warnings.push(...aligned.warnings);
      if (aligned.aligned) warnings.push("AI subtitle alignment applied");
    }
    const srt = buildSrt(segments);
    const srtRel = `assets/gen/${id}/c1.srt`;
    const { dirname } = await import("node:path");
    mkdirSync(dirname(join(projectDir, srtRel)), { recursive: true });
    writeFileSync(join(projectDir, srtRel), srt, "utf8");
    try {
      writeFileSync(cachePath, JSON.stringify({ key: cacheKey, engine, mock: asr.mock, durationMs: asr.durationMs, segments, srt: srtRel }, null, 2), "utf8");
    } catch { /* cache is best effort */ }
    return { asr: { ...asr, segments }, srt, file: srtRel, warnings };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface GeneratedImageData {
  ok: boolean;
  provider: string;
  model: string;
  /** base64 payloads ready for an OpenAI-style `b64_json` response. */
  images: Array<{ mimeType: string; data: string }>;
  warnings: string[];
  error?: string;
}

/**
 * Stateless image generation for the `/ai/images/generations` proxy.
 *
 * Reuses the same adapters as the record pipeline (mock/openai/zhipu/
 * pollinations/cloudflare) by materializing into a scratch directory and
 * reading the produced candidates back as base64 — no second HTTP path to keep
 * in sync, and a candidate that reaches a response has already survived the
 * same validation the recorder relies on.
 */
export async function generateImagesAsData(opts: {
  scene: DemoScene;
  step: SceneStep;
  projectDir: string;
  configDir?: string;
  invokeAI?: InvokeAI;
  onWarning?: (msg: string) => void;
  /** Caller-supplied reference images (base64) — OpenAI-style img2img input. */
  images?: Array<{ mimeType: string; data: string }>;
}): Promise<GeneratedImageData> {
  const { mkdtempSync, rmSync, readdirSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const warnings: string[] = [];
  const step: SceneStep = { ...opts.step, action: "ai-gen-image" };
  const id = String(step.id || "api").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 64) || "api";
  const scratch = mkdtempSync(join(tmpdir(), "vs-gen-api-"));
  const onWarning = (msg: string) => { warnings.push(msg); opts.onWarning?.(msg); };
  try {
    const resolved = resolveGenerationRuntime(opts.scene, step, opts.configDir || "", "image");
    for (const w of resolved.warnings) onWarning(w);
    // The materializer walks scene.steps; give it exactly this one step.
    const scratchScene: DemoScene = { ...opts.scene, steps: [step] };
    const materialized = await materializeWithProvider(scratchScene, scratch, resolved.adapter, {
      invokeAI: opts.invokeAI,
      configDir: opts.configDir,
      onWarning,
      ...(Array.isArray(opts.images) && opts.images.length ? { inlineImages: opts.images } : {}),
    });
    const media = materialized.steps.find((st) => String((st as SceneStep).action || "") === "media") as SceneStep | undefined;
    const src = String(media?.src || "");
    const genDir = join(scratch, "assets", "gen", id);
    let files: string[] = [];
    // `n > 1` asks for every candidate, not only the picked one: read the
    // candidate list the materializer wrote next to them.
    try {
      const meta = JSON.parse(readFileSync(join(genDir, "meta.json"), "utf8")) as { candidates?: unknown };
      if (Array.isArray(meta?.candidates)) {
        files = meta.candidates
          .map((rel) => join(scratch, String(rel)))
          .filter((abs) => existsSync(abs));
      }
    } catch { /* no meta: fall back to the picked file / directory scan */ }
    if (!files.length && src.startsWith("assets/") && !/^https?:\/\//i.test(src)) {
      const picked = join(scratch, src);
      files = existsSync(picked) ? [picked] : [];
    }
    if (!files.length && existsSync(genDir)) {
      files = readdirSync(genDir)
        .filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f))
        .sort()
        .map((f) => join(genDir, f));
    }
    const images = files.map((f) => ({
      mimeType: /\.jpe?g$/i.test(f) ? "image/jpeg" : /\.webp$/i.test(f) ? "image/webp" : /\.gif$/i.test(f) ? "image/gif" : "image/png",
      data: readFileSync(f).toString("base64"),
    }));
    return {
      ok: images.length > 0,
      provider: resolved.providerRef || resolved.adapter,
      model: resolved.modelId || resolved.model || "",
      images,
      warnings,
      ...(images.length ? {} : { error: "generation produced no image" }),
    };
  } catch (e) {
    return {
      ok: false,
      provider: "",
      model: "",
      images: [],
      warnings,
      error: String((e as Error)?.message || e),
    };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Materialize with scene-level provider fallback; retries only the next provider. */
export async function materializeGeneratedSteps(
  scene: DemoScene,
  projectDir: string,
  opts: {
    invokeAI?: InvokeAI;
    configDir?: string;
    onWarning?: (msg: string) => void;
    /** Caller-supplied reference images (base64) for host image models. */
    inlineImages?: Array<{ mimeType: string; data: string }>;
    asrService?: import("./asr.ts").AsrServiceLike | null;
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (ev: GenerationProgressEvent) => void;
  } = {},
): Promise<DemoScene> {
  // The chain is a list of adapters; `generation.model` (registry) decides the
  // primary adapter, and generation.fallback names the ones tried after it.
  const firstGen = scene.steps.find((st) => {
    const a = String((st as SceneStep).action || "");
    return a === "ai-gen-image" || a === "ai-gen-video";
  }) as SceneStep | undefined;
  const primary = firstGen
    ? resolveGenerationRuntime(scene, firstGen, opts.configDir || "", String(firstGen.action) === "ai-gen-video" ? "video" : "image").adapter
    : String(scene.generation?.provider || "mock");
  const fallback = Array.isArray((scene.generation as any)?.fallback) ? (scene.generation as any).fallback.map(String) : [];
  const chain = [primary, ...fallback].filter((v, i, a) => v && a.indexOf(v) === i);
  let last: unknown;
  for (const provider of chain) {
    try { return await materializeWithProvider(scene, projectDir, provider, opts); }
    catch (e) { last = e; }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** SHA-256 of one project-relative file; empty when unreadable. */
function sha256OfFile(projectDir: string, rel: string): string {
  if (!rel || /^https?:\/\//i.test(rel)) return "";
  try { return createHash("sha256").update(readFileSync(join(projectDir, rel))).digest("hex"); } catch { return ""; }
}

function genMetaPath(projectDir: string, id: string): string {
  return join(projectDir, "assets", "gen", id, "meta.json");
}

function readGenMeta(projectDir: string, id: string): Record<string, any> | null {
  try { return JSON.parse(readFileSync(genMetaPath(projectDir, id), "utf8")); } catch { return null; }
}

export interface GeneratedStepStatus {
  id: string;
  action: "ai-gen-image" | "ai-gen-video";
  kind: "image" | "video";
  hasMeta: boolean;
  hasCandidates: boolean;
  candidateCount: number;
  pick: string;
  file: string | null;
  provider: string;
  mock: boolean;
  /** The prompt (or other provider-visible inputs) changed since generation. */
  stale: boolean;
  /** An upstream reference was re-picked/regenerated after this candidate was made. */
  refsStale: boolean;
  refsChanged: Array<{ from: string; role: string; expected: string; current: string }>;
  videoTask?: { taskId: string; status: string };
  /** Wall time of the last generation run (local accounting; no provider cost data). */
  lastRunMs?: number;
  updatedAt?: number;
  warnings: string[];
}

/**
 * Freshness of one generated step. Pure read: no network, no writes.
 *
 * `stale` compares the recorded prompt with scene.json; `refsStale` re-hashes the
 * current upstream picks and compares them with the snapshot written at
 * generation time. Neither blocks recording (see the plan: only a missing
 * upstream file is a hard error).
 */
export function evaluateGeneratedStep(projectDir: string, scene: DemoScene, step: SceneStep): GeneratedStepStatus {
  const id = String(step.id || "").replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 64) || "gen";
  const kind: "image" | "video" = step.action === "ai-gen-video" ? "video" : "image";
  const meta = readGenMeta(projectDir, id);
  const warnings: string[] = [];
  const candidates: string[] = Array.isArray(meta?.candidates) ? meta!.candidates.map(String) : [];
  const present = candidates.filter((rel) => /^https?:\/\//i.test(rel) || existsSync(join(projectDir, rel)));
  const stale = !!meta && String(meta.prompt ?? "") !== String(step.prompt ?? "");
  const byId = new Map<string, SceneStep>();
  for (const raw of scene.steps) {
    const st = raw as SceneStep;
    if ((st.action === "ai-gen-image" || st.action === "ai-gen-video") && st.id) byId.set(String(st.id), st);
  }
  const refsChanged: GeneratedStepStatus["refsChanged"] = [];
  const recorded: Array<Record<string, any>> = Array.isArray(meta?.refs) ? meta!.refs : [];
  for (const row of recorded) {
    const from = String(row?.from || "");
    const recordedSha = String(row?.sha256 || "");
    if (!from || !recordedSha) continue;
    const upstream = byId.get(from);
    if (!upstream) continue;
    const upstreamMeta = readGenMeta(projectDir, String(upstream.id || ""));
    const currentFile = String(upstreamMeta?.file || "");
    if (!currentFile) continue;
    const currentSha = sha256OfFile(projectDir, currentFile);
    if (currentSha && currentSha !== recordedSha) {
      refsChanged.push({ from, role: String(row?.role || "reference"), expected: recordedSha.slice(0, 10), current: currentSha.slice(0, 10) });
    }
  }
  if (meta && !present.length && !(meta.taskId && /PROCESS/i.test(String(meta.status)))) {
    warnings.push("no candidate files on disk (regenerate this step)");
  }
  if (stale) warnings.push("prompt changed since the candidates were generated (stale; regenerate to refresh)");
  if (refsChanged.length) warnings.push(`upstream reference changed: ${refsChanged.map((r) => `${r.from} (${r.role})`).join(", ")} (refsStale; recording can continue)`);
  return {
    id,
    action: (step.action === "ai-gen-video" ? "ai-gen-video" : "ai-gen-image") as GeneratedStepStatus["action"],
    kind,
    hasMeta: !!meta,
    hasCandidates: present.length > 0,
    candidateCount: present.length,
    pick: String(meta?.pick || step.pick || "c1"),
    file: meta?.file ? String(meta.file) : null,
    provider: String(meta?.provider || (meta?.mock ? "mock" : "")),
    mock: meta?.mock === true,
    stale,
    refsStale: refsChanged.length > 0,
    refsChanged,
    ...(meta?.taskId ? { videoTask: { taskId: String(meta.taskId), status: String(meta.status || "PROCESSING") } } : {}),
    ...(Number(meta?.lastRunMs) > 0 ? { lastRunMs: Number(meta.lastRunMs) } : {}),
    ...(Number(meta?.updatedAt) > 0 ? { updatedAt: Number(meta.updatedAt) } : {}),
    warnings,
  };
}

/** Freshness for every ai-gen step in a scene (record preflight + panel). */
export function generatedStepsStatus(projectDir: string, scene: DemoScene): GeneratedStepStatus[] {
  const out: GeneratedStepStatus[] = [];
  for (const raw of scene.steps) {
    const step = raw as SceneStep;
    const action = String(step.action || "");
    if (action !== "ai-gen-image" && action !== "ai-gen-video") continue;
    out.push(evaluateGeneratedStep(projectDir, scene, step));
  }
  return out;
}

/**
 * Render a contact sheet (one image) for a generated step's candidates.
 *
 * Videos contribute their first frame. Uses the portable ffmpeg and a scratch
 * directory of numbered copies so `tile` sees uniform inputs.
 */
export async function buildContactSheet(
  projectDir: string,
  scene: DemoScene,
  genId: string,
  opts: { ffmpeg?: string; thumbWidth?: number; columns?: number } = {},
): Promise<{ ok: boolean; file?: string; count: number; error?: string }> {
  const meta = readGenMeta(projectDir, genId);
  const candidates: string[] = Array.isArray(meta?.candidates) ? meta!.candidates.map(String) : [];
  const local = candidates.filter((rel) => rel && !/^https?:\/\//i.test(rel) && existsSync(join(projectDir, rel)));
  if (!local.length) return { ok: false, count: 0, error: "no local candidates to tile" };
  const ffmpeg = opts.ffmpeg || (await resolveBin("ffmpeg")) || "ffmpeg";
  const thumbWidth = Math.max(120, Math.min(640, Number(opts.thumbWidth) || 320));
  const columns = Math.max(1, Math.min(4, Number(opts.columns) || Math.ceil(Math.sqrt(local.length))));
  const rows = Math.ceil(local.length / columns);
  const scratch = join(projectDir, "assets", "gen", genId, ".contact-sheet");
  mkdirSync(scratch, { recursive: true });
  const { spawnP } = await import("./tools.ts");
  try {
    const frames: string[] = [];
    for (const [i, rel] of local.entries()) {
      const frame = join(scratch, `f-${String(i + 1).padStart(3, "0")}.png`);
      const src = join(projectDir, rel);
      const isVideo = /\.(mp4|webm|mov|mkv)$/i.test(rel) || String(meta?.kind || "") === "video";
      const args = isVideo
        ? ["-y", "-loglevel", "error", "-i", src, "-frames:v", "1", frame]
        : ["-y", "-loglevel", "error", "-i", src, "-frames:v", "1", frame];
      const r = await spawnP(ffmpeg, args, { timeoutMs: 30_000 });
      if (r.code !== 0) continue;
      frames.push(frame);
    }
    if (!frames.length) return { ok: false, count: 0, error: "ffmpeg could not extract any frame" };
    const out = `assets/gen/${genId}/contact-sheet.jpg`;
    const filter = `scale=${thumbWidth}:-1,tile=${columns}x${rows}:padding=6:margin=6:color=white`;
    const r = await spawnP(ffmpeg, [
      "-y", "-loglevel", "error", "-framerate", "1", "-i", join(scratch, "f-%03d.png"),
      "-vf", filter, "-frames:v", "1", "-q:v", "3", join(projectDir, out),
    ], { timeoutMs: 60_000 });
    if (r.code !== 0) return { ok: false, count: frames.length, error: r.stderr.slice(-300) };
    return { ok: true, file: out, count: frames.length };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

/**
 * One-shot recovery of cloud video tasks after a restart.
 *
 * Queries each pending zhipu task exactly once (no timer, no polling loop): the
 * panel calls /gen/recover on demand and the extension runs this once at
 * activation. Errors are warnings — a dead network must not break activation.
 */
export async function recoverPendingVideoTasks(
  projectDir: string,
  scene: DemoScene,
  opts: { configDir?: string; onWarning?: (msg: string) => void } = {},
): Promise<{ checked: number; updated: number }> {
  const steps = (scene.steps as SceneStep[]).filter((st) => st.action === "ai-gen-video" && st.id);
  let checked = 0;
  let updated = 0;
  for (const step of steps) {
    const meta = readGenMeta(projectDir, String(step.id));
    if (!meta?.taskId) continue;
    if (!/PROCESS|SUBMIT|PEND/i.test(String(meta.status || ""))) continue;
    checked += 1;
    try {
      const after = await queryZhipuVideo(scene, step, projectDir, { configDir: opts.configDir });
      if (after && String(after.status || "") !== String(meta.status || "")) updated += 1;
    } catch (e) {
      opts.onWarning?.(`video task ${String(step.id)}: recovery failed: ${String((e as Error)?.message || e)}`);
    }
  }
  return { checked, updated };
}
