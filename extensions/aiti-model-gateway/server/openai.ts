/**
 * OpenAI ⇄ pi message/response translation.
 *
 * Deliberately pure functions (no I/O) so the mapping is unit-testable without
 * a host: everything that touches the network lives in sdk.ts / stream.ts.
 *
 * Compatibility stance: accept the whole surface an agent CLI sends (including
 * parameters we cannot honour) and ignore the unsupported ones with a warning,
 * instead of failing the request. Only structurally wrong input is a 400.
 */

import { GatewayError } from "./errors.ts";

export interface ParsedChat {
  systemPrompt?: string;
  messages: any[];
  tools?: any[];
  toolChoice?: "auto" | "none";
  options: {
    maxTokens?: number;
    temperature?: number;
    reasoning?: string;
    samplingParams?: Record<string, unknown>;
  };
  stream: boolean;
  includeUsage: boolean;
  warnings: string[];
}

interface ToolCallShape {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

const SYSTEM_ROLES = new Set(["system", "developer"]);

function asNumber(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Plain text out of OpenAI content (string or part list). */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) => {
      if (typeof part === "string") return part;
      if (part?.type === "text" || part?.type === "input_text") return String(part.text ?? "");
      if (part?.type === "output_text") return String(part.text ?? "");
      return "";
    })
    .join("");
}

/** The data URL payload of an image part, or throw (remote URLs are refused: SSRF surface). */
function dataUrlPayload(value: unknown, where: string): { data: string; mimeType: string } {
  const url = typeof value === "string"
    ? value
    : String((value as any)?.url ?? "");
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url);
  if (!match) {
    throw new GatewayError(400, `${where}: image_url must be an inline data URL (data:image/*;base64,...); remote URLs are not fetched`, {
      code: "invalid_image_url",
      param: "messages",
    });
  }
  return { mimeType: match[1], data: match[2] };
}

/**
 * User content → pi content. Strings stay strings (byte-identical path);
 * images become `{type:"image"}` parts. Text-only part lists collapse to a string.
 */
export function normalizeUserContent(content: unknown): string | any[] {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (!Array.isArray(content)) {
    throw new GatewayError(400, "messages[].content must be a string or a content-part array", {
      code: "invalid_messages",
      param: "messages",
    });
  }
  const parts: any[] = [];
  for (const part of content as any[]) {
    if (typeof part === "string") {
      parts.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" || part.type === "input_text") {
      parts.push({ type: "text", text: String(part.text ?? "") });
      continue;
    }
    if (part.type === "image_url" || part.type === "input_image") {
      const payload = dataUrlPayload(part.image_url ?? part.image ?? part.url ?? part, "messages");
      parts.push({ type: "image", ...payload });
      continue;
    }
    if (part.type === "image") {
      parts.push({
        type: "image",
        data: String(part.data ?? ""),
        mimeType: String(part.mimeType ?? part.mime_type ?? "image/png"),
      });
      continue;
    }
    // Unknown part (audio/file/...): ignore rather than fail the whole turn.
  }
  if (parts.every((p) => p.type === "text")) return parts.map((p) => p.text).join("");
  return parts;
}

function parseToolArguments(raw: unknown): { args: Record<string, unknown>; error?: string } {
  if (raw === null || raw === undefined || raw === "") return { args: {} };
  if (typeof raw === "object") return { args: raw as Record<string, unknown> };
  try {
    const parsed = JSON.parse(String(raw));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return { args: {}, error: "tool arguments must be a JSON object" };
  } catch (e) {
    return { args: {}, error: e instanceof Error ? e.message : String(e) };
  }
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

/** Collect `tool_call_id → tool name` from assistant history (OpenAI tool msgs carry no name). */
function toolNameIndex(messages: any[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const call of m.tool_calls) {
      const id = String(call?.id ?? "");
      const name = String(call?.function?.name ?? "");
      if (id && name) names.set(id, name);
    }
  }
  return names;
}

/** OpenAI `tools[]` → pi `Context.tools`. */
function normalizeTools(raw: unknown, warnings: string[]): any[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools: any[] = [];
  for (const entry of raw as any[]) {
    const fn = entry?.type === "function" ? entry.function : entry;
    const name = String(fn?.name ?? "");
    if (!name) {
      warnings.push("tools[] entry without a name was skipped");
      continue;
    }
    tools.push({
      name,
      description: String(fn?.description ?? ""),
      parameters: fn?.parameters && typeof fn.parameters === "object"
        ? fn.parameters
        : { type: "object", properties: {} },
    });
  }
  return tools.length ? tools : undefined;
}

export function parseChatRequest(body: any, model: any): ParsedChat {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new GatewayError(400, "request body must be a JSON object", { code: "invalid_request" });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new GatewayError(400, "messages is required and must be a non-empty array", {
      code: "invalid_messages",
      param: "messages",
    });
  }
  const warnings: string[] = [];

  const systemParts: string[] = [];
  if (typeof body.system === "string" && body.system.trim()) systemParts.push(body.system);

  const toolNames = toolNameIndex(body.messages);
  const messages: any[] = [];

  for (const message of body.messages as any[]) {
    if (!message || typeof message !== "object") {
      throw new GatewayError(400, "messages[] entries must be objects", { code: "invalid_messages", param: "messages" });
    }
    const role = String(message.role ?? "");

    if (SYSTEM_ROLES.has(role)) {
      const text = textOfContent(message.content);
      if (text) systemParts.push(text);
      continue;
    }

    if (role === "user") {
      const content = normalizeUserContent(message.content);
      if (typeof content === "string" && !content.trim()) {
        warnings.push("empty user message was skipped");
        continue;
      }
      messages.push({ role: "user", content, timestamp: Date.now() });
      continue;
    }

    if (role === "assistant") {
      const blocks: any[] = [];
      const text = textOfContent(message.content);
      if (text) blocks.push({ type: "text", text });
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const call of calls) {
        const id = String(call?.id ?? "");
        const name = String(call?.function?.name ?? "");
        if (!id || !name) {
          warnings.push("assistant tool_call without id/name was skipped");
          continue;
        }
        const parsed = parseToolArguments(call?.function?.arguments);
        blocks.push({
          type: "toolCall",
          id,
          name,
          arguments: parsed.args,
          ...(parsed.error ? { argumentsError: parsed.error } : {}),
        });
      }
      if (!blocks.length) {
        warnings.push("empty assistant message was skipped");
        continue;
      }
      messages.push({
        role: "assistant",
        content: blocks,
        api: model?.api,
        provider: model?.provider,
        model: model?.id,
        usage: zeroUsage(),
        stopReason: calls.length > 0 ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
      continue;
    }

    if (role === "tool" || role === "function") {
      const toolCallId = String(message.tool_call_id ?? (message.role === "function" ? message.name : ""));
      if (!toolCallId) {
        throw new GatewayError(400, "tool message requires tool_call_id", { code: "invalid_messages", param: "messages" });
      }
      const name = String(message.name || toolNames.get(toolCallId) || "tool");
      const content = normalizeUserContent(message.content);
      const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
      messages.push({
        role: "toolResult",
        toolCallId,
        toolName: name,
        content: parts,
        isError: message.is_error === true,
        timestamp: Date.now(),
      });
      continue;
    }

    throw new GatewayError(400, `unsupported message role "${role}"`, { code: "invalid_messages", param: "messages" });
  }

  const tools = normalizeTools(body.tools, warnings);
  let toolChoice: "auto" | "none" | undefined;
  if (body.tool_choice === "none") toolChoice = "none";
  else if (body.tool_choice === "auto") toolChoice = "auto";
  else if (body.tool_choice !== undefined && body.tool_choice !== null) {
    warnings.push(`tool_choice ${JSON.stringify(body.tool_choice)} degraded to "auto" (pi only models auto/none)`);
    toolChoice = "auto";
  }

  const maxTokensRaw = asNumber(body.max_completion_tokens) ?? asNumber(body.max_tokens);
  // Advanced config: respect the model's declared output cap (clamp, do not error —
  // CLIs routinely ask for more than a given model supports).
  const modelMax = Number(model?.maxTokens) || 0;
  const maxTokens = maxTokensRaw && modelMax ? Math.min(maxTokensRaw, modelMax) : maxTokensRaw;
  const temperature = asNumber(body.temperature);
  // Reasoning level: default "auto" = send nothing, so the model keeps its own thinking
  // behavior (forcing "minimal" downgraded reasoning models). A client's
  // reasoning_effort always wins ("none"/"off" = do not set it); AITI_MODEL_GATEWAY_REASONING
  // pins a level globally when desired. Empty-turn retries (below) still guard the
  // small-budget case that originally motivated a forced level.
  const reasoningEnv = process.env.AITI_MODEL_GATEWAY_REASONING || "auto";
  const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const mapEffort = (value: string): string | undefined => {
    const normalized = value.trim().toLowerCase();
    if (normalized === "none" || normalized === "off" || normalized === "auto") return undefined;
    return LEVELS.includes(normalized) ? normalized : undefined;
  };
  const reasoning = typeof body.reasoning_effort === "string"
    ? mapEffort(body.reasoning_effort)
    : mapEffort(reasoningEnv);

  const samplingParams: Record<string, unknown> = {};
  for (const key of ["top_p", "top_k", "min_p", "seed", "frequency_penalty", "presence_penalty", "repetition_penalty"]) {
    const value = asNumber(body[key]);
    if (value !== undefined) samplingParams[key] = value;
  }

  const n = asNumber(body.n);
  if (n !== undefined && n > 1) {
    throw new GatewayError(400, "only n=1 is supported by this gateway", {
      code: "unsupported_parameter",
      param: "n",
    });
  }
  for (const key of ["stop", "response_format", "logprobs", "logit_bias", "user", "metadata", "parallel_tool_calls"]) {
    if (body[key] !== undefined) warnings.push(`${key} is accepted but not honoured`);
  }

  if (!messages.length) {
    throw new GatewayError(400, "no usable messages after normalization (all were empty/unsupported)", {
      code: "invalid_messages",
      param: "messages",
    });
  }

  return {
    systemPrompt: systemParts.length ? systemParts.join("\n\n") : undefined,
    messages,
    tools,
    toolChoice,
    options: {
      ...(maxTokens ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(Object.keys(samplingParams).length ? { samplingParams } : {}),
    },
    stream: body.stream === true,
    includeUsage: body?.stream_options?.include_usage === true,
    warnings,
  };
}

/** Assistant content blocks → text (thinking blocks are not user-visible). */
export function textOfBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return (blocks as any[])
    .filter((b) => b?.type === "text")
    .map((b) => String(b.text ?? ""))
    .join("");
}

/** Assistant content blocks → OpenAI tool_calls. */
export function toolCallsOf(blocks: unknown): ToolCallShape[] {
  if (!Array.isArray(blocks)) return [];
  return (blocks as any[])
    .filter((b) => b?.type === "toolCall" && b?.name)
    .map((b) => ({
      id: String(b.id || `call_${Math.random().toString(36).slice(2, 10)}`),
      type: "function" as const,
      function: {
        name: String(b.name),
        arguments: JSON.stringify(b.arguments ?? {}),
      },
    }));
}

export function finishReasonOf(stopReason: unknown, hasToolCalls: boolean): "stop" | "length" | "tool_calls" {
  if (stopReason === "length") return "length";
  if (stopReason === "toolUse") return "tool_calls";
  return hasToolCalls ? "tool_calls" : "stop";
}

/** pi usage → OpenAI usage. */
export function openAiUsage(usage: any): any {
  if (!usage) return undefined;
  const prompt = Number(usage.input) || 0;
  const completion = Number(usage.output) || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number(usage.totalTokens) || prompt + completion,
    prompt_tokens_details: { cached_tokens: Number(usage.cacheRead) || 0 },
  };
}

export function completionPayload(opts: {
  id: string;
  created: number;
  model: string;
  assistant: any;
  usage?: any;
}): any {
  const text = textOfBlocks(opts.assistant?.content);
  const toolCalls = toolCallsOf(opts.assistant?.content);
  return {
    id: opts.id,
    object: "chat.completion",
    created: opts.created,
    model: opts.model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: text || (toolCalls.length ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReasonOf(opts.assistant?.stopReason, toolCalls.length > 0),
      logprobs: null,
    }],
    ...((opts.usage ?? opts.assistant?.usage) ? { usage: openAiUsage(opts.usage ?? opts.assistant.usage) } : {}),
  };
}

export function chunkPayload(opts: {
  id: string;
  created: number;
  model: string;
  delta: Record<string, unknown>;
  finishReason?: string | null;
  usage?: any;
  extra?: Record<string, unknown>;
}): any {
  return {
    id: opts.id,
    object: "chat.completion.chunk",
    created: opts.created,
    model: opts.model,
    choices: [{
      index: 0,
      delta: opts.delta,
      finish_reason: opts.finishReason ?? null,
      logprobs: null,
    }],
    ...(opts.usage ? { usage: openAiUsage(opts.usage) } : {}),
    ...(opts.extra ?? {}),
  };
}
