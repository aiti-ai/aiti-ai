/**
 * Client bundle build (Vite lib mode).
 *
 * The bundle is one register(ctx) module the host imports; it is not a page.
 * `react` and `react/jsx-runtime` are aliased onto client/src/host-shim.ts, so
 * JSX compiles to the host's renderer and the bundle ships no React copy.
 * Dependencies are inlined (the browser cannot import bare npm names).
 */
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  // The automatic runtime, but never the dev one: a build started from a dev
  // shell inherits NODE_ENV=development and would emit jsxDEV() calls the shim
  // does not export.
  esbuild: { jsx: "automatic", jsxImportSource: "react", jsxDev: false },
  resolve: {
    alias: [
      // Exact matches: a string alias for "react" would also swallow "react/jsx-runtime".
      { find: /^react\/jsx-dev-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react\/jsx-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
    ],
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL("client/src/entry.tsx", import.meta.url)),
      formats: ["es"],
      fileName: () => "aiti-search-everywhere.mjs",
    },
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    minify: false,
    sourcemap: false,
    rollupOptions: { external: [] },
  },
});
