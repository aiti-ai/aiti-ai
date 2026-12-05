/**
 * Session index DB path, scoped per pi-web instance.
 *
 * dev and prod can share one dataDir (`PI_WEB_DATA_DIR`), which means one SQLite file
 * with two writer connections. A peer's long write storm then holds the write lock past
 * `busy_timeout` and every write from the other instance fails with "database is locked"
 * (2026-11-29 outage: dev startup sync locked prod out -> prod deferred to main-thread
 * indexing -> event loop frozen). The index is regenerable cache data, so the dev
 * instance gets its own file: `index-dev.sqlite` next to prod's `index.sqlite`.
 */
import { join, dirname } from "node:path";

/** True when this process is the dev instance (pi-web dev dist). */
export function isDevInstance(): boolean {
  const v = process.env.PI_WEB_DEV_DIST;
  return !!v && v !== "0" && v !== "false";
}

/**
 * Index DB path for one instance.
 *
 * `PI_SM_INDEX_DB` is the explicit override (absolute path): operators point each
 * instance at its own file without relying on the dev-dist heuristic — e.g. the
 * dev drop-in sets it to `<cache>/index-dev.sqlite` so a shared PI_WEB_DATA_DIR
 * can never put two writers on one SQLite file. Otherwise:
 * `<cache>/index.sqlite` (prod) or `<cache>/index-dev.sqlite` (dev); `cacheDir`
 * wins over the configDir-derived default when the host provides it.
 */
export function indexDbPath(configDir: string, cacheDir?: string): string {
  const explicit = process.env.PI_SM_INDEX_DB?.trim();
  if (explicit) return explicit;
  const dir = cacheDir || join(dirname(configDir), "cache");
  return join(dir, isDevInstance() ? "index-dev.sqlite" : "index.sqlite");
}
