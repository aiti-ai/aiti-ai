/**
 * Archive package scan + index backfill.
 *
 * dev and prod share one dataDir + sessions dir + state/archive, but each keeps its own
 * index SQLite DB (see index-db-path.ts). An archive written by the peer instance leaves
 * this instance without a row — or with a live row whose file vanished. This module
 * scans the .pwarc manifests so reconcile can keep rows visible, and imports entries
 * missing from the index (messages + FTS included). The import runs inside the index
 * worker (worker-src/index-worker.ts) so large archives never parse on the host thread.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  readArchiveManifest, extractFromArchive, archivePackagesDir, type ArchiveFileEntry,
} from "./session-archive.ts";
import { parseSessionFile } from "./session-file.ts";
import type { SessionIndex } from "./session-index.ts";

export interface ArchiveEntryRef { packageRef: string; entry: ArchiveFileEntry; }
export interface ArchiveBackfillResult { scanned: number; imported: number; skipped: number; }

const scanCache = new Map<string, { key: string; map: Map<string, ArchiveEntryRef> }>();

/** Directory fingerprint: package writes/removes change the archive dir mtime/size/count. */
export function archiveDirKey(configDir: string): string {
  const dir = archivePackagesDir(configDir);
  try {
    const st = statSync(dir);
    let count = 0;
    for (const name of readdirSync(dir)) if (name.endsWith(".pwarc")) count++;
    return `${st.mtimeMs}:${st.size}:${count}`;
  } catch {
    return "missing";
  }
}

/** Local archive mutations (write/restore/delete) drop the cached manifest map right away;
 *  a rename can land within the same directory-mtime tick. */
export function invalidateArchiveScanCache(): void {
  scanCache.clear();
}

/** sessionId → { packageRef, manifest entry } across every .pwarc in state/archive. */
export function scanArchiveEntries(configDir: string): Map<string, ArchiveEntryRef> {
  const key = archiveDirKey(configDir);
  const hit = scanCache.get(configDir);
  if (hit && hit.key === key) return hit.map;
  const dir = archivePackagesDir(configDir);
  const map = new Map<string, ArchiveEntryRef>();
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".pwarc")); } catch { /* no archive dir yet */ }
  for (const packageRef of names) {
    const manifest = readArchiveManifest(join(dir, packageRef));
    if (!manifest) continue;
    for (const entry of manifest.files) {
      if (entry.sessionId) map.set(entry.sessionId, { packageRef, entry });
    }
  }
  scanCache.set(configDir, { key, map });
  return map;
}

/** Import archived sessions the index has no row for (peer-archived entries). */
export function backfillArchiveIndexIntoIndex(
  index: SessionIndex,
  configDir: string,
  opts?: { liveIds?: Iterable<string> },
): ArchiveBackfillResult {
  const scan = scanArchiveEntries(configDir);
  const ids = [...scan.keys()];
  if (!ids.length) return { scanned: 0, imported: 0, skipped: 0 };
  const liveIds = new Set(opts?.liveIds ?? []);
  const rows = new Map<string, unknown>();
  for (let i = 0; i < ids.length; i += 400) {
    for (const [id, row] of index.getSessionBatch(ids.slice(i, i + 400))) rows.set(id, row);
  }
  const dir = archivePackagesDir(configDir);
  let imported = 0;
  let skipped = 0;
  for (const [id, ref] of scan) {
    if (rows.has(id) || liveIds.has(id)) continue;
    // A live file at the original path belongs to the live list (sync indexes it).
    if (ref.entry.path && existsSync(ref.entry.path)) continue;
    try {
      const raw = extractFromArchive(join(dir, ref.packageRef), ref.entry);
      if (createHash("sha256").update(raw).digest("hex") !== ref.entry.sha256) { skipped++; continue; }
      const parsed = parseSessionFile(ref.entry.path, raw.toString("utf8"));
      if (!parsed || parsed.meta.id !== id) { skipped++; continue; }
      index.upsertArchivedParsed(parsed, ref.packageRef);
      imported++;
    } catch {
      skipped++;
    }
  }
  if (imported || skipped) {
    console.log(`[session-manager] archive index backfill: imported ${imported}, skipped ${skipped} (of ${ids.length} in packages)`);
  }
  return { scanned: ids.length, imported, skipped };
}
