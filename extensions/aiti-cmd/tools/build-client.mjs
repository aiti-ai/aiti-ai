#!/usr/bin/env node
/**
 * aiti-cmd · build client bundles (thin eager entry + lazy heavy chunk).
 *
 * esbuild splitting with outdir → dist/aiti-cmd-client.mjs (thin entry) plus
 * hashed chunks (heavy UI + xterm.js loaded on demand).
 * Usage: node tools/build-client.mjs
 */
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { build } = require("esbuild");

rmSync("dist", { recursive: true, force: true });

await build({
  entryPoints: { "aiti-cmd-client": "client/src/index.js" },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  loader: { ".css": "text" },
  outdir: "dist",
  entryNames: "[name]",
  chunkNames: "chunk-[hash]",
  outExtension: { ".js": ".mjs" },
  minify: true,
  logLevel: "warning",
  banner: { js: "// aiti-cmd client bundle — built by tools/build-client.mjs (esbuild). Do not edit." },
});
console.log("[aiti-cmd] client split bundles → dist/aiti-cmd-client.mjs (+ chunks)");

// Post-build patch: xterm 6.0.0 RenderService.dimensions getter crashes after terminal
// dispose when a queued rAF reads _renderService.dimensions. Patch every emitted chunk
// (xterm may live in a lazy chunk) with exact-count assertions.
{
  const files = readdirSync("dist").filter((f) => f.endsWith(".mjs"));
  // Minified output drops statement semicolons/spaces around operators; property names stay intact.
  const A = "this._renderer.value.dimensions}";
  const A2 = "this._renderer.value?.dimensions}";
  const B = "!this._renderService||";
  const B2 = "!this._renderService?.dimensions||";
  let cA = 0, cB = 0;
  for (const f of files) {
    const s = readFileSync("dist/" + f, "utf8");
    cA += s.split(A).length - 1;
    cB += s.split(B).length - 1;
  }
  if (cA !== 1 || cB !== 2) {
    console.error(`[aiti-cmd][patch] 匹配数不符：getter×${cA}（期望1） guard×${cB}（期望2）——xterm 上游形态变了，请人工核对后调整 patch`);
    process.exit(1);
  }
  for (const f of files) {
    const p = "dist/" + f;
    let s = readFileSync(p, "utf8");
    if (s.includes(A) || s.includes(B)) {
      s = s.split(A).join(A2).split(B).join(B2);
      writeFileSync(p, s);
    }
  }
  console.log("[aiti-cmd][patch] xterm dimensions 空值防护已应用（getter×1, guard×2）");
}
