/**
 * aiti-video-studio client build config (Vite lib mode) — same template as git-trace.
 *
 * client/src/entry.tsx (JSX + TS) -> one ESM bundle: client/aiti-video-studio-client.mjs
 * Three traps already fixed in the template (do not regress): jsx automatic / regex alias / external [].
 */
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  // Production lib bundle: never let the JSX runtime follow the build shell's NODE_ENV.
  esbuild: { jsx: "automatic", jsxImportSource: "react", jsxDev: false },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  resolve: {
    alias: [
      { find: /^react\/jsx-dev-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react\/jsx-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
    ],
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL("client/src/entry.tsx", import.meta.url)),
      formats: ["es"],
      fileName: () => "aiti-video-studio-client.mjs",
    },
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    // Thin-shell split (round 3): the panel UI moved to a dynamic-import chunk
    // (dist/app-*.js) that the browser loads on first open; chunks are served
    // directly (not through the host batch minifier), so minify here.
    minify: true,
    sourcemap: false,
    rollupOptions: { external: [] },
  },
});
