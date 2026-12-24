/**
 * aiti-model-gateway — export pi-web's configured models as an OpenAI-compatible API.
 *
 * Motivation: a user picks a model inside pi-web; an external agent CLI (qodercli,
 * codex-like tools, anything speaking the OpenAI protocol) should be able to use
 * that same model without ever seeing the real provider or its credential.
 *
 * Endpoints (prefix /api/extensions/aiti-model-gateway, dev adds /dev):
 *   GET  health                     liveness + auth mode (no token required)
 *   GET  v1/models                  configured chat models (+ image models)
 *   POST v1/chat/completions        streaming + non-streaming, tools supported
 *   POST v1/images/generations      OpenAI-shaped image generation
 *   GET  v1/files/images/<name>     file output for response_format:"url"
 *   *    v1/embeddings|responses|messages|completions   → 501 with a standard envelope
 *   GET  admin/tokens               token list (never the secret)
 *   POST admin/tokens {name}        create a token (plaintext returned once)
 *   DELETE admin/tokens/<id>        revoke
 *   GET  admin/usage                gateway traffic aggregated from the host ledger
 *   GET  admin/config               aliases / requireToken / limits
 *   POST admin/config               update them
 *
 * Data: tokens.json + gateway.json in configDir; generated image files in stateDir.
 * Accounting: written into the host's globalThis ledger (see server/usage.ts).
 */

import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";

import { GatewayError, errorPayload, notImplemented } from "./server/errors.ts";
import { envNumber, readGatewayConfig, writeGatewayConfig, type GatewayConfig } from "./server/config.ts";
import { listChatModels, MODELS_PATH, resolveModel, getRegistry } from "./server/sdk.ts";
import { completionPayload, parseChatRequest, textOfBlocks, toolCallsOf } from "./server/openai.ts";
import { collectCompletion, SSE_HEADERS, streamToSSE } from "./server/stream.ts";
import { authState, createToken, listTokens, revokeToken, verifyToken } from "./server/auth.ts";
import { readUsageTail, recordGatewayUsage, setIngestSource, setUsageStateDir } from "./server/usage.ts";
import { errorPayloadFor, messagePayload, parseMessagesRequest, streamToAnthropicSSE } from "./server/anthropic.ts";
import {
  errorPayloadFor as responsesErrorPayload,
  parseResponsesRequest,
  responsePayload,
  streamToResponsesSSE,
} from "./server/responses.ts";
import type { GatewayUsageRow } from "./server/usage.ts";
import { generateImages, imageFilePath } from "./server/images.ts";
import {
  GEMINI_SSE_HEADERS,
  geminiErrorBody,
  geminiModelsPayload,
  parseGeminiPath,
  parseGeminiRequest,
  streamToGeminiSSE,
  toGeminiResponse,
} from "./server/gemini.ts";

let configDir = "";
let stateDir = "";
let core: any = null;
let activeRequests = 0;
let servicesCtx: any = null;

// Single source of truth: package.json (deployed next to index.ts). The extension
// version gate forbids a hand-written `version:` field on the entry object.
const API_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || "0.0.0");
  } catch {
    return "0.0.0";
  }
})();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

async function readJson(req: Request): Promise<any> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new GatewayError(400, "request body is not valid JSON", { code: "invalid_json" });
  }
}

function presentedToken(req: Request): string {
  const authorization = req.headers.get("authorization") || "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (bearer) return bearer[1].trim();
  const apiKey = req.headers.get("x-api-key");
  if (apiKey) return apiKey.trim();
  // Gemini-style transports (@google/genai sends x-goog-api-key).
  // Credentials are accepted in headers only — never in URL query parameters, which
  // leak into access logs, browser history, and referrer headers.
  const googKey = req.headers.get("x-goog-api-key");
  if (googKey && googKey.trim()) return googKey.trim();
  return "";
}

/** Browser cross-site guard for admin routes (also effective when API_ALLOW_ORIGINS=*). */
function isSameOriginRequest(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site === "cross-site") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true; // non-browser client (local panel/CLI/extension fetch)
  if (origin === "null") return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const hosts = [req.headers.get("host"), req.headers.get("x-forwarded-host")]
      .filter(Boolean)
      .map((value) => String(value).split(",")[0].trim().toLowerCase());
    return hosts.includes(originHost);
  } catch {
    return false;
  }
}

interface Authenticated {
  tokenName: string;
  open: boolean;
  /** Usage classification for accounting (see server/usage.ts). */
  subject: "agent" | "external";
}

function authenticate(req: Request, allowBootstrap: boolean): Authenticated {
  const cfg = readGatewayConfig(configDir);
  const state = authState(configDir, cfg.requireToken);
  if (!state.requireToken) return { tokenName: "open", open: true, subject: "external" };
  const raw = presentedToken(req);
  if (raw) {
    const row = verifyToken(configDir, raw);
    if (row) return { tokenName: row.name || row.id, open: false, subject: row.subject === "agent" ? "agent" : "external" };
    throw new GatewayError(401, "invalid API key", { type: "authentication_error", code: "invalid_api_key" });
  }
  if (allowBootstrap) return { tokenName: "bootstrap", open: false, subject: "external" };
  throw new GatewayError(401, "missing API key: send Authorization: Bearer <token> (create one via POST admin/tokens)", {
    type: "authentication_error",
    code: "missing_api_key",
  });
}

function concurrencyLimit(): number {
  return envNumber("AITI_MODEL_GATEWAY_MAX_CONCURRENCY") ?? readGatewayConfig(configDir).maxConcurrency ?? 8;
}

function requestTimeout(): number {
  return envNumber("AITI_MODEL_GATEWAY_TIMEOUT_MS") ?? readGatewayConfig(configDir).timeoutMs ?? 300_000;
}

/** Upstream errors that mean "this provider cannot serve, try another model". */
const PROVIDER_UNAVAILABLE_RE = /Provider is not configured|no credentials|model-not-found/i;

async function withProviderFallback<T>(first: () => Promise<T>, retryWithFallback: (() => Promise<T>) | null): Promise<T> {
  try {
    return await first();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (retryWithFallback && PROVIDER_UNAVAILABLE_RE.test(message)) {
      console.warn(`[aiti-model-gateway] provider unavailable (${message.slice(0, 90)}) → retrying with the fallback model`);
      return await retryWithFallback();
    }
    throw e;
  }
}

/** Open a stream against the configured fallback model (same context/options). */
async function openFallbackStream(
  registry: any,
  cfg: GatewayConfig,
  context: Record<string, unknown>,
  options: Record<string, unknown>,
  signal: AbortSignal,
): Promise<AsyncIterable<any> | null> {
  const ref = String(cfg.fallbackModel || "").trim();
  if (!ref) return null;
  try {
    const resolved = await resolveModel(ref, cfg.aliases ?? {});
    return registry.streamSimple(resolved.model, context as never, { ...options, sessionId: randomUUID(), signal });
  } catch (e) {
    console.warn(`[aiti-model-gateway] fallback model "${ref}" unusable:`, e instanceof Error ? e.message : e);
    return null;
  }
}

async function handleChat(req: Request, caller: Authenticated, release: () => void): Promise<Response> {
  const body = await readJson(req);
  const cfg = readGatewayConfig(configDir);
  const resolved = await resolveModel(String(body?.model ?? ""), cfg.aliases ?? {}, cfg.fallbackModel);
  const parsed = parseChatRequest(body, resolved.model);
  // OpenAI semantics: responses echo the model string from the request, which also
  // keeps aliased model names opaque (the log line carries the resolved ref).
  const requestedModel = String(body?.model || "").trim() || resolved.ref;

  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeout());
  const startedAt = Date.now();

  // Exactly-once terminal cleanup: clears the abort timer and releases the concurrency
  // slot. For streaming this fires when the SSE stream reaches ANY terminal state (done,
  // error, truncated, throw, client disconnect) — not when the Response object returns.
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    release();
  };

  const recordUsage = (message: any) => {
    const usage = message?.usage;
    const row: GatewayUsageRow = {
      token: caller.tokenName,
      subject: caller.subject,
      ts: Date.now(),
      provider: String(resolved.model.provider || "?"),
      model: String(resolved.model.id || "?"),
      input: Number(usage?.input) || 0,
      output: Number(usage?.output) || 0,
      cacheRead: Number(usage?.cacheRead) || 0,
      cacheWrite: Number(usage?.cacheWrite) || 0,
      reasoning: Number(usage?.reasoning) || 0,
      totalTokens: Number(usage?.totalTokens) || 0,
      costTotal: Number(usage?.cost?.total) || 0,
    };
    recordGatewayUsage([row]);
    const elapsed = Date.now() - startedAt;
    console.log(`[aiti-model-gateway] ${caller.tokenName}(${caller.subject}) ${resolved.ref} stream=${parsed.stream} tools=${parsed.tools?.length ?? 0} ${elapsed}ms ok`);
  };

  const warningsHeader: Record<string, string> = parsed.warnings.length
    ? { "x-gateway-warnings": parsed.warnings.join("; ").slice(0, 900) }
    : {};

  try {
    const registry = await getRegistry();
    // streamSimple (not stream) is what accepts the provider-neutral knobs we need:
    // `reasoning` and `toolChoice` only exist on SimpleStreamOptions.
    const openStream = (options: Record<string, unknown> = parsed.options) => registry.streamSimple(
      resolved.model,
      {
        ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
        messages: parsed.messages,
        ...(parsed.tools ? { tools: parsed.tools } : {}),
      },
      {
        ...options,
        ...(parsed.toolChoice ? { toolChoice: parsed.toolChoice } : {}),
        sessionId: randomUUID(),
        signal: controller.signal,
      },
    );

    // Reasoning-heavy models can burn a small client budget before any visible token
    // (finish_reason "length", empty content). The retry gets a larger budget — but only
    // when the client set one at all: overriding a missing maxTokens with a fixed number
    // could SHRINK the model's much larger default budget.
    const retryOptions: Record<string, unknown> = { ...parsed.options };
    const clientBudget = Number(parsed.options.maxTokens) || 0;
    if (clientBudget > 0) retryOptions.maxTokens = Math.max(clientBudget * 4, 1024);

    // Providers occasionally return an empty turn (observed with reasoning models and
    // with transient upstream hiccups). Agents treat an empty completion as a hard
    // failure, so the gateway retries once while nothing has been sent downstream.
    const isEmptyTurn = (message: any) => textOfBlocks(message?.content) === "" && toolCallsOf(message?.content).length === 0;

    // Read until the first payload-bearing event or a terminal event, buffering everything
    // consumed. Only then is "empty turn" knowable: the first event of a response is always
    // `start`, so peeking one event would never see the empty `done` some providers return.
    // Thinking deltas are not payload: the gateway hides them by default, so a turn that
    // only "said" something internally is an empty turn for the client.
    //
    // While peeking, NOTHING has been written to the client yet — so terminal outcomes are
    // raised as real HTTP errors (502) instead of in-stream error frames: most OpenAI SDKs
    // do not parse `data:{"error":...}` frames and would surface a silent empty reply.
    async function peekMeaningful(events: AsyncIterable<any>): Promise<{
      buffered: any[];
      iterator: any;
      kind: "payload" | "empty" | "error" | "ended";
      detail?: string;
    }> {
      const iterator = (events as any)[Symbol.asyncIterator]();
      const buffered: any[] = [];
      for (;;) {
        const next = await iterator.next();
        if (next.done) return { buffered, iterator, kind: "ended" };
        const event = next.value;
        buffered.push(event);
        if (["text_delta", "toolcall_start", "toolcall_delta", "toolcall_end"].includes(event?.type)) {
          return { buffered, iterator, kind: "payload" };
        }
        if (event?.type === "done") {
          return isEmptyTurn(event.message)
            ? { buffered, iterator, kind: "empty" }
            : { buffered, iterator, kind: "payload" };
        }
        if (event?.type === "error") {
          return {
            buffered,
            iterator,
            kind: "error",
            detail: String(event.error?.errorMessage || event.reason || "upstream provider error"),
          };
        }
      }
    }

    async function* replayBuffered(buffered: any[], iterator: any) {
      for (const event of buffered) yield event;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    }

    if (parsed.stream) {
      const streamContext = {
        ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
        messages: parsed.messages,
        ...(parsed.tools ? { tools: parsed.tools } : {}),
      };
      const fallbackPeek = () => openFallbackStream(registry, cfg, streamContext, parsed.options, controller.signal)
        .then((fb) => (fb ? peekMeaningful(fb) : null));
      let peeked = await withProviderFallback(
        async () => {
          const first = await peekMeaningful(openStream());
          if (first.kind === "error") {
            // Surface it so the fallback wrapper can retry with another model.
            throw new GatewayError(502, `upstream provider error: ${first.detail}`, { code: "upstream_error" });
          }
          if (first.kind === "empty") {
            console.warn(`[aiti-model-gateway] empty streaming turn from ${resolved.ref}; retrying once`);
            const second = await peekMeaningful(openStream(retryOptions));
            if (second.kind === "error") throw new GatewayError(502, `upstream provider error: ${second.detail}`, { code: "upstream_error" });
            return second;
          }
          return first;
        },
        async () => {
          const fb = await fallbackPeek();
          if (!fb) throw new GatewayError(502, "upstream provider unavailable and no fallback model configured", { code: "upstream_error" });
          return fb;
        },
      );
      // Nothing sent yet ⇒ terminal outcomes are HTTP errors, not in-stream frames.
      if (peeked.kind === "error") {
        throw new GatewayError(502, `upstream provider error: ${peeked.detail}`, { code: "upstream_error" });
      }
      if (peeked.kind !== "payload") {
        throw new GatewayError(502, "upstream provider returned an empty completion twice", { code: "upstream_error" });
      }
      const events = replayBuffered(peeked.buffered, peeked.iterator);

      const stream = streamToSSE({
        events,
        id,
        created,
        model: requestedModel,
        includeUsage: parsed.includeUsage,
        emitReasoning: process.env.AITI_MODEL_GATEWAY_EMIT_REASONING === "1",
        signal: controller.signal,
        onCancel: () => controller.abort(),
        onDone: (message) => recordUsage(message),
        onSettled: settle,
      });
      return new Response(stream, { status: 200, headers: { ...SSE_HEADERS, ...warningsHeader } });
    }

    let assistant: any;
    try {
      assistant = await collectCompletion(openStream());
      if (isEmptyTurn(assistant)) {
        console.warn(`[aiti-model-gateway] empty turn from ${resolved.ref}; retrying once`);
        assistant = await collectCompletion(openStream(retryOptions));
      }
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      // Network drops and similar raw failures surface as upstream errors, not 500s.
      throw new GatewayError(502, `upstream provider error: ${e instanceof Error ? e.message : String(e)}`, { code: "upstream_error" });
    }
    recordUsage(assistant);
    settle();
    return json(completionPayload({ id, created, model: requestedModel, assistant }), 200, warningsHeader);
  } catch (e) {
    // Setup-phase failure (resolve/parse/stream open): the stream never started, so the
    // terminal cleanup must happen here — the route handler does not retry.
    settle();
    throw e;
  } finally {
    if (!settled) {
      // Defensive: settle() covers every path above; this only guards refactors.
      settle();
    }
  }
}

async function handleModels(url: URL, reqHeaders: Headers): Promise<Response> {
  const kind = String(url.searchParams.get("kind") || "").trim();
  const created = Math.floor(Date.now() / 1000);
  const chat = await listChatModels(url.searchParams.get("all") !== "1");
  const data: any[] = chat.map((model) => ({
    id: `${model.provider}/${model.id}`,
    object: "model",
    created,
    owned_by: model.provider,
    name: model.name,
    // Advanced config travels with the catalog so a client never has to guess (and
    // silently downgrade to a 200k window / 8k output assumption).
    context_window: model.contextWindow,
    max_tokens: model.maxTokens,
    ...(Array.isArray(model.input) ? { input_modalities: model.input } : {}),
    ...(model.cost ? { cost: model.cost } : {}),
    ...(model.reasoning ? { reasoning: true } : {}),
  }));

  if (kind !== "chat") {
    // Image models the host knows (built-in catalog + extension registrations).
    try {
      const images = typeof core?.listImageModels === "function" ? await core.listImageModels() : [];
      for (const model of images) {
        data.push({
          id: `${model.provider}/${model.id}`,
          object: "model",
          created,
          owned_by: model.provider,
          name: model.name,
          kind: "image",
          available: model.available !== false,
        });
      }
    } catch (e) {
      console.warn(`[aiti-model-gateway] listImageModels failed: ${String((e as Error)?.message || e)}`);
    }
  }

  // Claude Code's gateway model discovery (CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY)
  // speaks the Anthropic models shape; answer in kind when the client asks for it.
  if (String(reqHeaders.get?.("anthropic-version") || "") || String(reqHeaders.get?.("x-api-key") || "")) {
    return json({
      data: data.map((m) => ({ type: "model", id: m.id, display_name: m.name || m.id, created_at: new Date(created * 1000).toISOString() })),
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data.at(-1)?.id ?? null,
    });
  }
  return json({ object: "list", data });
}

function handleImageFile(name: string): Response {
  const file = imageFilePath(stateDir, name);
  if (!existsSync(file)) throw new GatewayError(404, "image not found", { code: "not_found" });
  const stat = statSync(file);
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "image/png";
  const body = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: { "content-type": type, "content-length": String(stat.size), "cache-control": "public, max-age=3600" },
  });
}

async function handleTokens(req: Request, rest: string[]): Promise<Response> {
  const method = req.method.toUpperCase();
  if (rest.length === 0) {
    if (method === "GET") return json({ object: "list", data: listTokens(configDir) });
    if (method === "POST") {
      return (async () => {
        const body = await readJson(req);
        const name = String(body?.name || `token-${new Date().toISOString().slice(0, 10)}`);
        const created = createToken(configDir, name, body?.subject === "agent" ? "agent" : "external");
        return json({
          ok: true,
          id: created.row.id,
          name: created.row.name,
          subject: created.row.subject,
          prefix: created.row.prefix,
          token: created.token,
          notice: "store this token now — only its hash is kept",
        });
      })();
    }
    throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
  }
  const id = rest[0];
  if (method === "DELETE") {
    const revoked = revokeToken(configDir, id);
    if (!revoked) throw new GatewayError(404, `token ${id} not found or already revoked`, { code: "not_found" });
    return json({ ok: true, id, revokedAt: Date.now() });
  }
  throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
}

async function handleConfig(req: Request): Promise<Response> {
  const method = req.method.toUpperCase();
  if (method === "GET") {
    return json({ ok: true, config: readGatewayConfig(configDir), configPath: join(configDir, "gateway.json"), modelsPath: MODELS_PATH });
  }
  if (method === "POST" || method === "PUT") {
    return (async () => {
      const body = await readJson(req);
      const current = readGatewayConfig(configDir);
      const next = {
        version: 1 as const,
        requireToken: body.requireToken === undefined ? current.requireToken : body.requireToken === true,
        aliases: body.aliases === undefined
          ? current.aliases
          : Object.fromEntries(Object.entries(body.aliases || {}).map(([k, v]) => [String(k), String(v)])),
        maxConcurrency: body.maxConcurrency === undefined ? current.maxConcurrency : Number(body.maxConcurrency),
        timeoutMs: body.timeoutMs === undefined ? current.timeoutMs : Number(body.timeoutMs),
        // Foreign model names (devin sends its own, codex rewrites, …) fall back here.
        fallbackModel: body.fallbackModel === undefined ? current.fallbackModel : String(body.fallbackModel || "").trim() || undefined,
      };
      writeGatewayConfig(configDir, next);
      return json({ ok: true, config: readGatewayConfig(configDir) });
    })();
  }
  throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
}

function normalizeRoute(path: string[]): { route: string; rest: string[] } {
  const segments = path.map(String);
  // Accept both `/v1/chat/completions` (standard base_url ".../v1") and
  // `/chat/completions` (base_url without the version suffix).
  if (segments[0] === "v1") {
    const rest = segments.slice(1);
    return { route: rest.join("/"), rest };
  }
  return { route: segments.join("/"), rest: segments };
}

/**
 * OpenAI Responses handler (codex's protocol). Same pipeline as the other surfaces: one
 * model resolution, one empty-turn retry, one accounting path — only the wire differs.
 */
async function handleResponses(req: Request, caller: Authenticated, release: () => void): Promise<Response> {
  const body = await readJson(req);
  const cfg = readGatewayConfig(configDir);
  const resolved = await resolveModel(String(body?.model ?? ""), cfg.aliases ?? {}, cfg.fallbackModel);
  const parsed = parseResponsesRequest(body, resolved.model);
  const requestedModel = String(body?.model || "").trim() || resolved.ref;

  const id = `resp_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeout());
  const startedAt = Date.now();
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    release();
  };

  const recordUsage = (message: any) => {
    const usage = message?.usage;
    recordGatewayUsage([{
      token: caller.tokenName,
      subject: caller.subject,
      ts: Date.now(),
      provider: String(resolved.model.provider || "?"),
      model: String(resolved.model.id || "?"),
      input: Number(usage?.input) || 0,
      output: Number(usage?.output) || 0,
      cacheRead: Number(usage?.cacheRead) || 0,
      cacheWrite: Number(usage?.cacheWrite) || 0,
      reasoning: Number(usage?.reasoning) || 0,
      totalTokens: Number(usage?.totalTokens) || 0,
      costTotal: Number(usage?.cost?.total) || 0,
    }]);
    console.log(`[aiti-model-gateway] ${caller.tokenName}(${caller.subject}) ${resolved.ref} responses stream=${parsed.stream} ${Date.now() - startedAt}ms ok`);
  };

  try {
    const registry = await getRegistry();
    const openStream = (options: Record<string, unknown> = parsed.options) => registry.streamSimple(
      resolved.model,
      {
        ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
        messages: parsed.messages,
        ...(parsed.tools ? { tools: parsed.tools } : {}),
      },
      { ...options, sessionId: randomUUID(), signal: controller.signal },
    );

    const retryOptions: Record<string, unknown> = { ...parsed.options };
    const clientBudget = Number(parsed.options.maxTokens) || 0;
    if (clientBudget > 0) retryOptions.maxTokens = Math.max(clientBudget * 4, 1024);
    const isEmptyTurn = (message: any) => textOfBlocks(message?.content) === "" && toolCallsOf(message?.content).length === 0;

    async function peekMeaningful(events: AsyncIterable<any>) {
      const iterator = (events as any)[Symbol.asyncIterator]();
      const buffered: any[] = [];
      for (;;) {
        const next = await iterator.next();
        if (next.done) return { buffered, iterator, kind: "ended" as const };
        const event = next.value;
        buffered.push(event);
        if (["text_delta", "toolcall_start", "toolcall_delta", "toolcall_end"].includes(event?.type)) {
          return { buffered, iterator, kind: "payload" as const };
        }
        if (event?.type === "done") {
          return isEmptyTurn(event.message)
            ? { buffered, iterator, kind: "empty" as const }
            : { buffered, iterator, kind: "payload" as const };
        }
        if (event?.type === "error") {
          return { buffered, iterator, kind: "error" as const, detail: String(event.error?.errorMessage || event.reason || "upstream provider error") };
        }
      }
    }

    async function* replayBuffered(buffered: any[], iterator: any) {
      for (const event of buffered) yield event;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    }

    if (parsed.stream) {
      let peeked = await peekMeaningful(openStream());
      if (peeked.kind === "empty") peeked = await peekMeaningful(openStream(retryOptions));
      if (peeked.kind === "error") {
        throw new GatewayError(502, `upstream provider error: ${peeked.detail}`, { code: "upstream_error" });
      }
      if (peeked.kind !== "payload") {
        throw new GatewayError(502, "upstream provider returned an empty completion twice", { code: "upstream_error" });
      }
      const stream = streamToResponsesSSE({
        events: replayBuffered(peeked.buffered, peeked.iterator),
        id,
        model: requestedModel,
        created,
        signal: controller.signal,
        onCancel: () => controller.abort(),
        onDone: (message) => recordUsage(message),
        onSettled: settle,
      });
      return new Response(stream, {
        status: 200,
        headers: { ...SSE_HEADERS, ...(parsed.warnings.length ? { "x-gateway-warnings": parsed.warnings.join("; ").slice(0, 900) } : {}) },
      });
    }

    let assistant: any;
    try {
      assistant = await collectCompletion(openStream());
      if (isEmptyTurn(assistant)) assistant = await collectCompletion(openStream(retryOptions));
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      throw new GatewayError(502, `upstream provider error: ${e instanceof Error ? e.message : String(e)}`, { code: "upstream_error" });
    }
    recordUsage(assistant);
    settle();
    return json(responsePayload({ id, model: requestedModel, assistant, created }), 200,
      parsed.warnings.length ? { "x-gateway-warnings": parsed.warnings.join("; ").slice(0, 900) } : {});
  } catch (e) {
    settle();
    throw e;
  } finally {
    if (!settled) settle();
  }
}

/**
 * Anthropic Messages protocol handler (mirrors handleChat's shape: same model
 * resolution, same single empty-turn retry, same upstream error mapping — only the
 * wire format differs).
 */
async function handleMessages(req: Request, caller: Authenticated, release: () => void): Promise<Response> {
  const body = await readJson(req);
  const cfg = readGatewayConfig(configDir);
  const resolved = await resolveModel(String(body?.model ?? ""), cfg.aliases ?? {}, cfg.fallbackModel);
  const parsed = parseMessagesRequest(body, resolved.model);
  const requestedModel = String(body?.model || "").trim() || resolved.ref;

  const id = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeout());
  const startedAt = Date.now();
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    release();
  };

  const recordUsage = (message: any) => {
    const usage = message?.usage;
    recordGatewayUsage([{
      token: caller.tokenName,
      subject: caller.subject,
      ts: Date.now(),
      provider: String(resolved.model.provider || "?"),
      model: String(resolved.model.id || "?"),
      input: Number(usage?.input) || 0,
      output: Number(usage?.output) || 0,
      cacheRead: Number(usage?.cacheRead) || 0,
      cacheWrite: Number(usage?.cacheWrite) || 0,
      reasoning: Number(usage?.reasoning) || 0,
      totalTokens: Number(usage?.totalTokens) || 0,
      costTotal: Number(usage?.cost?.total) || 0,
    }]);
    console.log(`[aiti-model-gateway] ${caller.tokenName}(${caller.subject}) ${resolved.ref} anthropic stream=${parsed.stream} ${Date.now() - startedAt}ms ok`);
  };

  try {
    const registry = await getRegistry();
    const openStream = (options: Record<string, unknown> = parsed.options) => registry.streamSimple(
      resolved.model,
      {
        ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
        messages: parsed.messages,
        ...(parsed.tools ? { tools: parsed.tools } : {}),
      },
      { ...options, sessionId: randomUUID(), signal: controller.signal },
    );

    const retryOptions: Record<string, unknown> = { ...parsed.options };
    const clientBudget = Number(parsed.options.maxTokens) || 0;
    if (clientBudget > 0) retryOptions.maxTokens = Math.max(clientBudget * 4, 1024);
    const isEmptyTurn = (message: any) => textOfBlocks(message?.content) === "" && toolCallsOf(message?.content).length === 0;

    async function peekMeaningful(events: AsyncIterable<any>) {
      const iterator = (events as any)[Symbol.asyncIterator]();
      const buffered: any[] = [];
      for (;;) {
        const next = await iterator.next();
        if (next.done) return { buffered, iterator, kind: "ended" as const };
        const event = next.value;
        buffered.push(event);
        if (["text_delta", "toolcall_start", "toolcall_delta", "toolcall_end"].includes(event?.type)) {
          return { buffered, iterator, kind: "payload" as const };
        }
        if (event?.type === "done") {
          return isEmptyTurn(event.message)
            ? { buffered, iterator, kind: "empty" as const }
            : { buffered, iterator, kind: "payload" as const };
        }
        if (event?.type === "error") {
          return { buffered, iterator, kind: "error" as const, detail: String(event.error?.errorMessage || event.reason || "upstream provider error") };
        }
      }
    }

    async function* replayBuffered(buffered: any[], iterator: any) {
      for (const event of buffered) yield event;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    }

    if (parsed.stream) {
      let peeked = await peekMeaningful(openStream());
      if (peeked.kind === "empty") peeked = await peekMeaningful(openStream(retryOptions));
      if (peeked.kind === "error") {
        throw new GatewayError(502, `upstream provider error: ${peeked.detail}`, { code: "upstream_error" });
      }
      if (peeked.kind !== "payload") {
        throw new GatewayError(502, "upstream provider returned an empty completion twice", { code: "upstream_error" });
      }
      const stream = streamToAnthropicSSE({
        events: replayBuffered(peeked.buffered, peeked.iterator),
        id,
        model: requestedModel,
        signal: controller.signal,
        onCancel: () => controller.abort(),
        onDone: (message) => recordUsage(message),
        onSettled: settle,
      });
      return new Response(stream, {
        status: 200,
        headers: { ...SSE_HEADERS, ...(parsed.warnings.length ? { "x-gateway-warnings": parsed.warnings.join("; ").slice(0, 900) } : {}) },
      });
    }

    let assistant: any;
    try {
      assistant = await collectCompletion(openStream());
      if (isEmptyTurn(assistant)) assistant = await collectCompletion(openStream(retryOptions));
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      throw new GatewayError(502, `upstream provider error: ${e instanceof Error ? e.message : String(e)}`, { code: "upstream_error" });
    }
    recordUsage(assistant);
    settle();
    return json(messagePayload({ id, model: requestedModel, assistant }), 200,
      parsed.warnings.length ? { "x-gateway-warnings": parsed.warnings.join("; ").slice(0, 900) } : {});
  } catch (e) {
    settle();
    throw e;
  } finally {
    if (!settled) settle();
  }
}

/**
 * Gemini surface (gemini-cli and anything on @google/genai): the model segment may contain
 * slashes (pi refs), so the action is split off the last colon rather than by path segments.
 */
async function handleGemini(req: Request, caller: Authenticated, release: () => void, info: { model: string; stream: boolean }): Promise<Response> {
  const cfg = readGatewayConfig(configDir);
  const resolved = await resolveModel(info.model, cfg.aliases ?? {}, cfg.fallbackModel);
  const body = req.method === "POST" ? await readJson(req) : {};
  const parsed = parseGeminiRequest(body, resolved.model, { stream: info.stream });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeout());
  const startedAt = Date.now();
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    release();
  };
  const recordUsage = (message: any) => {
    const usage = message?.usage;
    recordGatewayUsage([{
      token: caller.tokenName,
      subject: caller.subject,
      ts: Date.now(),
      provider: String(resolved.model.provider || "?"),
      model: String(resolved.model.id || "?"),
      input: Number(usage?.input) || 0,
      output: Number(usage?.output) || 0,
      cacheRead: Number(usage?.cacheRead) || 0,
      cacheWrite: Number(usage?.cacheWrite) || 0,
      reasoning: Number(usage?.reasoning) || 0,
      totalTokens: Number(usage?.totalTokens) || 0,
      costTotal: Number(usage?.cost?.total) || 0,
    }]);
    console.log(`[aiti-model-gateway] ${caller.tokenName}(${caller.subject}) ${resolved.ref} gemini stream=${parsed.stream} ${Date.now() - startedAt}ms ok`);
  };

  try {
    const registry = await getRegistry();

    const openStream = (options: Record<string, unknown> = parsed.options) => registry.streamSimple(
      resolved.model,
      {
        ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
        messages: parsed.messages,
        ...(parsed.tools ? { tools: parsed.tools } : {}),
      },
      { ...options, sessionId: randomUUID(), signal: controller.signal },
    );

    const retryOptions: Record<string, unknown> = { ...parsed.options };
    const clientBudget = Number(parsed.options.maxTokens) || 0;
    if (clientBudget > 0) retryOptions.maxTokens = Math.max(clientBudget * 4, 1024);
    const isEmpty = (message: any) => textOfBlocks(message?.content) === "" && toolCallsOf(message?.content).length === 0;
    const warnings = parsed.warnings.length ? { "x-gateway-warnings": parsed.warnings.join("; ").slice(0, 900) } : {};

    if (!parsed.stream) {
      let message = await collectCompletion(openStream());
      if (isEmpty(message)) message = await collectCompletion(openStream(retryOptions));
      recordUsage(message);
      settle();
      return json(toGeminiResponse(message, { model: resolved.ref }), 200, warnings);
    }

    // Streaming: peek far enough to detect an empty turn (same guard as the OpenAI surface),
    // then replay the buffered events into the Gemini SSE serializer.
    const isPayload = (event: any) => ["text_delta", "toolcall_start", "toolcall_delta", "toolcall_end"].includes(event?.type);
    let buffered: any[] = [];
    let detail = "";
    const scan = async (iterator: any): Promise<"payload" | "empty" | "ended" | "error"> => {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return "ended";
        const event = next.value;
        buffered.push(event);
        if (isPayload(event)) return "payload";
        if (event?.type === "error") {
          detail = String(event.error?.errorMessage || event.reason || "upstream provider error");
          return "error";
        }
        if (event?.type === "done") return isEmpty(event.message) ? "empty" : "payload";
      }
    };

    let streamIterator = (openStream() as any)[Symbol.asyncIterator]();
    let decision = await scan(streamIterator);
    if (decision === "empty") {
      streamIterator = (openStream(retryOptions) as any)[Symbol.asyncIterator]();
      buffered = [];
      decision = await scan(streamIterator);
      if (decision === "empty") decision = "ended";
    }
    if (decision === "error") {
      settle();
      return json(geminiErrorBody(502, `upstream provider error: ${detail}`, "upstream_error"), 502);
    }
    if (decision === "ended") {
      settle();
      return json(geminiErrorBody(502, "upstream provider returned an empty completion twice", "upstream_error"), 502);
    }

    const replay = (async function* () {
      for (const event of buffered) yield event;
      for (;;) {
        const next = await streamIterator.next();
        if (next.done) return;
        yield next.value;
      }
    })();

    const stream = streamToGeminiSSE({
      events: replay,
      model: resolved.ref,
      signal: controller.signal,
      onCancel: () => controller.abort(),
      onDone: (message) => recordUsage(message),
      onSettled: settle,
    });
    return new Response(stream, { status: 200, headers: { ...GEMINI_SSE_HEADERS, ...warnings } });
  } catch (error) {
    settle();
    throw error;
  }
}

async function handleApi(req: Request, path: string[], url: URL): Promise<Response> {
  // Gemini REST surface: /v1beta/models/<model>:<action> (optionally under /gemini/).
  const geminiSurface = parseGeminiPath(path.map(String).join("/").replace(/^gemini\//, ""));
  if (geminiSurface) {
    if (req.method !== "POST") throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
    const geminiState = authState(configDir, readGatewayConfig(configDir).requireToken);
    const geminiCaller = geminiState.requireToken
      ? authenticate(req, false)
      : { tokenName: "open", open: true, subject: "external" as const };
    const geminiLimit = concurrencyLimit();
    if (activeRequests >= geminiLimit) {
      throw new GatewayError(429, `too many concurrent requests (limit ${geminiLimit}); retry shortly`, { type: "rate_limit_error", code: "rate_limit_exceeded" });
    }
    activeRequests++;
    return await handleGemini(req, geminiCaller, () => { activeRequests--; }, {
      model: geminiSurface.model,
      stream: geminiSurface.action === "streamGenerateContent",
    });
  }

  const { route, rest } = normalizeRoute(path);

  if (route === "health") {
    const cfg = readGatewayConfig(configDir);
    const state = authState(configDir, cfg.requireToken);
    let modelCount: number | null = null;
    try { modelCount = (await listChatModels()).length; } catch { modelCount = null; }
    return json({
      ok: true,
      version: API_VERSION,
      auth: state.requireToken ? "token" : "open",
      tokens: state.tokens.length,
      models: modelCount,
      modelsPath: MODELS_PATH,
      imageGeneration: typeof core?.generateImages === "function",
    });
  }

  // Image files returned by response_format:"url" are addressed by an unguessable
  // random filename (capability URL): browser <img> tags cannot send an Authorization
  // header, and the gateway token must never be placed in a URL query string.
  if (route.startsWith("files/images/")) {
    if (req.method !== "GET") throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
    return handleImageFile(rest.slice(2).join("/"));
  }

  // ── Two auth planes ──
  // admin/* (token/config/usage management): trusts the HOST-layer auth only. AI/web
  // requests reach pi-web through the operator's login layer (service-tunnels, Authelia,
  // or PI_WEB_PASSWORD) and the host isApiRequestAllowed gate; requiring a gateway token
  // here would force the panel into paste-a-token flows for no added protection. Gateway
  // tokens gate the DATA surface (v1/*) that external agents use — that is where
  // untrusted clients are.
  const isAdminRoute = route.startsWith("admin/");
  // Admin routes rely on the host-layer login (proxy / PI_WEB_PASSWORD) instead of a
  // gateway token, but they still reject cross-site browser requests even when the host
  // runs with a broad API_ALLOW_ORIGINS setting.
  if (isAdminRoute && !isSameOriginRequest(req)) {
    throw new GatewayError(403, "admin routes accept same-origin requests only", { code: "forbidden" });
  }
  // (admin routes themselves never reach the v1 handlers below; subject is filled so the
  // caller identity is always an Authenticated shape.)
  const v1Caller: Authenticated = isAdminRoute ? { tokenName: "panel", open: false, subject: "external" } : authenticate(req, false);

  // 501s for protocol endpoints this gateway does not implement.
  if (["embeddings", "completions"].includes(route)) throw notImplemented(`/${route}`);

  // ── OpenAI Responses (Codex ≥ 0.5x: wire_api="responses") ──
  if (route === "responses") {
    if (req.method !== "POST") throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
    const limit = concurrencyLimit();
    if (activeRequests >= limit) {
      throw new GatewayError(429, `too many concurrent requests (limit ${limit}); retry shortly`, {
        type: "rate_limit_error", code: "rate_limit_exceeded",
      });
    }
    activeRequests++;
    return await handleResponses(req, v1Caller, () => { activeRequests--; });
  }

  // ── Anthropic Messages (Claude Code / ANTHROPIC_BASE_URL clients) ──
  if (route === "messages") {
    if (req.method !== "POST") throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
    const limit = concurrencyLimit();
    if (activeRequests >= limit) {
      throw new GatewayError(429, `too many concurrent requests (limit ${limit}); retry shortly`, {
        type: "rate_limit_error", code: "rate_limit_exceeded",
      });
    }
    activeRequests++;
    return await handleMessages(req, v1Caller, () => { activeRequests--; });
  }

  if (route === "v1beta/models" || route === "v1beta/models/") {
    const geminiModels = await listChatModels();
    return json(geminiModelsPayload(geminiModels));
  }

  if (route === "models" && req.method === "GET") return handleModels(url, req.headers);

  // OpenAI SDK compat: client.models.retrieve(id)
  if (route.startsWith("models/") && req.method === "GET") {
    const wanted = route.slice("models/".length);
    const chat = await listChatModels(false);
    const found = chat.find((m) => `${m.provider}/${m.id}` === wanted || m.id === wanted);
    if (!found) throw new GatewayError(404, `model "${wanted}" not found`, { code: "model_not_found", param: "model" });
    return json({
      id: `${found.provider}/${found.id}`,
      object: "model",
      created: Math.floor(Date.now() / 1000),
      owned_by: found.provider,
      name: found.name,
      context_window: found.contextWindow,
      max_tokens: found.maxTokens,
    });
  }

  if (route === "chat/completions") {
    if (req.method !== "POST") throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
    const limit = concurrencyLimit();
    if (activeRequests >= limit) {
      throw new GatewayError(429, `too many concurrent requests (limit ${limit}); retry shortly`, {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
      });
    }
    // The slot is held until the stream reaches its terminal state — handleChat owns the
    // release via settle(); a setup-phase throw releases through its own settle() path.
    activeRequests++;
    return await handleChat(req, v1Caller, () => { activeRequests--; });
  }

  if (route === "images/generations") {
    if (req.method !== "POST") throw new GatewayError(405, "method not allowed", { code: "method_not_allowed" });
    const body = await readJson(req);
    // Public base must be the extension prefix (not the request pathname) and the
    // externally reachable authority: behind nginx/dev the socket host is 0.0.0.0
    // and the pathname is /v1/images/generations.
    const forwardedHost = req.headers.get("x-forwarded-host") || req.headers.get("host") || url.host;
    const forwardedProto = (req.headers.get("x-forwarded-proto") || url.protocol.replace(":", "") || "http").split(",")[0].trim();
    const marker = "/api/extensions/aiti-model-gateway";
    const markerIndex = url.pathname.indexOf(marker);
    // Next strips the deployment basePath from req.url, so /dev/api/... arrives as
    // /api/...; PI_WEB_BASE_PATH restores it for the returned absolute URL.
    const envBasePath = (process.env.PI_WEB_BASE_PATH || "").replace(/\/+$/, "");
    const before = (markerIndex >= 0 ? url.pathname.slice(0, markerIndex) : "").replace(/\/+$/, "") || envBasePath;
    const prefix = `${before}${marker}`;
    const payload = await generateImages({
      core,
      body,
      stateDir,
      publicBase: `${forwardedProto}://${forwardedHost}${prefix}`,
      listModels: async () => {
        const images = typeof core?.listImageModels === "function" ? await core.listImageModels() : [];
        return Array.isArray(images) ? images : [];
      },
    });
    return json(payload);
  }

  if (route === "admin/tokens" || route.startsWith("admin/tokens/")) {
    const tail = route === "admin/tokens" ? [] : route.slice("admin/tokens/".length).split("/").filter(Boolean);
    return handleTokens(req, tail);
  }

  if (route === "admin/config") return handleConfig(req);

  if (route === "admin/usage") {
    // Data now lives in aiti-ai-usage (authoritative). Proxy its gateway dimension;
    // when that extension is missing, surface the local jsonl fallback tail instead.
    try {
      const svc = servicesCtx?.get?.("aiti-ai-usage.ingest") as any;
      if (svc?.queryGateway) return json({ ok: true, source: "aiti-ai-usage", ...svc.queryGateway({}) });
    } catch { /* fall through */ }
    return json({ ok: true, source: "jsonl-fallback", byToken: readUsageTail(stateDir, 200) });
  }

  throw new GatewayError(404, `no route for /${route}`, { code: "not_found" });
}

// Toolbar/dock/dialog labels (en + zh-CN). Keys prefixed gw.* — kept inline here because
// the surface is small; a separate i18n module would be overkill for ~30 strings.
const uiI18n = {
  en: {
    "gw.title": "Model Gateway",
    "gw.toolbar": "Gateway",
    "gw.toolbarTitle": "Model Gateway — tokens, aliases, config, usage",
    "gw.tab.overview": "Overview",
    "gw.tab.tokens": "Tokens",
    "gw.tab.aliases": "Aliases",
    "gw.tab.usage": "Usage",
    "gw.loading": "loading…",
    "gw.close": "Close",
        "gw.tokens.subjectExternal": "external — counts into usage totals",
        "gw.tokens.subjectAgent": "agent — not double-counted (client keeps its own stats)",
        "gw.tokens.subjectTitle": "What the token is used for",
        "gw.tokens.subjectHint": "external = the client has no token stats of its own (curl / SDK / token-less CLIs) → gateway traffic counts into the AI Usage totals. agent = token-journalling CLIs (claude/zcode/codebuddy) → NOT counted again (their own session stats already cover it); still visible in the gateway dimension.",
        "gw.tokens.colSubject": "Subject",
    "gw.copy": "Copy",
    "gw.copied": "Copied ✓",
    "gw.yes": "yes",
    "gw.no": "no",
    "gw.arms.confirm": "Sure?",
    "gw.refresh": "Refresh",
    "gw.state.title": "Gateway state",
    "gw.state.open": "open mode",
    "gw.state.token": "token mode",
    "gw.state.auto": "auto (tokens exist ⇒ required)",
    "gw.state.tokens": "Active tokens",
    "gw.state.models": "Chat models",
    "gw.state.image": "Image generation",
    "gw.state.maxConcurrency": "Concurrency limit",
    "gw.state.timeoutMs": "Request timeout (ms)",
    "gw.state.aliases": "Aliases",
    "gw.state.requireToken": "Token required",
    "gw.state.baseUrl": "Base URL for external agents",
    "gw.state.baseUrlHint": "OPENAI_BASE_URL = this URL, OPENAI_API_KEY = a gateway token from the Tokens tab.",
    "gw.auth.openHint": "No token exists yet — anyone on this machine can call the gateway. Create the first token to switch to token mode.",
    "gw.auth.createFirst": "Create first token",
    "gw.tokens.create": "Create token",
    "gw.tokens.namePlaceholder": "token name, e.g. qodercli",
    "gw.tokens.empty": "No tokens yet.",
    "gw.tokens.colName": "Name",
    "gw.tokens.colToken": "Token",
    "gw.tokens.colCreated": "Created",
    "gw.tokens.colLastUsed": "Last used",
    "gw.tokens.colState": "State",
    "gw.tokens.active": "active",
    "gw.tokens.revoked": "revoked",
    "gw.tokens.revokeTitle": "Revoke this token (immediate; clients using it get 401)",
    "gw.tokens.confirmRevoke": "Revoke?",
    "gw.reveal.title": "Token created — copy it now",
    "gw.reveal.body": "This is the only time the plaintext is shown; only a hash is stored.",
    "gw.aliases.add": "Model aliases",
    "gw.aliases.namePlaceholder": "external name, e.g. gpt-4o",
    "gw.aliases.targetPlaceholder": "target: provider/modelId",
    "gw.aliases.save": "Save",
    "gw.aliases.hint": "Let agents that hardcode a model name hit a real model. Leave target empty to remove; existing key with new target overwrites.",
    "gw.aliases.empty": "No aliases.",
    "gw.aliases.confirmRemove": "Remove?",
    "gw.usage.empty": "Usage data unavailable.",
    "gw.usage.noCalls": "No gateway calls recorded yet.",
    "gw.usage.in": "Input tokens",
        "gw.usage.total": "Total tokens",
        "gw.usage.fallback": "Fallback tail (aiti-ai-usage unavailable)",
        "gw.usage.colToken": "Token",
    "gw.usage.out": "Output tokens",
    "gw.usage.cacheRead": "Cache read",
    "gw.usage.calls": "Calls",
    "gw.usage.colCaller": "Caller",
    "gw.dock.openFloat": "Open full panel",
  },
  "zh-CN": {
    "gw.title": "模型网关",
    "gw.toolbar": "网关",
    "gw.toolbarTitle": "模型网关 — token / 别名 / 配置 / 用量",
    "gw.tab.overview": "概览",
    "gw.tab.tokens": "Token",
    "gw.tab.aliases": "别名",
    "gw.tab.usage": "用量",
    "gw.loading": "加载中…",
    "gw.close": "关闭",
        "gw.tokens.subjectExternal": "external — 计入用量总账",
        "gw.tokens.subjectAgent": "agent — 不重复计入（客户端自带统计）",
        "gw.tokens.subjectTitle": "token 用途",
        "gw.tokens.subjectHint": "external = 调用方无自有 token 统计（curl / SDK / 不落盘 token 的 CLI）→ 网关流量计入 AI Usage 总账。agent = 落盘 token 的 CLI（claude/zcode/codebuddy）→ 不重复计入（其自带会话统计已覆盖），仅在 gateway 维度可见。",
        "gw.tokens.colSubject": "用途",
    "gw.copy": "复制",
    "gw.copied": "已复制 ✓",
    "gw.yes": "是",
    "gw.no": "否",
    "gw.arms.confirm": "确认？",
    "gw.refresh": "刷新",
    "gw.state.title": "网关状态",
    "gw.state.open": "开放模式",
    "gw.state.token": "token 强制",
    "gw.state.auto": "自动（存在 token 即强制）",
    "gw.state.tokens": "有效 token",
    "gw.state.models": "Chat 模型",
    "gw.state.image": "图像生成",
    "gw.state.maxConcurrency": "并发上限",
    "gw.state.timeoutMs": "请求超时 (ms)",
    "gw.state.aliases": "别名数",
    "gw.state.requireToken": "强制 token",
    "gw.state.baseUrl": "外部接入地址",
    "gw.state.baseUrlHint": "OPENAI_BASE_URL 填此地址，OPENAI_API_KEY 填 Token 页签签发的网关 token。",
    "gw.auth.openHint": "还没有任何 token——本机任何人都能调用网关。创建首个 token 后自动切换为 token 强制。",
    "gw.auth.createFirst": "创建首个 token",
    "gw.tokens.create": "创建 token",
    "gw.tokens.namePlaceholder": "token 名称，如 qodercli",
    "gw.tokens.empty": "还没有 token。",
    "gw.tokens.colName": "名称",
    "gw.tokens.colToken": "Token",
    "gw.tokens.colCreated": "创建时间",
    "gw.tokens.colLastUsed": "最近使用",
    "gw.tokens.colState": "状态",
    "gw.tokens.active": "有效",
    "gw.tokens.revoked": "已吊销",
    "gw.tokens.revokeTitle": "吊销此 token（立即生效，使用方将收到 401）",
    "gw.tokens.confirmRevoke": "确认吊销？",
    "gw.reveal.title": "token 已创建——请立即复制",
    "gw.reveal.body": "明文只显示这一次，之后仅存哈希。",
    "gw.aliases.add": "模型别名",
    "gw.aliases.namePlaceholder": "外部名，如 gpt-4o",
    "gw.aliases.targetPlaceholder": "目标：provider/modelId",
    "gw.aliases.save": "保存",
    "gw.aliases.hint": "让硬编码模型名的 agent 命中真实模型。目标留空即删除；同名换目标即覆盖。",
    "gw.aliases.empty": "还没有别名。",
    "gw.aliases.confirmRemove": "确认移除？",
    "gw.usage.empty": "用量数据不可用。",
    "gw.usage.noCalls": "还没有网关调用记录。",
    "gw.usage.in": "输入 tokens",
        "gw.usage.total": "总 tokens",
        "gw.usage.fallback": "降级尾部记录（AI Usage 扩展不可用）",
        "gw.usage.colToken": "Token",
    "gw.usage.out": "输出 tokens",
    "gw.usage.cacheRead": "缓存读取",
    "gw.usage.calls": "调用次数",
    "gw.usage.colCaller": "调用方",
    "gw.dock.openFloat": "打开完整面板",
  },
};

const ext = {
  id: "aiti-model-gateway",
  name: "Model Gateway",
  icon: "icon.svg",
  client: "dist/aiti-model-gateway-client.mjs",

  ai: {
    manage: true,
    intro: "Exports pi-web's configured models as an OpenAI-compatible API (streaming, tools, models, images) for external agents, with gateway-issued tokens.",
    skills: "skills",
  },

  ui: {
    clientImmediately: false, // lazy-loading v2: zero bundle cost at startup, materialized on first click
    toolbar: [{ id: "gw-toolbar", label: "i18n:gw.toolbar", title: "i18n:gw.toolbarTitle", icon: "icons/key-round.svg" }],
    dialogs: [{ id: "gw-dialog", label: "i18n:gw.title" }],
    // Same label as the toolbar item: app-center dedupes cards by (extId,label), so the
    // pre-materialization static card and the post-materialization dock panel card must
    // agree — a different label here made the input hint flip between two labels as soon
    // as the lazy client materialized.
    rightFileDock: [{ id: "gw-dock", label: "i18n:gw.toolbar" }],
    i18n: uiI18n,
  },

  server: {
    startup(ctx: any) {
      configDir = String(ctx?.configDir || "");
      stateDir = String(ctx?.stateDir || (configDir ? join(configDir, "state") : ""));
      core = ctx?.core ?? null;
      setUsageStateDir(stateDir);
      servicesCtx = ctx?.services ?? null;
      setIngestSource(ctx?.services ?? null);
      const cfg = readGatewayConfig(configDir);
      const state = authState(configDir, cfg.requireToken);
      if (!state.requireToken) {
        console.warn("[aiti-model-gateway] no token configured — endpoint is open to the local origin gate (create one via POST admin/tokens)");
      }
      console.log(`[aiti-model-gateway] ready · auth=${state.requireToken ? state.source : "open"} · models=${MODELS_PATH} · images=${typeof core?.generateImages === "function" ? "yes" : "no"}`);
    },

    shutdown() {
      core = null;
      activeRequests = 0;
    },

    async api(req: Request, ctx: any): Promise<Response> {
      const url = new URL(req.url);
      try {
        return await handleApi(req, (ctx?.path ?? []).map(String), url);
      } catch (e) {
        // The Messages surface answers in the anthropic error envelope shape.
        if ((ctx?.path ?? []).join("/").replace(/^v1\//, "") === "responses") {
          const payload = responsesErrorPayload(e);
          console.error(`[aiti-model-gateway] ${req.method} ${url.pathname} → ${payload.status} (responses): ${String((payload.body as any)?.error?.message || "").slice(0, 300)}`);
          return json(payload.body, payload.status);
        }
        const geminiShaped = parseGeminiPath((ctx?.path ?? []).map(String).join("/").replace(/^gemini\//, ""));
        if (geminiShaped) {
          const status = e instanceof GatewayError ? e.status : 500;
          const text = e instanceof Error ? e.message : String(e);
          console.error(`[aiti-model-gateway] ${req.method} ${url.pathname} → ${status} (gemini): ${text.slice(0, 300)}`);
          return json(geminiErrorBody(status, text, e instanceof GatewayError ? e.code : undefined), status);
        }
        if ((ctx?.path ?? []).join("/").replace(/^v1\//, "") === "messages") {
          const anthropic = errorPayloadFor(e);
          console.error(`[aiti-model-gateway] ${req.method} ${url.pathname} → ${anthropic.status} (anthropic): ${String((anthropic.body as any)?.error?.message || "").slice(0, 300)}`);
          return json(anthropic.body, anthropic.status);
        }
        const payload = errorPayload(e);
        if (payload.status >= 500) {
          console.error(`[aiti-model-gateway] ${req.method} ${url.pathname} → ${payload.status}: ${payload.body.error.message}`);
        }
        return json(payload.body, payload.status);
      }
    },
  },

  agent: {
    agentTools() {
      const tool = (name: string, description: string, properties: Record<string, unknown>, execute: (params: any) => Promise<string>) => ({
        name,
        label: name,
        description,
        parameters: { type: "object", properties },
        async execute(_id: string, params: any) {
          try {
            return { content: [{ type: "text", text: await execute(params || {}) }] };
          } catch (e) {
            return { content: [{ type: "text", text: `error: ${String((e as Error)?.message || e)}` }], isError: true };
          }
        },
      });

      return [
        tool("model_gateway_status", "Show the model gateway state: auth mode, aliases, token list, configured models, and image-generation availability.", {},
          async () => {
            const cfg = readGatewayConfig(configDir);
            const state = authState(configDir, cfg.requireToken);
            let models: string[] = [];
            try { models = (await listChatModels()).map((m) => `${m.provider}/${m.id}`); } catch { /* sdk unavailable */ }
            return JSON.stringify({
              auth: state.requireToken ? state.source : "open",
              // Effective state (tokens present ⇒ mandatory), not the raw gateway.json flag.
              requireToken: state.requireToken,
              aliases: cfg.aliases ?? {},
              authSource: state.source,
              tokens: listTokens(configDir),
              models,
              imageGeneration: typeof core?.generateImages === "function",
              configPath: join(configDir, "gateway.json"),
            });
          }),
        tool("model_gateway_token_create", "Create a gateway API token for an external agent. The plaintext token is returned once — give it to the user immediately. subject: 'external' (default) for clients without their own token stats — gateway traffic counts into usage totals; 'agent' for token-journalling CLIs (claude/zcode/codebuddy) — gateway traffic is NOT double-counted.", { name: { type: "string" }, subject: { type: "string", enum: ["external", "agent"] } },
          async (params) => {
            const subject = (params as any).subject === "agent" ? "agent" : "external";
            const created = createToken(configDir, String((params as any).name || "external-agent"), subject);
            return JSON.stringify({ token: created.token, id: created.row.id, name: created.row.name, subject, notice: "shown once; only the hash is stored" });
          }),
        tool("model_gateway_token_revoke", "Revoke a gateway API token by id (list ids with model_gateway_status).", { id: { type: "string" } },
          async (params) => {
            const id = String((params as any).id || "");
            if (!id) return "error: id required";
            return JSON.stringify({ ok: revokeToken(configDir, id), id });
          }),
        tool("model_gateway_alias", "Set or remove a model alias (external name → provider/modelId) in gateway.json. Omit target to remove the alias.", { alias: { type: "string" }, target: { type: "string" } },
          async (params) => {
            const alias = String((params as any).alias || "").trim();
            if (!alias) return "error: alias required";
            const target = String((params as any).target || "").trim();
            const cfg = readGatewayConfig(configDir);
            const aliases = { ...(cfg.aliases ?? {}) };
            if (target) aliases[alias] = target;
            else delete aliases[alias];
            writeGatewayConfig(configDir, { ...cfg, aliases });
            return JSON.stringify({ ok: true, aliases });
          }),
      ];
    },
  },
};

export default ext as any;
