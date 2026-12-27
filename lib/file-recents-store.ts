import { closeSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { errorMessage, errorCode } from "./errors.ts";
import { serializeByKey } from "./key-serializer.ts";
import { readRegularFileText } from "./regular-file.ts";
import {
  FILE_RECENTS_MAX_BYTES,
  parseRecentDocument,
  serializeRecents,
  trimRecentsToBytes,
  type RecentEntry,
} from "./file-recents-shared.ts";

/**
 * Server-side store for the right dock's recent files/folders. Mirrors the
 * session UI state writer: in-process serialization, a cross-process lock,
 * atomic private replacement, and corrupt files moved aside instead of
 * silently overwritten. Reads never rewrite the file.
 */

const QUEUE_KEY: symbol = Symbol.for("pi-web:file-recents-write-queue");
const LOCK_OPTIONS = {
  stale: 10_000,
  retries: { retries: 10, factor: 1.2, minTimeout: 50, maxTimeout: 300 },
  onCompromised: (error: Error) => {
    console.warn(`[pi-web] the recent files lock was compromised: ${error.message}`);
  },
};

export function getFileRecentsPath(): string {
  return process.env.PI_WEB_FILE_RECENTS_FILE || join(getAgentDir(), "pi-web-file-recents.json");
}

/** Never throws: missing, corrupt or unreadable means an empty list. */
export function readFileRecents(path?: string): RecentEntry[] {
  try {
    const target = path ?? getFileRecentsPath();
    return parseRecentDocument(readRegularFileText(target, FILE_RECENTS_MAX_BYTES)).entries;
  } catch (error) {
    console.warn(`[pi-web] could not read recent files: ${errorMessage(error)}`);
    return [];
  }
}

function hasEntryArray(text: string | undefined): boolean {
  if (!text) return false;
  try {
    return Array.isArray((JSON.parse(text) as { entries?: unknown })?.entries);
  } catch {
    return false;
  }
}

function backUpCorruptFile(path: string): void {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
    console.warn(`[pi-web] ${path} could not be parsed; moved it to ${backup} and started from an empty recent list`);
  } catch (error) {
    console.warn(`[pi-web] could not set aside ${path} (${errorMessage(error)}); starting from an empty recent list`);
  }
}

/** Applies `edit` under lock and returns the state actually written. */
export function updateFileRecents(
  edit: (entries: RecentEntry[]) => RecentEntry[],
  path?: string,
): Promise<RecentEntry[]> {
  const target = path ?? getFileRecentsPath();
  return serializeByKey(QUEUE_KEY, target, async () => {
    mkdirSync(dirname(target), { recursive: true });
    // proper-lockfile stats the target before creating its lock directory.
    closeSync(openSync(target, "a"));
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(target, LOCK_OPTIONS);
    } catch (error) {
      if (errorCode(error) === "ELOCKED") return readFileRecents(target);
      throw error;
    }
    try {
      let text: string | undefined;
      try {
        if (statSync(target).size > FILE_RECENTS_MAX_BYTES) {
          // A hand-edited or runaway file must not permanently break writes.
          backUpCorruptFile(target);
        } else {
          text = readRegularFileText(target, FILE_RECENTS_MAX_BYTES);
        }
      } catch (error) {
        if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") throw error;
      }
      const parsed = parseRecentDocument(text);
      if (text && !hasEntryArray(text)) {
        backUpCorruptFile(target);
      }
      const next = trimRecentsToBytes(edit(parsed.entries));
      writePrivateFileAtomicSync(target, serializeRecents(next));
      return next;
    } finally {
      try {
        await release();
      } catch {
        // A compromised lock was already reported by proper-lockfile.
      }
    }
  });
}
