/**
 * Anthropic Messages protocol support (POST /v1/messages).
 *
 * Claude Code (and anything bound to ANTHROPIC_BASE_URL — the established way to
 * point it at a third-party gateway) speaks the Messages API, not chat completions.
 * This module translates Messages ⇄ pi, reusing the chat-side primitives so the
 * two protocol surfaces behave identically (same model resolution, same empty-turn
 * retry, same upstream error envelope).
 *
 * Inbound:  { model, max_tokens, system?, messages[], tools?, stream? }
 * Outbound: { id, type:"message", role:"assistant", content[], stop_reason, usage }
 *   streaming: message_start → content_block_start/delta/stop → message_delta → message_stop
 *
 * Translation is deliberately pure (no I/O) so the mapping is unit-testable.
 */

import { GatewayError } from "./errors.ts";

// ── inbound: anthropic request → pi context ────────────────────────────────

export interface ParsedMessages {
  systemPrompt?: string;
  messages: any[];
  tools?: any[];
  options: { maxTokens?: number; temperature?: number; reasoning?: string; samplingParams?: Record<string, unknown> };
  stream: boolean;
  warnings: string[];
}

function textOfBlock(block: any): string {
  if (typeof block === "string") return block;
  if (block?.type === "text") return String(block.text ?? "");
  return "";
}

/** system: string | Array<{type:"text",text}> → single prompt string. */
function systemText(system: unknown): string | undefined {
  if (typeof system === "string") return system.trim() || undefined;
  if (Array.isArray(system)) {
    const text = system.map(textOfBlock).filter(Boolean).join("\n\n");
    return text || undefined;
  }
  return undefined;
}

function zeroUsage(): any {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** tool_use_id → tool name (anthropic tool_result carries only the id). */
function toolNameIndex(messages: any[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (block?.type === "tool_use" && block.id && block.name) names.set(String(block.id), String(block.name));
    }
  }
  return names;
}

/** anthropic message content (string | blocks) → pi content (string | parts). */
export function normalizeUserBlocks(content: unknown, where: string): string | any[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: any[] = [];
  for (const block of content as any[]) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") {
      parts.push({ type: "text", text: String(block.text ?? "") });
      continue;
    }
    if (block.type === "image") {
      const source = block.source ?? {};
      if (source.type === "base64" && source.data) {
        parts.push({ type: "image", data: String(source.data), mimeType: String(source.media_type || "image/png") });
        continue;
      }
      if (source.type === "url") {
        throw new GatewayError(400, `${where}: image source.url is not fetched (inline base64 only)`, {
          code: "invalid_image_url", param: "messages",
        });
      }
      continue;
    }
    // tool_result handled by the caller (needs a separate pi message); unknown blocks ignored.
  }
  if (parts.every((p) => p.type === "text")) return parts.map((p) => p.text).join("");
  return parts;
}

/** anthropic tools[] ({name, description, input_schema}) → pi Context.tools. */
function normalizeTools(raw: unknown): any[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools = (raw as any[])
    .filter((t) => t && typeof t === "object" && t.name)
    .map((t) => ({
      name: String(t.name),
      description: String(t.description ?? ""),
      parameters: t.input_schema && typeof t.input_schema === "object" ? t.input_schema : { type: "object", properties: {} },
    }));
  return tools.length ? tools : undefined;
}

export function parseMessagesRequest(body: any, model: any): ParsedMessages {
  if (!body || typeof body !== "object") {
    throw new GatewayError(400, "request body must be a JSON object", { code: "invalid_request" });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new GatewayError(400, "messages is required and must be a non-empty array", {
      code: "invalid_messages", param: "messages",
    });
  }
  const warnings: string[] = [];
  const names = toolNameIndex(body.messages);
  const messages: any[] = [];
  // Claude Code (and some gateway-oriented clients) put system turns inside `messages`
  // instead of the top-level `system` field; fold them into the system prompt rather
  // than rejecting the request.
  const inlineSystem: string[] = [];

  for (const message of body.messages as any[]) {
    if (String(message?.role ?? "") === "system") {
      const text = Array.isArray(message.content)
        ? (message.content as any[]).map(textOfBlock).filter(Boolean).join("\n\n")
        : typeof message.content === "string" ? message.content : "";
      if (text.trim()) inlineSystem.push(text.trim());
      continue;
    }
    if (!message || typeof message !== "object") continue;
    const role = String(message.role ?? "");

    if (role === "user") {
      const blocks = Array.isArray(message.content) ? (message.content as any[]) : [];
      // anthropic packs tool results INTO the user turn — split them into pi toolResult
      // messages (order matters: tool results precede the accompanying user text).
      const toolResults = blocks.filter((b) => b?.type === "tool_result");
      const rest = blocks.filter((b) => b?.type !== "tool_result");
      for (const tr of toolResults) {
        const id = String(tr.tool_use_id ?? "");
        if (!id) continue;
        const content = typeof tr.content === "string"
          ? tr.content
          : Array.isArray(tr.content)
            ? tr.content.map(textOfBlock).filter(Boolean).join("\n")
            : "";
        messages.push({
          role: "toolResult",
          toolCallId: id,
          toolName: names.get(id) || "tool",
          content: [{ type: "text", text: content }],
          isError: tr.is_error === true,
          timestamp: Date.now(),
        });
      }
      if (rest.length > 0 || !toolResults.length) {
        const content = normalizeUserBlocks(rest.length ? rest : message.content, "messages");
        if (!(typeof content === "string" && !content.trim())) {
          messages.push({ role: "user", content, timestamp: Date.now() });
        }
      }
      continue;
    }

    if (role === "assistant") {
      const blocks = Array.isArray(message.content) ? (message.content as any[]) : [];
      const out: any[] = [];
      for (const block of blocks) {
        if (block?.type === "text" && String(block.text ?? "")) {
          out.push({ type: "text", text: String(block.text) });
        } else if (block?.type === "tool_use" && block.id && block.name) {
          out.push({
            type: "toolCall",
            id: String(block.id),
            name: String(block.name),
            arguments: block.input && typeof block.input === "object" ? block.input : {},
          });
        }
      }
      if (!out.length) continue;
      messages.push({
        role: "assistant",
        content: out,
        api: model?.api,
        provider: model?.provider,
        model: model?.id,
        usage: zeroUsage(),
        stopReason: out.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
      continue;
    }

    throw new GatewayError(400, `unsupported message role "${role}"`, { code: "invalid_messages", param: "messages" });
  }

  if (!messages.length) {
    throw new GatewayError(400, "no usable messages after normalization", { code: "invalid_messages", param: "messages" });
  }

  const modelMax = Number(model?.maxTokens) || 0;
  const requested = Number(body.max_tokens);
  const maxTokens = requested > 0 && modelMax ? Math.min(requested, modelMax) : requested;
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    // anthropic requires max_tokens; be forgiving instead of 400 (clients always send it).
    warnings.push("max_tokens is required by the Messages API; a default was applied");
  }
  const samplingParams: Record<string, unknown> = {};
  for (const key of ["top_p", "top_k"]) {
    const value = Number(body[key]);
    if (Number.isFinite(value)) samplingParams[key] = value;
  }
  for (const key of ["metadata", "anthropic_version", "anthropic_beta", "service_tier"]) {
    if (body[key] !== undefined) warnings.push(`${key} accepted but not honoured`);
  }

  const systemParts = [systemText(body.system), ...inlineSystem].filter(Boolean);

  return {
    systemPrompt: systemParts.length ? systemParts.join("\n\n") : undefined,
    messages,
    tools: normalizeTools(body.tools),
    options: {
      ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
      ...(Number.isFinite(Number(body.temperature)) ? { temperature: Number(body.temperature) } : {}),
      ...(body.thinking?.type === "enabled" ? { reasoning: "medium" } : {}),
      ...(Object.keys(samplingParams).length ? { samplingParams } : {}),
    },
    stream: body.stream === true,
    warnings,
  };
}

// ── outbound: pi assistant message → anthropic ─────────────────────────────

function stopReasonOf(stopReason: unknown, hasToolUse: boolean): "end_turn" | "max_tokens" | "tool_use" {
  if (stopReason === "length") return "max_tokens";
  if (stopReason === "toolUse") return "tool_use";
  return hasToolUse ? "tool_use" : "end_turn";
}

export function anthropicUsage(usage: any): { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number } | undefined {
  if (!usage) return undefined;
  return {
    input_tokens: Number(usage.input) || 0,
    output_tokens: Number(usage.output) || 0,
    ...(Number(usage.cacheRead) ? { cache_read_input_tokens: Number(usage.cacheRead) } : {}),
  };
}

/** Non-streaming message body. */
export function messagePayload(opts: { id: string; model: string; assistant: any }): any {
  const blocks = Array.isArray(opts.assistant?.content) ? opts.assistant.content : [];
  const content: any[] = [];
  for (const block of blocks) {
    if (block?.type === "text" && String(block.text ?? "").length) {
      content.push({ type: "text", text: String(block.text) });
    } else if (block?.type === "toolCall") {
      content.push({
        type: "tool_use",
        id: String(block.id || `toolu_${Math.random().toString(36).slice(2, 12)}`),
        name: String(block.name),
        input: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
      });
    }
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const hasToolUse = content.some((b) => b.type === "tool_use");
  return {
    id: opts.id,
    type: "message",
    role: "assistant",
    model: opts.model,
    content,
    stop_reason: stopReasonOf(opts.assistant?.stopReason, hasToolUse),
    stop_sequence: null,
    usage: anthropicUsage(opts.assistant?.usage) ?? { input_tokens: 0, output_tokens: 0 },
  };
}

// ── streaming frames ──────────────────────────────────────────────────────

const enc = new TextEncoder();

/** One anthropic SSE frame (`event:` line + `data:` line, blank-line terminated). */
export function sseFrame(event: string, payload: unknown): Uint8Array<ArrayBuffer> {
  return enc.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`) as Uint8Array<ArrayBuffer>;
}

/** anthropic error envelope ({type:"error", error:{type,message}}). */
export function errorPayloadFor(e: unknown): { status: number; body: any } {
  const status = e instanceof GatewayError ? e.status : 500;
  const message = e instanceof Error ? e.message : String(e);
  const type = status === 401 ? "authentication_error"
    : status === 429 ? "rate_limit_error"
      : status >= 500 ? "api_error"
        : status === 404 ? "not_found_error"
          : "invalid_request_error";
  return { status, body: { type: "error", error: { type, message } } };
}

// ── streaming: pi event stream → anthropic SSE ────────────────────────────

export interface AnthropicSseOptions {
  events: AsyncIterable<any>;
  id: string;
  model: string;
  signal?: AbortSignal;
  onCancel?: () => void;
  onDone?: (message: any) => void;
  onSettled?: () => void;
}

/**
 * Translate the pi assistant event stream into the anthropic SSE protocol.
 *
 * Block numbering is anthropic's: text and tool_use blocks are content blocks with
 * a monotonically increasing index; tool_use blocks stream `input_json_delta`
 * fragments parsed from the pi `toolcall_delta` JSON text.
 */
export function streamToAnthropicSSE(options: AnthropicSseOptions): ReadableStream<Uint8Array> {
  const { events, id, model } = options;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let settled = false;
      let blockIndex = -1;
      let openBlock: "text" | "tool" | null = null;
      let currentToolContentIndex = -1;
      let sawToolUse = false;
      let stopReason: unknown = "stop";
      let usage: any = null;

      const settle = () => {
        if (settled) return;
        settled = true;
        try { options.onSettled?.(); } catch { /* ignore */ }
      };
      const send = (event: string, payload: unknown) => controller.enqueue(sseFrame(event, payload));

      const closeOpenBlock = () => {
        if (openBlock === null) return;
        send("content_block_stop", { type: "content_block_stop", index: blockIndex });
        openBlock = null;
      };

      try {
        send("message_start", {
          type: "message_start",
          message: {
            id, type: "message", role: "assistant", model,
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });
        send("ping", { type: "ping" });

        for await (const event of events as any) {
          switch (event?.type) {
            case "text_delta": {
              if (!String(event.delta ?? "").length) break;
              if (openBlock !== "text") {
                closeOpenBlock();
                blockIndex += 1;
                openBlock = "text";
                send("content_block_start", {
                  type: "content_block_start", index: blockIndex,
                  content_block: { type: "text", text: "" },
                });
              }
              send("content_block_delta", {
                type: "content_block_delta", index: blockIndex,
                delta: { type: "text_delta", text: String(event.delta) },
              });
              break;
            }
            case "toolcall_start": {
              sawToolUse = true;
              closeOpenBlock();
              blockIndex += 1;
              openBlock = "tool";
              currentToolContentIndex = Number(event.contentIndex);
              const call = event.partial?.content?.[currentToolContentIndex] ?? {};
              send("content_block_start", {
                type: "content_block_start", index: blockIndex,
                content_block: {
                  type: "tool_use",
                  id: String(call?.id || `toolu_${blockIndex}`),
                  name: String(call?.name ?? ""),
                  input: {},
                },
              });
              break;
            }
            case "toolcall_delta": {
              if (openBlock !== "tool" || Number(event.contentIndex) !== currentToolContentIndex) break;
              const fragment = String(event.delta ?? "");
              if (!fragment) break;
              send("content_block_delta", {
                type: "content_block_delta", index: blockIndex,
                delta: { type: "input_json_delta", partial_json: fragment },
              });
              break;
            }
            case "toolcall_end":
              if (openBlock === "tool") closeOpenBlock();
              break;
            case "done":
              stopReason = event.reason ?? event.message?.stopReason ?? "stop";
              usage = event.message?.usage ?? null;
              options.onDone?.(event.message);
              break;
            case "error": {
              const message = String(event.error?.errorMessage || event.reason || "upstream provider error");
              send("error", { type: "error", error: { type: "api_error", message } });
              closeOpenBlock();
              settle();
              try { controller.close(); } catch { /* closed */ }
              return;
            }
            default:
              break;
          }
        }

        closeOpenBlock();
        const hasTool = sawToolUse;
        send("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReasonOf(stopReason, hasTool), stop_sequence: null },
          usage: anthropicUsage(usage) ?? { input_tokens: 0, output_tokens: 0 },
        });
        send("message_stop", { type: "message_stop" });
        settle();
      } catch (e) {
        try { send("error", { type: "error", error: { type: "api_error", message: e instanceof Error ? e.message : String(e) } }); } catch { /* closed */ }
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
