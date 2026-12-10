#!/usr/bin/env node
/**
 * aiti-custom-agent · client bundle build (esbuild).
 *
 * The client used to be a zero-build file copied verbatim into dist/. It now
 * imports shared modules (e.g. `@aiti-ai/ext-shared/ui-dialogs`), and bare
 * specifiers cannot be resolved by the browser — so the entry is bundled like
 * the other extensions' clients. React is not involved: the panel stays on the
 * host's native h() primitives.
 *
 * Usage: node tools/build-client.mjs   (deploy.mjs runs it automatically)
 */
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(resolve(root, "dist"), { recursive: true });

await build({
  entryPoints: [resolve(root, "client/src/custom-agent-client.mjs")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2020"],
  outfile: resolve(root, "dist/custom-agent-client.mjs"),
  logLevel: "warning",
  banner: { js: "// aiti-custom-agent client bundle — built by tools/build-client.mjs (esbuild). Do not edit." },
});
console.log("[aiti-custom-agent] client bundle → dist/custom-agent-client.mjs");
