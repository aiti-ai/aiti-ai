/**
 * OpenAI Responses API (POST /v1/responses).
 *
 * Codex ≥ 0.5x dropped `wire_api="chat"` and only speaks the Responses protocol, so this
 * is the required surface for driving codex through the gateway. Shaped after a captured
 * real codex request (2026-11-29):
 *
 *   { model, input: [ {type:"message", role:"developer"|"user"|"assistant",
 *                      content:[{type:"input_text",text}|{type:"input_image",image_url}]}
 *                    | {type:"function_call", call_id, name, arguments}
 *                    | {type:"function_call_output", call_id, output} ],
 *     tools: [{type:"function", name, description, strict, parameters}],
 *     tool_choice, reasoning:{summary}, store, include, stream }
 *
 * Translation is pure so the mapping is unit-testable; the route reuses the chat surface's
 * model resolution / empty-turn retry / accounting.
 */

import { GatewayError } from "./errors.ts";

export interface ParsedResponses {
  systemPrompt?: string;
  messages: any[];
  tools?: any[];
  options: { maxTokens?: number; temperature?: number; reasoning?: string; samplingParams?: Record<string, unknown> };
  stream: boolean;
  warnings: string[];
}

function zeroUsage(): any {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** Responses content parts → pi content (string when text-only). */
export function normalizeContent(content: unknown, where: string): string | any[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: any[] = [];
  for (const part of content as any[]) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "input_text" || part.type === "output_text" || part.type === "text") {
      parts.push({ type: "text", text: String(part.text ?? "") });
      continue;
    }
    if (part.type === "input_image") {
      const url = String(part.image_url ?? part.url ?? "");
      const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url);
      if (!match) {
        throw new GatewayError(400, `${where}: input_image.image_url must be an inline data URL (remote URLs are not fetched)`, {
          code: "invalid_image_url", param: "input",
        });
      }
      parts.push({ type: "image", mimeType: match[1], data: match[2] });
      continue;
    }
  }
  if (parts.every((p) => p.type === "text")) return parts.map((p) => p.text).join("");
  return parts;
}

/** tool_call_id → tool name (function_call_output carries only the call id). */
function callNameIndex(input: any[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const item of input) {
    if (item?.type === "function_call" && item.call_id && item.name) {
      names.set(String(item.call_id), String(item.name));
    }
  }
  return names;
}

/** Flat Responses tools → pi Context.tools. */
function normalizeTools(raw: unknown): any[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools = (raw as any[])
    .filter((t) => t && (t.type === "function" || t.name))
    .filter((t) => t.name)
    .map((t) => ({
      name: String(t.name),
      description: String(t.description ?? ""),
      parameters: t.parameters && typeof t.parameters === "object" ? t.parameters : { type: "object", properties: {} },
    }));
  return tools.length ? tools : undefined;
}

export function parseResponsesRequest(body: any, model: any): ParsedResponses {
  if (!body || typeof body !== "object") {
    throw new GatewayError(400, "request body must be a JSON object", { code: "invalid_request" });
  }
  const warnings: string[] = [];
  const systemParts: string[] = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) systemParts.push(body.instructions);

  const rawInput = Array.isArray(body.input)
    ? body.input
    : typeof body.input === "string"
      ? [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }]
      : null;
  if (!rawInput) {
    throw new GatewayError(400, "input is required (string or item array)", { code: "invalid_request", param: "input" });
  }

  const names = callNameIndex(rawInput);
  const messages: any[] = [];

  for (const item of rawInput as any[]) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type ?? "message");

    if (type === "message") {
      const role = String(item.role ?? "user");
      if (role === "system" || role === "developer") {
        const text = typeof item.content === "string" ? item.content : normalizeContent(item.content, "input");
        if (typeof text === "string" && text.trim()) systemParts.push(text);
        continue;
      }
      if (role === "assistant") {
        const content = normalizeContent(item.content, "input");
        const blocks = Array.isArray(content)
          ? content
          : [{ type: "text", text: content }];
        if (!blocks.length) continue;
        messages.push({
          role: "assistant", content: blocks, api: model?.api, provider: model?.provider, model: model?.id,
          usage: zeroUsage(), stopReason: "stop", timestamp: Date.now(),
        });
        continue;
      }
      const content = normalizeContent(item.content, "input");
      if (typeof content === "string" && !content.trim()) continue;
      messages.push({ role: "user", content, timestamp: Date.now() });
      continue;
    }

    if (type === "function_call") {
      const id = String(item.call_id || item.id || "");
      const name = String(item.name || "");
      if (!id || !name) continue;
      let args: Record<string, unknown> = {};
      let error: string | undefined;
      try {
        const parsed = typeof item.arguments === "string" ? JSON.parse(item.arguments || "{}") : item.arguments;
        if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
        else error = "arguments must be a JSON object";
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      messages.push({
        role: "assistant",
        content: [{ type: "toolCall", id, name, arguments: args, ...(error ? { argumentsError: error } : {}) }],
        api: model?.api, provider: model?.provider, model: model?.id,
        usage: zeroUsage(), stopReason: "toolUse", timestamp: Date.now(),
      });
      continue;
    }

    if (type === "function_call_output") {
      const id = String(item.call_id || "");
      if (!id) continue;
      const output = typeof item.output === "string" ? item.output : normalizeContent(item.output, "input");
      messages.push({
        role: "toolResult",
        toolCallId: id,
        toolName: names.get(id) || "tool",
        content: typeof output === "string" ? [{ type: "text", text: output }] : output,
        isError: false,
        timestamp: Date.now(),
      });
      continue;
    }
    // reasoning / item_reference / web_search_call …: not model input for a chat backend.
  }

  if (!messages.length) {
    throw new GatewayError(400, "no usable input items after normalization", { code: "invalid_messages", param: "input" });
  }

  const modelMax = Number(model?.maxTokens) || 0;
  const requested = Number(body.max_output_tokens);
  const maxTokens = requested > 0 && modelMax ? Math.min(requested, modelMax) : requested;

  let reasoning: string | undefined;
  const effort = body.reasoning?.effort ?? body.reasoning_effort;
  if (typeof effort === "string") {
    const level = effort.toLowerCase();
    if (["minimal", "low", "medium", "high", "xhigh", "max"].includes(level)) reasoning = level;
  }

  for (const key of ["store", "include", "prompt_cache_key", "client_metadata", "parallel_tool_calls", "truncation", "service_tier"]) {
    if (body[key] !== undefined) warnings.push(`${key} accepted but not honoured`);
  }

  return {
    systemPrompt: systemParts.length ? systemParts.join("\n\n") : undefined,
    messages,
    tools: normalizeTools(body.tools),
    options: {
      ...(maxTokens > 0 ? { maxTokens } : {}),
      ...(Number.isFinite(Number(body.temperature)) ? { temperature: Number(body.temperature) } : {}),
      ...(reasoning ? { reasoning } : {}),
    },
    stream: body.stream === true,
    warnings,
  };
}

// ── outbound ────────────────────────────────────────────────────────────────

export function responsesUsage(usage: any): any {
  const input = Number(usage?.input) || 0;
  const output = Number(usage?.output) || 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: Number(usage?.totalTokens) || input + output,
    ...(Number(usage?.cacheRead) ? { input_tokens_details: { cached_tokens: Number(usage.cacheRead) } } : {}),
  };
}

/** Output items from a finished pi assistant message (message first, then function calls). */
export function outputItems(assistant: any, opts: { messageId?: string } = {}): any[] {
  const blocks = Array.isArray(assistant?.content) ? assistant.content : [];
  const text = blocks.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("");
  const calls = blocks.filter((b: any) => b?.type === "toolCall" && b?.name);
  const items: any[] = [];
  if (text.length || calls.length === 0) {
    items.push({
      id: opts.messageId || "msg_0",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const [i, call] of calls.entries()) {
    items.push({
      id: `fc_${i}`,
      type: "function_call",
      status: "completed",
      call_id: String(call.id || `call_${i}`),
      name: String(call.name),
      arguments: JSON.stringify(call.arguments ?? {}),
    });
  }
  return items;
}

export function responsePayload(opts: { id: string; model: string; assistant: any; created: number }): any {
  const items = outputItems(opts.assistant);
  return {
    id: opts.id,
    object: "response",
    created_at: opts.created,
    status: "completed",
    model: opts.model,
    output: items,
    parallel_tool_calls: false,
    tool_choice: "auto",
    tools: [],
    usage: responsesUsage(opts.assistant?.usage),
  };
}

/** One SSE frame (`event:` + `data:`). */
export function eventFrame(event: string, payload: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`) as Uint8Array<ArrayBuffer>;
}

export interface ResponsesSseOptions {
  events: AsyncIterable<any>;
  id: string;
  model: string;
  created: number;
  signal?: AbortSignal;
  onCancel?: () => void;
  onDone?: (message: any) => void;
  onSettled?: () => void;
}

/** pi event stream → Responses SSE (codex consumes output_item.done + completed). */
export function streamToResponsesSSE(options: ResponsesSseOptions): ReadableStream<Uint8Array> {
  const { events, id, model, created } = options;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        try { options.onSettled?.(); } catch { /* ignore */ }
      };
      const send = (event: string, payload: unknown) => controller.enqueue(eventFrame(event, payload));

      const baseResponse = () => ({
        id, object: "response", created_at: created, status: "in_progress", model,
        output: [], parallel_tool_calls: false, tool_choice: "auto", tools: [],
      });

      let outputIndex = 0;
      let messageOpen = false;
      let messageId = `msg_${Math.random().toString(36).slice(2, 10)}`;
      const toolBlocks = new Map<number, { index: number; itemId: string; callId: string; name: string }>();
      let text = "";
      let finalMessage: any = null;

      const closeMessage = () => {
        if (!messageOpen) return;
        messageOpen = false;
        send("response.output_text.done", { type: "response.output_text.done", item_id: messageId, output_index: outputIndex, content_index: 0, text });
        send("response.content_part.done", { type: "response.content_part.done", item_id: messageId, output_index: outputIndex, content_index: 0, part: { type: "output_text", text, annotations: [] } });
        send("response.output_item.done", {
          type: "response.output_item.done", output_index: outputIndex,
          item: { id: messageId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] },
        });
        outputIndex += 1;
      };

      try {
        send("response.created", { type: "response.created", response: baseResponse() });
        send("response.in_progress", { type: "response.in_progress", response: baseResponse() });

        for await (const event of events as any) {
          switch (event?.type) {
            case "text_delta": {
              const delta = String(event.delta ?? "");
              if (!delta) break;
              if (!messageOpen) {
                messageOpen = true;
                text = "";
                send("response.output_item.added", {
                  type: "response.output_item.added", output_index: outputIndex,
                  item: { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] },
                });
                send("response.content_part.added", {
                  type: "response.content_part.added", item_id: messageId, output_index: outputIndex,
                  content_index: 0, part: { type: "output_text", text: "", annotations: [] },
                });
              }
              text += delta;
              send("response.output_text.delta", {
                type: "response.output_text.delta", item_id: messageId, output_index: outputIndex,
                content_index: 0, delta,
              });
              break;
            }
            case "toolcall_start": {
              closeMessage();
              const contentIndex = Number(event.contentIndex);
              const call = event.partial?.content?.[contentIndex] ?? {};
              const entry = {
                index: outputIndex,
                itemId: `fc_${outputIndex}`,
                callId: String(call?.id || `call_${outputIndex}`),
                name: String(call?.name ?? ""),
              };
              toolBlocks.set(contentIndex, entry);
              send("response.output_item.added", {
                type: "response.output_item.added", output_index: outputIndex,
                item: { id: entry.itemId, type: "function_call", status: "in_progress", call_id: entry.callId, name: entry.name, arguments: "" },
              });
              outputIndex += 1;
              break;
            }
            case "toolcall_delta": {
              const entry = toolBlocks.get(Number(event.contentIndex));
              if (!entry) break;
              const delta = String(event.delta ?? "");
              if (!delta) break;
              send("response.function_call_arguments.delta", {
                type: "response.function_call_arguments.delta", item_id: entry.itemId, output_index: entry.index, delta,
              });
              break;
            }
            case "toolcall_end": {
              const entry = toolBlocks.get(Number(event.contentIndex));
              const call = event.toolCall ?? event.partial?.content?.[Number(event.contentIndex)];
              if (!entry) break;
              const args = JSON.stringify(call?.arguments ?? {});
              send("response.function_call_arguments.done", {
                type: "response.function_call_arguments.done", item_id: entry.itemId, output_index: entry.index, arguments: args,
              });
              send("response.output_item.done", {
                type: "response.output_item.done", output_index: entry.index,
                item: { id: entry.itemId, type: "function_call", status: "completed", call_id: entry.callId, name: entry.name, arguments: args },
              });
              break;
            }
            case "done":
              finalMessage = event.message;
              options.onDone?.(event.message);
              break;
            case "error": {
              const message = String(event.error?.errorMessage || event.reason || "upstream provider error");
              send("response.failed", {
                type: "response.failed",
                response: { ...baseResponse(), status: "failed", error: { code: "upstream_error", message } },
              });
              settle();
              try { controller.close(); } catch { /* closed */ }
              return;
            }
            default:
              break;
          }
        }

        closeMessage();
        // Anything still open (tool call without an end frame) is closed as completed.
        for (const entry of toolBlocks.values()) {
          send("response.output_item.done", {
            type: "response.output_item.done", output_index: entry.index,
            item: { id: entry.itemId, type: "function_call", status: "completed", call_id: entry.callId, name: entry.name, arguments: "{}" },
          });
        }
        send("response.completed", {
          type: "response.completed",
          response: { ...baseResponse(), status: "completed", output: outputItems(finalMessage ?? { content: [] }, { messageId }), usage: responsesUsage(finalMessage?.usage) },
        });
        settle();
      } catch (e) {
        try {
          send("response.failed", {
            type: "response.failed",
            response: { ...baseResponse(), status: "failed", error: { code: "upstream_error", message: e instanceof Error ? e.message : String(e) } },
          });
        } catch { /* closed */ }
        settle();
      } finally {
        settle();
        try { controller.close(); } catch { /* closed */ }
      }
    },
    cancel() {
      try { options.onCancel?.(); } catch { /* ignore */ }
      try { options.onSettled?.(); } catch { /* ignore */ }
    },
  } as UnderlyingSource<Uint8Array>);
}

/** Responses error envelope. */
export function errorPayloadFor(e: unknown): { status: number; body: any } {
  const status = e instanceof GatewayError ? e.status : 500;
  const message = e instanceof Error ? e.message : String(e);
  const code = e instanceof GatewayError && e.code ? e.code : status >= 500 ? "server_error" : "invalid_request";
  return { status, body: { error: { message, type: status >= 500 ? "server_error" : "invalid_request_error", code, param: null } } };
}
