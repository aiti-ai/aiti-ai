/**
 * File-identity stamps: a CLI's version answer is cached against the identity of
 * the file it came from, so an unchanged binary never pays for a second
 * `--version` run (each one starts a full CLI runtime).
 */
import { stat } from "node:fs/promises";
import { AGENT_CLI_LIMITS } from "./types.ts";

export interface FileStamp {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}

export function stampOf(info: FileStamp): string {
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}`;
}

/** Stat a file; null when it does not exist (or cannot be read). */
export async function fileStamp(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    return stampOf({ dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, size: info.size });
  } catch {
    return null;
  }
}

export interface VersionCacheEntry {
  stamp: string;
  version: string | null;
  at: number;
}

/**
 * Decide whether a probe is needed:
 * - force always probes;
 * - a changed stamp probes (the binary was replaced);
 * - a known version on the same stamp is reused forever;
 * - an unread version is retried only after `unreadRetryMs`.
 */
export function shouldProbe(
  entry: VersionCacheEntry | undefined,
  stamp: string | null,
  now: number,
  opts: { force?: boolean; unreadRetryMs?: number } = {},
): boolean {
  if (opts.force) return true;
  if (!entry || stamp === null || entry.stamp !== stamp) return true;
  if (entry.version) return false;
  return now - entry.at >= (opts.unreadRetryMs ?? AGENT_CLI_LIMITS.unreadRetryMs);
}

/** A tiny bounded cache: CLI count is small, but never grow without limit across reloads. */
export class VersionCache {
  private readonly entries = new Map<string, VersionCacheEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  get(key: string): VersionCacheEntry | undefined {
    return this.entries.get(key);
  }

  set(key: string, entry: VersionCacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  toJSON(): Record<string, VersionCacheEntry> {
    return Object.fromEntries(this.entries);
  }

  static fromJSON(raw: unknown): VersionCache {
    const cache = new VersionCache();
    if (raw && typeof raw === "object") {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const entry = value as VersionCacheEntry;
        if (entry && typeof entry.stamp === "string" && typeof entry.at === "number") {
          cache.set(key, { stamp: entry.stamp, version: entry.version ?? null, at: entry.at });
        }
      }
    }
    return cache;
  }
}
