/**
 * `POST /v1/images/generations` — OpenAI-shaped image generation.
 *
 * P1 delegates to the host's L1 image capability (`ctx.core.generateImages`),
 * which already covers pi's built-in image catalog plus providers other
 * extensions registered — no duplicated adapters in this extension.
 *
 * `response_format`:
 *   - `b64_json` (default): inline base64 in the response,
 *   - `url`: file written under `<stateDir>/images/` and served by the
 *     token-protected `files/images/<name>` route.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { GatewayError } from "./errors.ts";

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const SAFE_FILE = /^[A-Za-z0-9_-]{1,80}\.(png|jpg|jpeg|webp|gif)$/;

export interface ImagesInput {
  core: any;
  body: any;
  stateDir: string;
  /** Absolute prefix of this extension's API (no trailing slash, no /v1 segment). */
  publicBase: string;
  /** Forwarded only when the caller authenticated via ?token= (browser <img> cannot send headers). */
  queryToken?: string;
  /** provider/modelId for every available image model, used for bare-id matching. */
  listModels: () => Promise<any[]>;
}

interface ImageTarget {
  provider?: string;
  modelId?: string;
}

export async function resolveImageTarget(model: string, listModels: () => Promise<any[]>): Promise<ImageTarget> {
  const raw = String(model || "").trim();
  if (!raw) return {};
  const slash = raw.indexOf("/");
  if (slash > 0) {
    return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
  }
  const models = await listModels();
  const matches = models.filter((m) => m.id === raw);
  if (matches.length === 1) return { provider: matches[0].provider, modelId: matches[0].id };
  if (matches.length > 1) {
    throw new GatewayError(400, `image model id "${raw}" is ambiguous; qualify it as provider/model`, {
      code: "model_ambiguous",
      param: "model",
    });
  }
  const sample = models.slice(0, 6).map((m) => `${m.provider}/${m.id}`).join(", ");
  throw new GatewayError(404, `image model "${raw}" is not available. Known models: ${sample || "none"}`, {
    code: "model_not_found",
    param: "model",
  });
}

export async function generateImages(input: ImagesInput): Promise<any> {
  const { core, body, stateDir, publicBase } = input;
  if (typeof core?.generateImages !== "function") {
    throw new GatewayError(503, "host does not expose image generation (core.generateImages missing)", {
      type: "server_error",
      code: "image_generation_unavailable",
    });
  }
  const prompt = String(body?.prompt || "").trim();
  if (!prompt) throw new GatewayError(400, "prompt is required", { code: "invalid_request", param: "prompt" });

  const target = await resolveImageTarget(body?.model, input.listModels);
  const n = Number(body?.n);
  const count = Number.isFinite(n) && n > 0 ? Math.min(8, Math.round(n)) : 1;

  const refs = Array.isArray(body?.images)
    ? body.images
        .map((img: any) => ({
          mimeType: String(img?.mime_type || img?.mimeType || "image/png"),
          data: String(img?.b64_json || img?.data || ""),
        }))
        .filter((img: any) => img.data.length > 0)
        .slice(0, 4)
    : [];

  const result = await core.generateImages({
    ...(target.provider ? { provider: target.provider } : {}),
    ...(target.modelId ? { modelId: target.modelId } : {}),
    prompt,
    ...(refs.length ? { images: refs } : {}),
    n: count,
    ...(body?.size ? { size: String(body.size) } : {}),
    ...(body?.seed !== undefined ? { seed: Number(body.seed) } : {}),
    caller: "ai-model-gateway/images",
  });

  if (!result?.ok) {
    throw new GatewayError(502, String(result?.error || "image generation failed"), { code: "upstream_error" });
  }

  const format = String(body?.response_format || "b64_json");
  const data = (result.images || []).map((image: any) => {
    if (format === "url") {
      const ext = EXT_BY_MIME[String(image.mimeType)] || "png";
      const name = `${randomUUID()}.${ext}`;
      const dir = join(stateDir, "images");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), Buffer.from(String(image.data || ""), "base64"));
      const suffix = input.queryToken ? `?token=${encodeURIComponent(input.queryToken)}` : "";
      return { url: `${publicBase.replace(/\/+$/, "")}/files/images/${name}${suffix}` };
    }
    return { b64_json: String(image.data || ""), mime_type: String(image.mimeType || "image/png") };
  });

  return {
    created: Math.floor(Date.now() / 1000),
    model: result.model || String(body?.model || ""),
    data,
    ...(Array.isArray(result.texts) && result.texts.length ? { texts: result.texts } : {}),
  };
}

/** Path guard for the read-only image route. */
export function isSafeImageName(name: string): boolean {
  return SAFE_FILE.test(name) && !name.includes("..");
}

export function imageFilePath(stateDir: string, name: string): string {
  if (!isSafeImageName(name)) throw new GatewayError(404, "image not found", { code: "not_found" });
  return join(stateDir, "images", name);
}
