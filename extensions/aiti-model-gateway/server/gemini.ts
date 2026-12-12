/**
 * Gemini REST (v1beta) <-> pi message/response translation.
 *
 * Same shape as the other surfaces: pure mapping functions here, I/O in
 * sdk.ts / index.ts. gemini-cli (and anything built on @google/genai) talks
 * `POST /v1beta/models/<model>:generateContent` and
 * `:streamGenerateContent?alt=sse`; the model segment may itself contain a
 * slash (pi refs look like `provider/model`), so routing splits on the last
 * colon rather than on path segments.
 *
 * Compatibility stance mirrors openai.ts: accept the whole surface a CLI sends,
 * ignore what we cannot honour with a warning, only reject structurally wrong
 * input.
 */

import { GatewayError } from "./errors.ts";
import type { ParsedChat } from "./openai.ts";

const MODEL_ACTIONS = new Set(["generateContent", "streamGenerateContent"]);

/** Split `models/<model>:<action>` into its parts. Model may contain slashes. */
export function parseGeminiPath(rest: string): { model: string; action: string; altSse: boolean } | null {
  // Accept both `models/...` and the full `v1beta/models/...` (callers differ).
  const trimmed = rest.replace(/^\/+/, "").replace(/^v1beta\//, "");
  if (!trimmed.startsWith("models/")) return null;
  const afterModels = trimmed.slice("models/".length);
  const colon = afterModels.lastIndexOf(":");
  if (colon <= 0) return null;
  const model = afterModels.slice(0, colon).trim();
  const actionRaw = afterModels.slice(colon + 1).trim();
  const [action, query = ""] = actionRaw.split("?");
  if (!model || !MODEL_ACTIONS.has(action)) return null;
  return { model: decodeURIComponent(model), action, altSse: /(?:^|&)alt=sse(?:&|$)/.test(query) };
}

function textOfParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("");
}

function asNumber(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function zeroUsage(): any {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, total: 0 } };
}

/**
 * Gemini request -> the same internal ParsedChat the OpenAI surface produces, so the
 * whole downstream pipeline (streamSimple, retry, accounting) is shared verbatim.
 */
export function parseGeminiRequest(body: any, model: any, opts: { stream?: boolean } = {}): ParsedChat {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new GatewayError(400, "request body must be a JSON object", { code: "invalid_request" });
  }
  const warnings: string[] = [];
  const systemParts: string[] = [];

  const systemInstruction = body.systemInstruction;
  if (systemInstruction && typeof systemInstruction === "object") {
    const text = textOfParts((systemInstruction as any).parts);
    if (text.trim()) systemParts.push(text);
  }

  const contents = body.contents;
  if (!Array.isArray(contents) || contents.length === 0) {
    throw new GatewayError(400, "contents is required and must be a non-empty array", {
      code: "invalid_contents",
      param: "contents",
    });
  }

  const messages: any[] = [];
  // Gemini identifies tool results by function name only (no call id), so results are
  // matched against the most recent unresolved call with that name, in order.
  const pendingCalls: Array<{ id: string; name: string }> = [];
  let callSeq = 0;

  for (const entry of contents as any[]) {
    if (!entry || typeof entry !== "object") {
      throw new GatewayError(400, "contents[] entries must be objects", { code: "invalid_contents", param: "contents" });
    }
    const role = entry.role === "model" ? "model" : "user";
    const parts = Array.isArray(entry.parts) ? entry.parts : [];

    const textBlocks: string[] = [];
    const blocks: any[] = [];
    const toolResults: any[] = [];

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string") {
        if (part.thought === true) {
          warnings.push("thought parts are not forwarded as content");
          continue;
        }
        if (part.text.trim()) textBlocks.push(part.text);
        continue;
      }
      if (part.inlineData || part.fileData) {
        warnings.push("inline/file media parts are not supported yet (replaced by a text placeholder)");
        textBlocks.push("[media omitted: this gateway surface only carries text]");
        continue;
      }
      if (part.functionCall) {
        const name = String(part.functionCall.name ?? "");
        if (!name) {
          warnings.push("functionCall without name was skipped");
          continue;
        }
        const id = String(part.functionCall.id || `call_${++callSeq}`);
        const args = part.functionCall.args ?? {};
        blocks.push({
          type: "toolCall",
          id,
          name,
          arguments: typeof args === "string" ? safeJson(args) : args,
        });
        pendingCalls.push({ id, name });
        continue;
      }
      if (part.functionResponse) {
        const name = String(part.functionResponse.name ?? "");
        const response = part.functionResponse.response ?? {};
        const index = pendingCalls.findIndex((c) => c.name === name);
        const matched = index >= 0 ? pendingCalls.splice(index, 1)[0] : undefined;
        if (!matched) warnings.push(`functionResponse for unknown call "${name}"`);
        const text = typeof response === "string" ? response : JSON.stringify(response);
        toolResults.push({
          role: "toolResult",
          toolCallId: matched?.id ?? name,
          toolName: name || "tool",
          content: [{ type: "text", text }],
          isError: false,
          timestamp: Date.now(),
        });
        continue;
      }
      warnings.push("unrecognised part was skipped");
    }

    if (role === "model") {
      const assistantBlocks: any[] = [];
      const text = textBlocks.join("");
      if (text) assistantBlocks.push({ type: "text", text });
      assistantBlocks.push(...blocks);
      if (!assistantBlocks.length) {
        warnings.push("empty model turn was skipped");
        continue;
      }
      messages.push({
        role: "assistant",
        content: assistantBlocks,
        api: model?.api,
        provider: model?.provider,
        model: model?.id,
        usage: zeroUsage(),
        stopReason: blocks.length ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
      continue;
    }

    const text = textBlocks.join("");
    if (text.trim()) messages.push({ role: "user", content: text, timestamp: Date.now() });
    messages.push(...toolResults);
  }

  if (messages.length === 0) {
    throw new GatewayError(400, "contents produced no usable messages", { code: "invalid_contents", param: "contents" });
  }

  // tools: [{ functionDeclarations: [{ name, description, parameters }] }]
  const tools: any[] = [];
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    for (const decl of Array.isArray(tool?.functionDeclarations) ? tool.functionDeclarations : []) {
      const name = String(decl?.name ?? "");
      if (!name) continue;
      tools.push({
        name,
        description: typeof decl.description === "string" ? decl.description : undefined,
        parameters: decl.parameters ?? { type: "object", properties: {} },
      });
    }
  }

  let toolChoice: "auto" | "none" | undefined;
  const mode = String(body.toolConfig?.functionCallingConfig?.mode ?? "").toUpperCase();
  if (mode === "NONE") toolChoice = "none";
  else if (mode === "AUTO") toolChoice = "auto";
  else if (mode === "ANY") {
    warnings.push('toolConfig mode "ANY" degraded to "auto" (pi only models auto/none)');
    toolChoice = "auto";
  }

  const gen = body.generationConfig ?? {};
  const maxTokensRaw = asNumber(gen.maxOutputTokens) ?? asNumber(gen.maxOutputTokenCount);
  const modelMax = Number(model?.maxTokens) || 0;
  const maxTokens = maxTokensRaw && modelMax ? Math.min(maxTokensRaw, modelMax) : maxTokensRaw;
  const temperature = asNumber(gen.temperature);

  const samplingParams: Record<string, unknown> = {};
  if (asNumber(gen.topP) !== undefined) samplingParams.topP = asNumber(gen.topP);
  if (asNumber(gen.topK) !== undefined) samplingParams.topK = asNumber(gen.topK);
  if (gen.seed !== undefined) samplingParams.seed = gen.seed;

  if (gen.thinkingConfig) {
    warnings.push("generationConfig.thinkingConfig is not mapped (ignored)");
  }

  // Structured output: Gemini clients ask for responseMimeType + responseJsonSchema. We do
  // not force a schema on the provider (that would grade providers differently); instead the
  // instruction rides in the system prompt, which every provider honours reasonably well.
  if (String(gen.responseMimeType ?? "").toLowerCase() === "application/json") {
    const schema = gen.responseJsonSchema ?? gen.responseSchema;
    systemParts.push(
      "Respond with a single JSON value only (no prose, no code fences)."
      + (schema ? ` The value must conform to this JSON Schema: ${JSON.stringify(schema)}` : ""),
    );
  }

  return {
    systemPrompt: systemParts.filter(Boolean).join("\n\n") || undefined,
    messages,
    ...(tools.length ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    options: {
      ...(maxTokens ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(Object.keys(samplingParams).length ? { samplingParams } : {}),
    },
    stream: opts.stream === true,
    includeUsage: true,
    warnings,
  } as ParsedChat;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function finishReasonOf(stopReason: unknown, hasToolCalls: boolean): string {
  const reason = String(stopReason ?? "");
  if (reason === "length" || reason === "maxTokens") return "MAX_TOKENS";
  if (reason === "error") return "OTHER";
  if (reason === "safety" || reason === "content_filter") return "SAFETY";
  if (reason === "recitation") return "RECITATION";
  void hasToolCalls;
  return "STOP";
}

/** Internal assistant message -> Gemini GenerateContentResponse. */
export function toGeminiResponse(message: any, opts: { model: string }): any {
  const parts: any[] = [];
  const blocks = Array.isArray(message?.content) ? message.content : [];
  for (const block of blocks) {
    if (block?.type === "text" && String(block.text ?? "").trim()) parts.push({ text: block.text });
    else if (block?.type === "thinking" && String(block.text ?? "").trim()) {
      // Gemini marks reasoning parts explicitly; keep them so clients can show them.
      parts.push({ text: String(block.text), thought: true });
    } else if (block?.type === "toolCall") {
      parts.push({ functionCall: { name: String(block.name ?? ""), args: block.arguments ?? {} } });
    }
  }
  const hasToolCalls = blocks.some((b: any) => b?.type === "toolCall");
  const usage = message?.usage ?? {};
  return {
    candidates: [
      {
        content: { role: "model", parts: parts.length ? parts : [{ text: "" }] },
        finishReason: finishReasonOf(message?.stopReason, hasToolCalls),
        index: 0,
      },
    ],
    usageMetadata: geminiUsage(usage),
    modelVersion: opts.model,
  };
}

export function geminiUsage(usage: any): Record<string, number> {
  const prompt = Number(usage?.input) || 0;
  const candidates = Number(usage?.output) || 0;
  const cached = Number(usage?.cacheRead) || 0;
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: candidates,
    ...(cached ? { cachedContentTokenCount: cached } : {}),
    totalTokenCount: Number(usage?.totalTokens) || prompt + candidates,
  };
}

/** Gemini-style error envelope (same HTTP status as the internal error). */
export function geminiErrorBody(status: number, message: string, code?: string): any {
  const map: Record<number, string> = {
    400: "INVALID_ARGUMENT",
    401: "UNAUTHENTICATED",
    403: "PERMISSION_DENIED",
    404: "NOT_FOUND",
    413: "INVALID_ARGUMENT",
    429: "RESOURCE_EXHAUSTED",
    500: "INTERNAL",
    502: "INTERNAL",
    503: "UNAVAILABLE",
    504: "DEADLINE_EXCEEDED",
  };
  return {
    error: {
      code: status,
      message,
      ...(code ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: code }] } : {}),
      status: map[status] ?? (status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT"),
    },
  };
}

const encoder = new TextEncoder();

function sse(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

export const GEMINI_SSE_HEADERS: Record<string, string> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

/**
 * pi event stream -> Gemini streamGenerateContent SSE.
 *
 * Frames carry incremental text parts; tool calls are emitted complete (Gemini's
 * partial-argument streaming is provider-specific and clients handle a single
 * complete functionCall reliably). The terminal frame carries finishReason and
 * usageMetadata; there is no `[DONE]` sentinel in this protocol.
 */
export function streamToGeminiSSE(options: {
  events: AsyncIterable<any>;
  model: string;
  signal?: AbortSignal;
  onCancel?: () => void;
  onDone?: (message: any) => void;
  onSettled?: () => void;
}): ReadableStream<Uint8Array> {
  const { events, model } = options;
  // settle lives at stream scope: cancel() fires it too (start() and cancel() are separate scopes).
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    try { options.onSettled?.(); } catch { /* listener errors must not break the stream */ }
  };
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        settle();
        try { controller.close(); } catch { /* already closed */ }
      };
      const emit = (payload: any) => {
        if (closed) return;
        try { controller.enqueue(sse(payload)); } catch { closed = true; }
      };
      const chunk = (parts: any[], finishReason?: string) => ({
        candidates: [
          {
            content: { role: "model", parts },
            ...(finishReason ? { finishReason } : {}),
            index: 0,
          },
        ],
        modelVersion: model,
      });

      const onAbort = () => { options.onCancel?.(); close(); };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        for await (const event of events) {
          if (event?.type === "text_delta" && event.delta) {
            emit(chunk([{ text: String(event.delta) }]));
            continue;
          }
          if (event?.type === "toolcall_end" && event.toolCall) {
            emit(chunk([{
              functionCall: {
                name: String(event.toolCall.name ?? ""),
                args: event.toolCall.arguments ?? {},
              },
            }]));
            continue;
          }
          if (event?.type === "error") {
            const detail = String(event.error?.errorMessage || event.reason || "upstream provider error");
            emit(geminiErrorBody(502, `upstream provider error: ${detail}`, "upstream_error"));
            close();
            return;
          }
          if (event?.type === "done") {
            const message = event.message;
            options.onDone?.(message);
            const hasToolCalls = (Array.isArray(message?.content) ? message.content : []).some((b: any) => b?.type === "toolCall");
            emit({
              candidates: [
                {
                  content: { role: "model", parts: [] },
                  finishReason: finishReasonOf(message?.stopReason, hasToolCalls),
                  index: 0,
                },
              ],
              usageMetadata: geminiUsage(message?.usage),
              modelVersion: model,
            });
            close();
            return;
          }
        }
        close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emit(geminiErrorBody(502, message, "upstream_error"));
        close();
      } finally {
        options.signal?.removeEventListener("abort", onAbort);
        settle();
      }
    },
    cancel() {
      options.onCancel?.();
      settle();
    },
  });
}

/** `GET /v1beta/models` payload. */
export function geminiModelsPayload(models: any[]): any {
  return {
    models: models.map((m) => {
      const ref = `${m.provider}/${m.id}`;
      return {
        name: `models/${ref}`,
        displayName: m.name || ref,
        description: `pi model ${ref}`,
        inputTokenLimit: Number(m.contextWindow) || 0,
        outputTokenLimit: Number(m.maxTokens) || 0,
        supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
      };
    }),
  };
}
