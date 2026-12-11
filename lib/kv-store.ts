/**
 * kv-store — the host's generic key/value state for extensions and UI clients.
 *
 * One JSON document per category under `<dataRoot>/pi-web-core/kv/`, shaped
 * `{ version: 1, rev, values }`: `values` is a flat string-keyed map of small JSON
 * values. Writes are optimistic (optional `ifRev`), serialized in-process per file,
 * locked against other instances and replaced atomically, so a client that read a
 * revision can merge and retry a 409 instead of clobbering a concurrent writer.
 *
 * What belongs here: small, non-regenerable UI/app state a client wants to see on
 * other browsers (search history, view preferences). Not secrets (use the secret
 * vault), not regenerable data (a cache), not settings schemas (extension settings).
 */
import { mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { dataRoot } from "./ext/data-dir.ts";
import { errorCode, errorMessage } from "./errors.ts";
import { serializeByKey } from "./key-serializer.ts";
import { readRegularFileText } from "./regular-file.ts";

export const KV_VERSION = 1;
/** Category = file name: a lowercase slug, so it can never leave the kv directory. */
export const KV_CATEGORY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const KV_MAX_KEY_LENGTH = 256;
/** One value's JSON (UTF-8 bytes); a history list or a small object, not a document. */
export const KV_MAX_VALUE_BYTES = 16 * 1024;
export const KV_MAX_FILE_BYTES = 256 * 1024;
export const KV_MAX_KEYS = 512;
export const KV_MAX_OPS = 64;

export interface KvSnapshot {
  rev: number;
  values: Record<string, unknown>;
}

export type KvOp =
  | { op: "set"; key: string; value: unknown }
  | { op: "delete"; key: string };

export interface KvUpdateRequest {
  /** Revision the client read; a mismatch answers 409 with the current snapshot. */
  ifRev?: number;
  ops?: KvOp[];
  /** Drop every value (the category keeps its revision and its file). */
  clear?: boolean;
}

export class KvError extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(message: string, status = 400, reason = "invalid") {
    super(message);
    this.name = "KvError";
    this.status = status;
    this.reason = reason;
  }
}

/** Another client wrote since `ifRev`; carries the snapshot to merge against. */
export class KvConflictError extends KvError {
  readonly snapshot: KvSnapshot;
  constructor(snapshot: KvSnapshot) {
    super("The category changed since the revision the client read", 409, "rev");
    this.name = "KvConflictError";
    this.snapshot = snapshot;
  }
}

/** Another process held the file's lock for longer than the retries wait. */
export class KvLockedError extends KvError {
  constructor() {
    super("Another instance holds this category's lock", 503, "locked");
    this.name = "KvLockedError";
  }
}

interface KvDocument extends KvSnapshot {
  version: typeof KV_VERSION;
}

const QUEUE_KEY: symbol = Symbol.for("pi-web:kv-store-write-queue");
// Same retry budget and compromised-lock handling as the session UI state: writes are
// serialized before the lock, so only another process holds it, and only briefly.
const LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
  onCompromised: (error: Error) => {
    console.warn(`[pi-web] a kv store lock was compromised: ${error.message}`);
  },
};

const HAZARDOUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function emptyDocument(): KvDocument {
  return { version: KV_VERSION, rev: 0, values: {} };
}

/** The category's file; validates the category so a name can never traverse directories. */
export function kvCategoryPath(category: string): string {
  if (typeof category !== "string" || !KV_CATEGORY_PATTERN.test(category)) {
    throw new KvError("category must match [a-z0-9][a-z0-9._-]{0,63}", 400, "category");
  }
  return join(dataRoot(), "pi-web-core", "kv", `${category}.json`);
}

/** A key a client may store: printable, bounded and never a prototype hazard. */
export function normalizeKvKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0 || key.length > KV_MAX_KEY_LENGTH) {
    throw new KvError(`key must be 1..${KV_MAX_KEY_LENGTH} characters`, 400, "key");
  }
  if (HAZARDOUS_KEYS.has(key) || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new KvError("key is not a usable map key", 400, "key");
  }
  return key;
}

/** JSON bytes of a value, refusing values that are not portable JSON. */
export function kvValueBytes(value: unknown): number {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new KvError("value is not JSON-serializable", 400, "value");
  }
  if (text === undefined) throw new KvError("value is not JSON-serializable", 400, "value");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > KV_MAX_VALUE_BYTES) {
    throw new KvError(`value is larger than ${KV_MAX_VALUE_BYTES} bytes`, 413, "value");
  }
  return bytes;
}

/** Keeps only plain string keys and JSON values from a hand-edited file; logs what it drops. */
function normalizeValues(raw: unknown): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return values;
  let accepted = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    // A counter, not Object.keys(values).length: a hand-edited file can carry
    // far more entries than the cap, and re-listing the accepted keys per
    // iteration would allocate that array once per entry.
    if (accepted >= KV_MAX_KEYS) {
      console.warn(`[pi-web] kv category has more than ${KV_MAX_KEYS} keys; the rest are dropped`);
      break;
    }
    if (HAZARDOUS_KEYS.has(key) || key.length === 0 || key.length > KV_MAX_KEY_LENGTH) continue;
    try {
      kvValueBytes(value);
    } catch {
      console.warn(`[pi-web] kv value "${key}" is unusable; dropped`);
      continue;
    }
    values[key] = value;
    accepted++;
  }
  return values;
}

function parseDocument(text: string): KvDocument | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const document = raw as Record<string, unknown>;
  if (document.version !== KV_VERSION) return null;
  const rev = document.rev;
  if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0) return null;
  return { version: KV_VERSION, rev, values: normalizeValues(document.values) };
}

function readDocument(path: string): { document: KvDocument; corrupt: boolean } {
  let text: string | undefined;
  try {
    text = readRegularFileText(path, KV_MAX_FILE_BYTES);
  } catch (error) {
    // Too large or not a regular file: as unusable as a parse failure.
    console.warn(`[pi-web] kv file ${path} is unreadable (${errorMessage(error)})`);
    return { document: emptyDocument(), corrupt: true };
  }
  if (text === undefined) return { document: emptyDocument(), corrupt: false };
  const parsed = parseDocument(text);
  if (parsed) return { document: parsed, corrupt: false };
  return { document: emptyDocument(), corrupt: true };
}

/** Sets an unparsable file aside beside itself; best effort. */
function backUpCorruptFile(path: string): void {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
    console.warn(`[pi-web] ${path} could not be parsed; moved it to ${backup} and started from an empty category`);
  } catch (error) {
    console.warn(`[pi-web] ${path} could not be parsed and could not be moved aside (${errorMessage(error)}); starting from an empty category`);
  }
}

function snapshot(document: KvDocument): KvSnapshot {
  return { rev: document.rev, values: structuredClone(document.values) };
}

/** Reads a category without creating it; a missing or unparsable file reads as empty. */
export function readKv(category: string): KvSnapshot {
  const path = kvCategoryPath(category);
  const { document, corrupt } = readDocument(path);
  if (corrupt) console.warn(`[pi-web] kv category "${category}" is unreadable; reading it as empty until the next write sets it aside`);
  return snapshot(document);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function validateRequest(request: KvUpdateRequest): void {
  if (request.ifRev !== undefined && (typeof request.ifRev !== "number" || !Number.isSafeInteger(request.ifRev) || request.ifRev < 0)) {
    throw new KvError("ifRev must be a non-negative integer", 400, "ifRev");
  }
  if (request.clear === true) {
    if (request.ops !== undefined && request.ops.length > 0) throw new KvError("clear and ops are mutually exclusive", 400, "request");
    return;
  }
  if (!Array.isArray(request.ops) || request.ops.length === 0) {
    throw new KvError("expected ops or clear", 400, "request");
  }
  if (request.ops.length > KV_MAX_OPS) throw new KvError(`at most ${KV_MAX_OPS} ops per request`, 400, "ops");
  for (const op of request.ops) {
    if (!op || typeof op !== "object") throw new KvError("each op must be an object", 400, "op");
    if (op.op !== "set" && op.op !== "delete") throw new KvError("op must be set or delete", 400, "op");
    normalizeKvKey((op as { key?: unknown }).key);
    if (op.op === "set") kvValueBytes((op as { value?: unknown }).value);
  }
}

/**
 * Applies `request` under the category's lock. A revision mismatch throws
 * KvConflictError with the current snapshot; a rejected request writes nothing.
 */
export function updateKv(category: string, request: KvUpdateRequest): Promise<KvSnapshot> {
  let path: string;
  try {
    path = kvCategoryPath(category);
    validateRequest(request);
  } catch (error) {
    return Promise.reject(error);
  }
  return serializeByKey(QUEUE_KEY, path, async () => {
    mkdirSync(dirname(path), { recursive: true });
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(path, LOCK_OPTIONS);
    } catch (error) {
      if (errorCode(error) === "ELOCKED") throw new KvLockedError();
      throw error;
    }
    try {
      const { document: current, corrupt } = readDocument(path);
      if (request.ifRev !== undefined && request.ifRev !== current.rev) {
        if (!corrupt) throw new KvConflictError(snapshot(current));
      }
      if (corrupt) backUpCorruptFile(path);

      const values = request.clear === true ? {} : structuredClone(current.values);
      let changed = corrupt;
      if (request.clear === true) {
        if (Object.keys(current.values).length > 0) changed = true;
      } else {
        for (const op of request.ops ?? []) {
          const key = op.key;
          if (op.op === "delete") {
            if (Object.prototype.hasOwnProperty.call(values, key)) {
              delete values[key];
              changed = true;
            }
          } else if (!Object.prototype.hasOwnProperty.call(values, key) || !sameJson(values[key], op.value)) {
            values[key] = op.value;
            changed = true;
          }
        }
      }
      if (!changed) return snapshot(current);

      if (Object.keys(values).length > KV_MAX_KEYS) {
        throw new KvError(`at most ${KV_MAX_KEYS} keys per category`, 413, "full");
      }
      const next: KvDocument = { version: KV_VERSION, rev: current.rev + 1, values };
      const text = JSON.stringify(next);
      if (Buffer.byteLength(text, "utf8") > KV_MAX_FILE_BYTES) {
        throw new KvError(`category is larger than ${KV_MAX_FILE_BYTES} bytes`, 413, "full");
      }
      writePrivateFileAtomicSync(path, text + "\n");
      return snapshot(next);
    } finally {
      try {
        await release();
      } catch {
        // A compromised lock was already reported through onCompromised.
      }
    }
  });
}