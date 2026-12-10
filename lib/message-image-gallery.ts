/**
 * Message image gallery — the flat image sequence of the messages the chat
 * currently has loaded.
 *
 * The image viewer is a floating singleton owned by the file-editor extension;
 * it knows nothing about the transcript. This module turns `messages` into a
 * flat, ordered list of images with their message coordinates, so the viewer can
 * step through them (previous / next) and show "3/12 · message #18" without any
 * DOM lookup: unrendered messages (lazy paging, collapsed turns) still count.
 */

import type { AgentMessage, ImageContent } from "./types.ts";
import { imageSrc } from "./image-content.ts";
import { isHiddenCustomMessage } from "./message-display.ts";

export type GalleryImageRole = "user" | "custom" | "toolResult";

/**
 * Cross-bundle event: the image viewer (aiti-editor) asks the chat window to scroll to the
 * message that carries an image ("locate"). Same literal in the extension's bundle.
 */
export const LOCATE_MESSAGE_EVENT = "aiti-editor:locate-message";

/** Event payload: the message's entry id plus the clicked image (for a precise highlight). */
export interface LocateMessageDetail {
  entryId: string;
  /** Index in the rendered transcript (0-based): resolves the anchor without a history scan. */
  messageIndex?: number;
  src?: string;
  imageIndex?: number;
}

export interface GalleryImage {
  /** Stable identity within one collection pass. */
  key: string;
  src: string;
  alt?: string;
  /** Entry id of the message carrying the image (absent for streaming placeholders). */
  entryId?: string;
  /** Index of the message in the transcript (0-based; the UI shows +1). */
  messageIndex: number;
  /** Index of the image inside its message (0-based). */
  imageIndex: number;
  /** Total images in that message (for "2/3" style counters). */
  imageCount: number;
  role: GalleryImageRole;
}

/** Image blocks of one message, in content order. */
function imagesOf(message: AgentMessage): ImageContent[] {
  if (message.role === "assistant" || message.role === "bashExecution") return [];
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content.filter((block): block is ImageContent => !!block && (block as { type?: string }).type === "image");
}

/** Messages that never contribute images to the gallery (hidden or non-visual). */
function skipMessage(message: AgentMessage): boolean {
  if (message.role === "assistant" || message.role === "bashExecution") return true;
  if (isHiddenCustomMessage(message)) return true;
  // Compaction summaries render a dedicated card without images.
  if (message.role === "custom" && (message as { customType?: string }).customType === "compaction") return true;
  return false;
}

/**
 * Flatten the transcript into the gallery order: messages first, content blocks
 * inside each message, keeping every non-empty image src.
 */
export function collectMessageImages(
  messages: readonly AgentMessage[],
  entryIds?: readonly (string | undefined)[] | null,
): GalleryImage[] {
  const items: GalleryImage[] = [];
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex];
    if (!message || skipMessage(message)) continue;
    const role = (message as { role: GalleryImageRole }).role;
    if (role !== "user" && role !== "custom" && role !== "toolResult") continue;
    const images = imagesOf(message);
    if (images.length === 0) continue;
    const entryId = entryIds?.[messageIndex];
    const count = images.length;
    let imageIndex = 0;
    for (const image of images) {
      const src = imageSrc(image);
      const at = imageIndex++;
      if (!src) continue;
      items.push({
        key: `${entryId ?? "#" + messageIndex}:${at}`,
        src,
        entryId,
        messageIndex,
        imageIndex: at,
        imageCount: count,
        role,
      });
    }
  }
  return items;
}

/**
 * Find the clicked image: entry id + src first (same image may appear in several
 * messages), then a plain src match, then -1 (= no navigation).
 */
export function resolveGalleryIndex(
  items: readonly GalleryImage[],
  target: { entryId?: string; src: string },
): number {
  if (!target.src) return -1;
  if (target.entryId) {
    const exact = items.findIndex((item) => item.entryId === target.entryId && item.src === target.src);
    if (exact >= 0) return exact;
  }
  return items.findIndex((item) => item.src === target.src);
}