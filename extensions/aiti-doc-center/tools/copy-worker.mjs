#!/usr/bin/env node
/**
 * Copy the worker source into dist/ with a staleness guard.
 *
 * Background: the extension used to carry two worker implementations — worker-src/doc-worker.ts
 * (built by vite) and client/src/doc-worker.mjs (copied by a one-line postbuild). Only the .mjs
 * was ever deployed, so the .ts drifted out of sync unnoticed (it was missing the source='db'
 * tag migration and docs.kind). The .ts is gone; this script is the only path into dist/.
 *
 * Guard: both files carry `const MARK_SNAPSHOT = "<ISO date>"`. If dist/ was already updated to
 * a newer snapshot than the source (older checkout rebuilding), keep dist/ and warn instead of
 * rolling the deployed worker back.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = join(root, "client/src/doc-worker.mjs");
const outDir = join(root, "dist");
const out = join(outDir, "doc-worker.mjs");

const snapshotOf = (text) => {
  const m = /const MARK_SNAPSHOT = "([^"]+)"/.exec(text);
  return m ? m[1] : "";
};

const srcText = readFileSync(src, "utf8");
const srcStamp = snapshotOf(srcText);

if (existsSync(out)) {
  const outText = readFileSync(out, "utf8");
  const outStamp = snapshotOf(outText);
  if (srcStamp && outStamp && outStamp > srcStamp) {
    console.warn(`[copy-worker] dist/doc-worker.mjs is newer (${outStamp}) than source (${srcStamp}) — keeping dist, source is stale`);
    process.exit(0);
  }
  if (outText === srcText) {
    console.log(`[copy-worker] up to date (${srcStamp || "no snapshot"})`);
    process.exit(0);
  }
}

mkdirSync(outDir, { recursive: true });
writeFileSync(out, srcText);
console.log(`[copy-worker] wrote dist/doc-worker.mjs (${srcStamp || "no snapshot"})`);
