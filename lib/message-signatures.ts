import { isRecord } from "./is-record.ts";
const SIGNATURE_FIELDS = ["thinkingSignature", "textSignature", "thoughtSignature"] as const;

/** Signatures are provider JSON blobs; refuse anything absurd before parsing. */
const MAX_THINKING_SIGNATURE_CHARS = 256 * 1024;
const MAX_REASONING_SUMMARY_CHARS = 10_000;

export interface ThinkingSignatureMetadata {
  /** The signature carries non-empty encrypted reasoning. */
  encrypted: boolean;
  /** Plain-text summary from the reasoning item, if the provider returned one. */
  summary: string;
}

/**
 * Reads the displayable part of a thinking signature: whether it carries
 * encrypted reasoning and its plain-text summary. The ciphertext itself is
 * never returned. Malformed, oversized, or non-JSON signatures yield nothing.
 */
export function describeThinkingSignature(signature: string): ThinkingSignatureMetadata {
  const none: ThinkingSignatureMetadata = { encrypted: false, summary: "" };
  if (!signature || signature.length > MAX_THINKING_SIGNATURE_CHARS) return none;
  let parsed: unknown;
  try {
    parsed = JSON.parse(signature);
  } catch {
    return none;
  }
  if (!isRecord(parsed)) return none;
  const encrypted = typeof parsed.encrypted_content === "string" && parsed.encrypted_content.length > 0;
  let summary = "";
  if (Array.isArray(parsed.summary)) {
    summary = parsed.summary
      .map((item) => (typeof item === "string" ? item : isRecord(item) && typeof item.text === "string" ? item.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim()
      .slice(0, MAX_REASONING_SUMMARY_CHARS);
  }
  return { encrypted, summary };
}

/** Provider signatures belong to model context, not browser display copies. */
export function withoutContentSignatures<T>(block: T): T {
  if (!isRecord(block) || !SIGNATURE_FIELDS.some((field) => Object.hasOwn(block, field))) return block;
  const content: Record<string, unknown> = { ...block };
  // An empty thinking block may still carry reasoning the provider encrypted.
  // Keep only what the browser may show (a marker and the summary) before the
  // signature itself is dropped; the ciphertext never leaves the server.
  if (
    content.type === "thinking"
    && typeof content.thinking === "string" && content.thinking.trim() === ""
    && typeof content.thinkingSignature === "string"
  ) {
    const meta = describeThinkingSignature(content.thinkingSignature);
    if (meta.encrypted) content.encryptedReasoning = true;
    if (meta.summary) content.reasoningSummary = meta.summary;
  }
  for (const field of SIGNATURE_FIELDS) delete content[field];
  return content as T;
}

export function withoutMessageSignatures<T>(message: T): T {
  if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block: unknown) => {
    const projected = withoutContentSignatures(block);
    changed ||= projected !== block;
    return projected;
  });
  return changed ? { ...message, content } as T : message;
}
