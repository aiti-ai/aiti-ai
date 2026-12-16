/**
 * tts-cache —— synthesized audio file cache (edge-tts mp3 + local wav)
 *
 * Design: sharded directory (first 2 hex chars of the cache key) to avoid large flat dirs.
 *   <cacheDir>/<key[0:2]>/<key>.<ext>
 *   - hit  -> readFile the audio back
 *   - miss -> synthesize, write, then read back (file is closed on write completion)
 *
 * Legacy flat files (from before sharding) are lazily migrated on access and swept by
 * cleanExpired/lruEvict (which scan both the shard tree and the legacy root).
 *
 * Multiple formats live side by side (.mp3 for edge-tts and mp3 fallback, .wav for the local
 * engine). Cleanup/statistics iterate every supported extension so old mp3 files keep being
 * reclaimed after the local engine shows up.
 *
 * Capacity policy (mtime semantics: write time = "last synthesis", which is equivalent to LRU
 * for never-rewritten cache files):
 *   - TTL_MS: mtime older than 30 days is expired (cleanExpired)
 *   - MAX_BYTES: over 1 GB -> delete oldest by mtime down to 80% (lruEvict)
 */
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";


export const TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_BYTES = 1024 * 1024 * 1024;     // 1 GB

/** Cache file extensions in use (edge-tts mp3, local engine wav/mp3). */
export const CACHE_EXTS = [".mp3", ".wav"] as const;

/**
 * Default data root (same precedence as @aiti-ai/ext-shared/paths dataRoot). Inlined
 * because this module is also loaded through an in-memory transpile in tests, where a
 * data: URL cannot resolve bare package specifiers.
 */
function defaultDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.PI_WEB_DATA_DIR || "").trim();
  if (explicit) return explicit;
  const devSuffix = (env.PI_WEB_DEV_DIR || "").trim();
  const web = env.PI_WEB_DEV_DIST === "1"
    ? join(homedir(), ".pi", devSuffix ? `web-${devSuffix}` : "web-dev")
    : join(homedir(), ".pi", "web");
  return join(web, "data");
}

export function ttsCacheDir(configDir?: string): string {
  return join(configDir || join(defaultDataRoot(), "aiti-ai-speek"), "cache", "tts-cache");
}

/** Cache area root (`<configDir>/cache`): venv/models/logs for the local service live here. */
export function cacheRoot(configDir?: string): string {
  return join(dirname(configDir || join(defaultDataRoot(), "aiti-ai-speek")), "cache");
}

function dirname(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? p.slice(0, i) : p;
}

export function isCacheFile(name: string): boolean {
  return (CACHE_EXTS as readonly string[]).some((ext) => name.endsWith(ext));
}

export function contentTypeOf(file: string): string {
  return file.endsWith(".wav") ? "audio/wav" : "audio/mpeg";
}

/** Shard subdirectory for a key (first 2 hex chars → 256 buckets). */
export function shardDir(dir: string, key: string): string {
  return join(dir, key.slice(0, 2));
}

/** Full cache file path for a key+ext pair. Creates the shard dir if needed. */
export function cacheFilePath(dir: string, key: string, ext: string): string {
  const sub = shardDir(dir, key);
  mkdirSync(sub, { recursive: true });
  return join(sub, key + ext);
}

/** Locate a cached file by content hash across all supported extensions. */
export function findCacheFile(dir: string, key: string): { file: string; ext: string } | null {
  const sub = shardDir(dir, key);
  for (const ext of CACHE_EXTS) {
    const file = join(sub, key + ext);
    if (existsSync(file)) return { file, ext };
  }
  // legacy flat layout fallback (pre-sharding)
  for (const ext of CACHE_EXTS) {
    const file = join(dir, key + ext);
    if (existsSync(file)) return { file, ext };
  }
  return null;
}

/** Delete cache files whose mtime exceeds TTL_MS (also drops 0-byte corrupt entries). */
export function cleanExpired(dir: string, now = Date.now()): { cleaned: number; bytes: number } {
  if (!existsSync(dir)) return { cleaned: 0, bytes: 0 };
  let cleaned = 0, bytes = 0;
  scanCacheFiles(dir, (p, st) => {
    if (now - st.mtimeMs > TTL_MS || st.size === 0) {
      unlinkSync(p);
      cleaned++;
      bytes += st.size;
    }
  });
  return { cleaned, bytes };
}

/** Over MAX_BYTES -> delete oldest by mtime down to 80%. */
export function lruEvict(dir: string, cap = MAX_BYTES): { removed: number; bytes: number } {
  if (!existsSync(dir)) return { removed: 0, bytes: 0 };
  const items: { p: string; mtime: number; size: number }[] = [];
  scanCacheFiles(dir, (p, st) => items.push({ p, mtime: st.mtimeMs, size: st.size }));
  const total = items.reduce((s, it) => s + it.size, 0);
  if (total <= cap) return { removed: 0, bytes: 0 };
  // mutable: the loop below subtracts each removed size; a const here threw inside the try block
  // (silently swallowed by the catch) and the sweep deleted every file instead of stopping at 80%.
  let remaining = total;
  items.sort((a, b) => a.mtime - b.mtime);
  const target = cap * 0.8;
  let removed = 0, bytes = 0;
  for (const it of items) {
    if (remaining <= target) break;
    try { unlinkSync(it.p); removed++; bytes += it.size; remaining -= it.size; } catch { /* skip */ }
  }
  return { removed, bytes };
}

/** Cache statistics (files + bytes across all formats). */
export function cacheStats(dir: string): { count: number; bytes: number; byExt: Record<string, number> } {
  const out = { count: 0, bytes: 0, byExt: { ".mp3": 0, ".wav": 0 } as Record<string, number> };
  scanCacheFiles(dir, (p, st) => {
    out.count++;
    out.bytes += st.size;
    const name = p.slice(p.lastIndexOf("/") + 1);
    const ext = name.endsWith(".wav") ? ".wav" : ".mp3";
    out.byExt[ext] = (out.byExt[ext] || 0) + 1;
  });
  return out;
}

/** Enumerate all cache files (shard dirs + legacy flat root), invoking callback with (path, stat). */
function scanCacheFiles(dir: string, cb: (p: string, st: { size: number; mtimeMs: number }) => void): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      // shard subdir: scan for cache files inside
      try {
        for (const f of readdirSync(full)) {
          if (!isCacheFile(f)) continue;
          const p = join(full, f);
          try { cb(p, statSync(p)); } catch { /* skip */ }
        }
      } catch { /* skip unreadable shard */ }
    } else if (entry.isFile() && isCacheFile(entry.name)) {
      // legacy flat file directly in cache root
      try { cb(full, statSync(full)); } catch { /* skip */ }
    }
  }
}

/** Startup cleanup (async, non-blocking): expire + over-capacity sweep. */
export async function startupCleanup(configDir?: string): Promise<void> {
  const dir = ttsCacheDir(configDir);
  if (!existsSync(dir)) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const exp = cleanExpired(dir);
    const lru = lruEvict(dir);
    if (exp.cleaned || lru.removed) {
      console.log(`[aiti-ai-speek] tts-cache cleanup: expired ${exp.cleaned} (${(exp.bytes / 1024 / 1024).toFixed(2)}MB) + LRU ${lru.removed} (${(lru.bytes / 1024 / 1024).toFixed(2)}MB)`);
    }
  } catch (e) {
    console.warn("[aiti-ai-speek] tts-cache startup cleanup failed:", e);
  }
}

export { mkdirSync };
