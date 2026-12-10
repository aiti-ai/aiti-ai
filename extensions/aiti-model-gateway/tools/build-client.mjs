#!/usr/bin/env node
/**
 * aiti-model-gateway · build the zero-build client.
 *
 * The browser client is hand-written ESM (`client/src/*.mjs`) and the host only
 * ever serves `dist/`. Every other extension has a real bundler here; this one
 * just mirrors the sources so that `npm run build:client` — the fix the host's
 * "extension has no browser client bundle" hint points at — works in a fresh
 * checkout (the dist directory is a build artifact and is not in git).
 *
 * Usage: node tools/build-client.mjs
 */
import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const srcDir = join(root, "client", "src");
const distDir = join(root, "dist");

mkdirSync(distDir, { recursive: true });
const copied = [];
for (const name of readdirSync(srcDir)) {
  const from = join(srcDir, name);
  if (!name.endsWith(".mjs") || !statSync(from).isFile()) continue;
  copyFileSync(from, join(distDir, name));
  copied.push(name);
}
if (!copied.length) {
  console.error("[build] client/src has no .mjs entry — nothing to copy");
  process.exit(1);
}
console.log(`[build] dist/ ← client/src (${copied.join(", ")})`);
