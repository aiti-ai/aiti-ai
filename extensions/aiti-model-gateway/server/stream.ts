/**
 * pi assistant event stream → OpenAI chat completion (JSON or SSE).
 *
 * Streaming is real: deltas are forwarded as they arrive from the provider.
 * A provider that does not stream internally simply yields one delta at the
 * end; the wire format is identical, so clients never need a fallback path.
 */

import { GatewayError } from "./errors.ts";
import { chunkPayload, finishReasonOf, openAiUsage } from "./openai.ts";

const encoder = new TextEncoder();

function frame(payload: unknown): Uint8Array<ArrayBuffer> {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`) as Uint8Array<ArrayBuffer>;
}

const DONE_FRAME = encoder.encode("data: [DONE]\n\n") as Uint8Array<ArrayBuffer>;

export const SSE_HEADERS: Record<string, string> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
  connection: "keep-alive",
  // Defensive: nginx honours this even if a location forgets proxy_buffering off.
  "x-accel-buffering": "no",
};

/** Drain an event stream into the final assistant message (non-streaming path). */
export async function collectCompletion(events: AsyncIterable<any>): Promise<any> {
  let message: any = null;
  for await (const event of events as any) {
    if (event?.type === "done") {
      message = event.message;
      continue;
    }
    if (event?.type === "error") {
      const reason = String(event.error?.errorMessage || event.reason || "upstream error");
      throw new GatewayError(502, `upstream provider error: ${reason}`, { code: "upstream_error" });
    }
  }
  if (!message) throw new GatewayError(502, "upstream provider returned no message", { code: "upstream_error" });
  if (message.stopReason === "error") {
    throw new GatewayError(502, `upstream provider error: ${message.errorMessage || "unknown"}`, { code: "upstream_error" });
  }
  return message;
}

export interface SseOptions {
  events: AsyncIterable<any>;
  id: string;
  created: number;
  model: string;
  includeUsage: boolean;
  emitReasoning: boolean;
  signal?: AbortSignal;
  /** Called when the client disconnects (abort the upstream request). */
  onCancel?: () => void;
  /** Called once with the final message on success (usage accounting / logging). */
  onDone?: (message: any) => void;
  /** Called exactly once when the stream reaches any terminal state (done, error, truncated, thrown, client-cancelled). */
  onSettled?: () => void;
}

/** Convert the pi event stream into an OpenAI SSE byte stream. */
export function streamToSSE(options: SseOptions): ReadableStream<Uint8Array> {
  const { events, id, created, model, includeUsage, emitReasoning } = options;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        try { options.onSettled?.(); } catch { /* listener error must not break the stream */ }
      };
      // contentIndex (pi) → { index: OpenAI tool_calls index, nameSent: start chunk carried a name }
      const toolIndex = new Map<number, number>();
      const toolNameSent = new Map<number, boolean>();
      let nextToolIndex = 0;
      let sawToolCall = false;
      let finished = false;

      const emit = (delta: Record<string, unknown>, finishReason?: string | null) => {
        controller.enqueue(frame(chunkPayload({ id, created, model, delta, finishReason })));
      };

      const finish = (stopReason: unknown, usage?: any) => {
        if (finished) return;
        finished = true;
        emit({}, finishReasonOf(stopReason, sawToolCall));
        if (includeUsage && usage) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            id, object: "chat.completion.chunk", created, model,
            choices: [], usage: openAiUsage(usage),
          })}\n\n`));
        }
        controller.enqueue(DONE_FRAME);
      };

      try {
        emit({ role: "assistant" });
        for await (const event of events as any) {
          switch (event?.type) {
            case "text_delta":
              if (event.delta) emit({ content: event.delta });
              break;
            case "thinking_delta":
              if (emitReasoning && event.delta) emit({ reasoning_content: event.delta });
              break;
            case "toolcall_start": {
              const contentIndex = Number(event.contentIndex);
              const index = nextToolIndex++;
              toolIndex.set(contentIndex, index);
              sawToolCall = true;
              const call = event.partial?.content?.[contentIndex] ?? {};
              const name = String(call?.name ?? "");
              toolNameSent.set(index, Boolean(name));
              emit({
                tool_calls: [{
                  index,
                  id: String(call?.id || `call_${index}`),
                  type: "function",
                  function: { name, arguments: "" },
                }],
              });
              break;
            }
            case "toolcall_delta": {
              const contentIndex = Number(event.contentIndex);
              const index = toolIndex.get(contentIndex);
              if (index === undefined) break;
              emit({
                tool_calls: [{
                  index,
                  function: { arguments: String(event.delta ?? "") },
                }],
              });
              break;
            }
            case "toolcall_end": {
              const contentIndex = Number(event.contentIndex);
              const index = toolIndex.get(contentIndex);
              const call = event.toolCall ?? event.partial?.content?.[contentIndex];
              // Some providers reveal id/name only at the end: send one corrective chunk
              // carrying the final name + complete arguments (clients overwrite by index).
              if (index !== undefined && toolNameSent.get(index) === false && call?.name) {
                toolNameSent.set(index, true);
                emit({
                  tool_calls: [{
                    index,
                    id: String(call?.id || `call_${index}`),
                    type: "function",
                    function: { name: String(call.name), arguments: JSON.stringify(call.arguments ?? {}) },
                  }],
                });
              }
              break;
            }
            case "done":
              options.onDone?.(event.message);
              finish(event.reason ?? event.message?.stopReason, event.message?.usage);
              settle();
              break;
            case "error": {
              const message = String(event.error?.errorMessage || event.reason || "upstream provider error");
              const payload = { error: { message, type: "server_error", code: "upstream_error" } };
              controller.enqueue(frame(payload));
              if (!finished) {
                finished = true;
                controller.enqueue(DONE_FRAME);
              }
              settle();
              break;
            }
            default:
              break; // text_start / text_end / thinking_start / thinking_end / start
          }
          if (finished) break;
        }
        if (!finished) {
          // The stream ended without done/error (provider dropped the socket).
          const payload = { error: { message: "upstream stream ended without a final message", type: "server_error", code: "upstream_truncated" } };
          controller.enqueue(frame(payload));
          controller.enqueue(DONE_FRAME);
          finished = true;
          settle();
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        try {
          controller.enqueue(frame({ error: { message, type: "server_error", code: "upstream_error" } }));
          if (!finished) controller.enqueue(DONE_FRAME);
        } catch {
          /* controller already closed by the client */
        }
        settle();
      } finally {
        settle(); // belt-and-suspenders: exactly-once via the settled guard
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() {
      // Client went away: abort the upstream request so the provider stops billing.
      try { options.onCancel?.(); } catch { /* ignore */ }
      try { options.onSettled?.(); } catch { /* ignore */ }
    },
  } as UnderlyingSource<Uint8Array>);
}
