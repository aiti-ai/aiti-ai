#!/usr/bin/env node
/**
 * migrate-rename — move data from the old `aiti-demo-studio` id to `aiti-video-studio`.
 *
 * Extension ids determine ctx.stateDir/cacheDir, so the rename needs a one-shot data
 * migration. Idempotent: missing source dirs are skipped; existing destinations are merged.
 *
 * Usage: node tools/migrate-rename.mjs [--dry-run] [--old DIR] [--new DIR]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataRoot as hostDataRoot } from "@aiti-ai/ext-shared/paths";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const valueOf = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? resolve(args[i + 1]) : def;
};
const dataRoot = hostDataRoot();
const oldDir = valueOf("--old", join(dataRoot, "aiti-demo-studio"));
const newDir = valueOf("--new", join(dataRoot, "aiti-video-studio"));

function mergeMove(src, dest) {
  if (!existsSync(src)) return false;
  if (!existsSync(dest)) {
    if (dry) { console.log(`[dry] rename ${src} → ${dest}`); return true; }
    mkdirSync(join(dest, ".."), { recursive: true });
    renameSync(src, dest);
    console.log(`moved ${src} → ${dest}`);
    return true;
  }
  if (!statSync(dest).isDirectory()) throw new Error(`destination is not a directory: ${dest}`);
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dest, name);
    if (!existsSync(d)) {
      if (dry) { console.log(`[dry] merge ${s} → ${d}`); continue; }
      renameSync(s, d);
      console.log(`merged ${s} → ${d}`);
    } else if (statSync(s).isDirectory() && statSync(d).isDirectory()) {
      mergeMove(s, d);
    } else {
      console.warn(`skip existing ${d}`);
    }
  }
  if (!dry) { try { rmSync(src, { recursive: true, force: true }); } catch { /* leftover */ } }
  return true;
}

if (!existsSync(oldDir)) {
  console.log(`old data dir not found (already migrated): ${oldDir}`);
} else {
  mergeMove(oldDir, newDir);
}

// inner layout rename: <root>/state/demo-studio → <root>/state/video-studio (and cache)
for (const sub of ["state", "cache"]) {
  const base = join(newDir, sub);
  if (!existsSync(base)) continue;
  const from = join(base, "demo-studio");
  const to = join(base, "video-studio");
  if (!existsSync(from)) continue;
  if (dry) { console.log(`[dry] rename ${from} → ${to}`); continue; }
  mergeMove(from, to);
}

console.log(`[migrate] done${dry ? " (dry-run)" : ""}: ${newDir}`);
