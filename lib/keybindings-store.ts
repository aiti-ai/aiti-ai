/**
 * keybindings-store — the user's binding overrides on disk.
 *
 * One small JSON document under the agent dir (`PI_WEB_KEYBINDINGS_FILE`
 * overrides the path), next to the other user state files. Same discipline as
 * the recent-files store: in-process serialization per path, a cross-process
 * lock, atomic private replacement, and a corrupt file moved aside instead of
 * silently overwritten. Reads never rewrite the file.
 *
 * The file is only the user layer; the defaults live in the code and in the
 * extension manifests, so an unreadable file costs the overrides and nothing
 * else.
 */

import { closeSync, mkdirSync, openSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { errorCode, errorMessage } from "./errors.ts";
import { serializeByKey } from "./key-serializer.ts";
import { readRegularFileText } from "./regular-file.ts";
import {
  KEYBINDINGS_MAX_BYTES,
  parseKeybindingsDocument,
  serializeKeybindings,
  type KeybindingsDocument,
} from "./keybindings-shared.ts";

const QUEUE_KEY: symbol = Symbol.for("pi-web:keybindings-write-queue");
const LOCK_OPTIONS = {
  stale: 10_000,
  retries: { retries: 10, factor: 1.2, minTimeout: 50, maxTimeout: 300 },
  onCompromised: (error: Error) => {
    console.warn(`[pi-web] the keybindings lock was compromised: ${error.message}`);
  },
};

export function getKeybindingsPath(): string {
  return process.env.PI_WEB_KEYBINDINGS_FILE || join(getAgentDir(), "pi-web-bindings.json");
}

/** Never throws: missing, corrupt or unreadable reads as the empty document. */
export function readKeybindings(path?: string): KeybindingsDocument {
  const target = path ?? getKeybindingsPath();
  try {
    const text = readRegularFileText(target, KEYBINDINGS_MAX_BYTES);
    return parseKeybindingsDocument(text).doc;
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") {
      console.warn(`[pi-web] could not read keybindings: ${errorMessage(error)}`);
    }
    return parseKeybindingsDocument(undefined).doc;
  }
}

function backUpCorruptFile(path: string): void {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
    console.warn(`[pi-web] ${path} could not be parsed; moved it to ${backup} and started from the shipped defaults`);
  } catch (error) {
    console.warn(`[pi-web] could not set aside ${path} (${errorMessage(error)}); starting from the shipped defaults`);
  }
}

/** Replaces the document under lock and returns what was written. */
export function writeKeybindings(doc: KeybindingsDocument, path?: string): Promise<KeybindingsDocument> {
  const target = path ?? getKeybindingsPath();
  return serializeByKey(QUEUE_KEY, target, async () => {
    mkdirSync(dirname(target), { recursive: true });
    // proper-lockfile stats the target before creating its lock directory.
    closeSync(openSync(target, "a"));
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(target, LOCK_OPTIONS);
    } catch (error) {
      if (errorCode(error) === "ELOCKED") return readKeybindings(target);
      throw error;
    }
    try {
      let text: string | undefined;
      try {
        if (statSync(target).size > KEYBINDINGS_MAX_BYTES) backUpCorruptFile(target);
        else text = readRegularFileText(target, KEYBINDINGS_MAX_BYTES);
      } catch (error) {
        if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") throw error;
      }
      if (text) {
        const parsed = parseKeybindingsDocument(text);
        if (parsed.corrupt) backUpCorruptFile(target);
      }
      writePrivateFileAtomicSync(target, serializeKeybindings(doc));
      return doc;
    } finally {
      try {
        await release();
      } catch {
        // A compromised lock was already reported by proper-lockfile.
      }
    }
  });
}