/**
 * session-manager handoff - the full record as JSONL.
 *
 * One JSON object per line with an explicit `type`, so the agent taking over
 * can grep by index or keyword and read only the sections it needs. The shape
 * is ours (v1), deliberately decoupled from pi's internal session format.
 */
import type { IndexedMessage, ParsedSessionFile } from "../session-file.ts";

export const HANDOFF_JSONL_VERSION = 1;
export const HANDOFF_MAX_TEXT_CHARS = 32_000;
export const HANDOFF_MAX_THINKING_CHARS = 8_000;

export interface HandoffJsonlSource {
  agentId: string;
  sourceSid: string;
  sourcePath?: string;
  generatedAt: string;
}

export interface HandoffJsonlCounts {
  user: number;
  assistant: number;
  tool: number;
  other: number;
  total: number;
}

export interface HandoffJsonlResult {
  lines: string[];
  counts: HandoffJsonlCounts;
  bytes: number;
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n...[truncated ${value.length - max} chars]`;
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** Tool rows also carry a fallback text line; skip it when the tool object is written. */
function isToolFallbackText(text: string): boolean {
  return /^\s*(?:🛠|\[tool\])/.test(text);
}

export function buildHandoffJsonl(
  parsed: ParsedSessionFile,
  source: HandoffJsonlSource
): HandoffJsonlResult {
  const counts: HandoffJsonlCounts = { user: 0, assistant: 0, tool: 0, other: 0, total: 0 };
  const lines: string[] = [
    line({
      v: HANDOFF_JSONL_VERSION,
      type: "meta",
      source: {
        agent: source.agentId,
        sid: source.sourceSid,
        ...(source.sourcePath ? { path: source.sourcePath } : {}),
      },
      cwd: parsed.meta.cwd,
      ...(parsed.meta.name ? { name: parsed.meta.name } : {}),
      createdAt: parsed.meta.created,
      modifiedAt: parsed.meta.modified,
      messageCount: parsed.meta.messageCount,
      generatedAt: source.generatedAt,
    }),
  ];

  parsed.messages.forEach((message: IndexedMessage, offset: number) => {
    const index = offset + 1;
    const images = message.images?.length ?? 0;
    const tool = message.tool;
    if (tool) {
      counts.tool++;
      lines.push(
        line({
          v: HANDOFF_JSONL_VERSION,
          type: "tool",
          index,
          ...(message.ts ? { ts: message.ts } : {}),
          name: tool.name,
          input: tool.input,
          ...(tool.output ? { output: clip(tool.output, HANDOFF_MAX_TEXT_CHARS) } : {}),
          ...(tool.isError ? { isError: true } : {}),
        })
      );
    }
    const text = typeof message.text === "string" ? message.text : "";
    const keepText = text.trim() !== "" && !(tool && isToolFallbackText(text));
    if (!keepText && images === 0) return;
    const role = typeof message.role === "string" && message.role ? message.role : "unknown";
    if (role === "user") counts.user++;
    else if (role === "assistant") counts.assistant++;
    else counts.other++;
    lines.push(
      line({
        v: HANDOFF_JSONL_VERSION,
        type: "message",
        index,
        ...(message.ts ? { ts: message.ts } : {}),
        role,
        text: [
          keepText ? clip(text, HANDOFF_MAX_TEXT_CHARS) : "",
          images > 0 ? `[${images} image(s) omitted from the handoff record]` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        ...(message.model ? { model: message.model } : {}),
        ...(message.provider ? { provider: message.provider } : {}),
        ...(message.thinking ? { thinking: clip(message.thinking, HANDOFF_MAX_THINKING_CHARS) } : {}),
        ...(images > 0 ? { imageCount: images } : {}),
      })
    );
  });

  counts.total = counts.user + counts.assistant + counts.tool + counts.other;
  const joined = lines.join("");
  return { lines, counts, bytes: Buffer.byteLength(joined, "utf8") };
}
