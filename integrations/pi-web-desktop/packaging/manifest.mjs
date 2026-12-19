// Artifact manifest and checksums shared by every packaging target.
//
// desktop.json is the update manifest the pi-web host already consumes
// (lib/desktop-update.ts): channels.<name> = { launcher, shell, minPiWeb,
// assets: { "<platform>-<arch>-<format>": { url, sha256 } } }. Packaging only
// writes the entries it produced; other channels/architectures in an existing
// file are preserved so per-platform CI jobs can merge into one manifest.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Stable asset key: <platform>-<arch>-<format> (e.g. linux-x64-deb). */
export function assetKey({ platform, arch, format }) {
  return `${platform}-${arch}-${format}`;
}

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Merge one channel entry (and its assets) over an existing manifest. */
export function mergeManifest(existing, update) {
  const out = existing && typeof existing === "object" ? structuredClone(existing) : {};
  out.channels = out.channels && typeof out.channels === "object" ? out.channels : {};
  for (const [channel, entry] of Object.entries(update.channels ?? {})) {
    const current = out.channels[channel] && typeof out.channels[channel] === "object" ? out.channels[channel] : {};
    const merged = { ...current, ...entry };
    merged.assets = { ...(current.assets ?? {}), ...(entry.assets ?? {}) };
    out.channels[channel] = merged;
  }
  if (!out.notesUrl && update.notesUrl) out.notesUrl = update.notesUrl;
  return out;
}

/** checksums.txt over the given file names, sorted, sha256sum-compatible. */
export function writeChecksums(outDir, files) {
  const unique = [...new Set(files)].sort();
  const lines = unique.map((name) => `${sha256File(join(outDir, name))}  ${name}`);
  writeFileSync(join(outDir, "checksums.txt"), `${lines.join("\n")}\n`);
  return unique;
}

export function fileExists(path) {
  return existsSync(path);
}
