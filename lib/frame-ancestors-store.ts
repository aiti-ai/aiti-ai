// Persistence for the frame-ancestors allow-list (Node only — imported by instrumentation and the
// allow route, never by the middleware graph).
//
// Two distinct things live here:
//   · runtime allowances (lib/frame-ancestors.ts) — time-boxed, renewed by vhost traffic, gone on
//     restart unless persisted below;
//   · the persisted set — what the user explicitly ticked "remember" for. Only these are written to
//     the JSON file, so an exposed vhost never silently becomes a permanent policy change.
//
// The persisted set lives on globalThis: the middleware graph and route-handler graph are separate
// module instances and both may call into this module.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { registerFrameAncestor } from "./frame-ancestors";

const PERSISTED_KEY = "__piWebPersistedFrameAncestors";

function persistedSet(): Set<string> {
  const g = globalThis as unknown as Record<string, unknown>;
  if (!(g[PERSISTED_KEY] instanceof Set)) g[PERSISTED_KEY] = new Set<string>();
  return g[PERSISTED_KEY] as Set<string>;
}

export function allowListFile(): string {
  const explicit = (process.env.PI_WEB_FRAME_ANCESTORS_FILE || "").trim();
  if (explicit) return explicit;
  const dataDir = (process.env.PI_WEB_DATA_DIR || "").trim() || join(homedir(), ".pi", "web", "data");
  return join(dataDir, "frame-ancestors.json");
}

function readFileSources(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    const body = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(body?.sources) ? body.sources.filter((s: unknown) => typeof s === "string") : [];
  } catch (err) {
    console.warn(`[pi-web] frame-ancestors allow-list unreadable (${file}): ${String((err as Error)?.message || err)}`);
    return [];
  }
}

/** Read the persisted sources into the runtime set. Missing/corrupt file = empty list. */
export function loadFrameAncestorAllowList(): void {
  const file = allowListFile();
  const set = persistedSet();
  for (const source of readFileSources(file)) {
    set.add(source);
    registerFrameAncestor(source, null); // persisted entries never expire
  }
}

/**
 * Persist one source (the confirmation page's "remember" checkbox).
 * Upgrades a time-boxed runtime entry to a permanent one and writes ONLY the persisted set, so
 * temporary allowances (vhosts, 1h confirmations) never leak into the config file.
 */
export function persistFrameAncestor(source: string): string | null {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) return null;
  const stored = registerFrameAncestor(trimmed, null);
  if (!stored) return null;
  const file = allowListFile();
  const set = persistedSet();
  // First call in this process: seed from the file so a write never drops existing entries
  // (instrumentation loads them at boot; a hot-reloaded route can run before that happens).
  if (set.size === 0) for (const existing of readFileSources(file)) set.add(existing);
  if (set.has(stored)) return stored; // already persisted: no disk write
  set.add(stored);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ sources: [...set] }, null, 2) + "\n", "utf8");
  } catch (err) {
    // Runtime registration still holds for this process; only the restart survival is lost.
    console.warn(`[pi-web] frame-ancestors allow-list not persisted (${file}): ${String((err as Error)?.message || err)}`);
  }
  return stored;
}
