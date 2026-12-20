/**
 * Session-binding prune helpers (plan R32): called opportunistically on session
 * writes — no timers, no polling. Empty bindings never hit the disk (C5); files
 * older than 60 days are dropped; past 2000 files the oldest `updatedAt` lose.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { policyDirs } from "./commit-policy-store.ts";

const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
const MAX_FILES = 2000;

export function pruneSessions(): void {
  const dir = policyDirs().sessionsDir;
  if (!existsSync(dir)) return;
  const now = Date.now();
  const entries: { file: string; updatedAt: number }[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    let updatedAt = 0;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { updatedAt?: number };
      updatedAt = Number(raw.updatedAt) || 0;
    } catch { updatedAt = 0; }
    if (!updatedAt) {
      try { updatedAt = statSync(file).mtimeMs; } catch { continue; }
    }
    if (now - updatedAt > MAX_AGE_MS) {
      rmSync(file, { force: true });
      continue;
    }
    entries.push({ file, updatedAt });
  }
  if (entries.length <= MAX_FILES) return;
  entries.sort((a, b) => a.updatedAt - b.updatedAt);
  for (const e of entries.slice(0, entries.length - MAX_FILES)) {
    rmSync(e.file, { force: true });
  }
}
