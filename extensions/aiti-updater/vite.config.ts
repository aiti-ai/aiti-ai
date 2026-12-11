/**
 * aiti-updater client build config (Vite lib mode) — git-trace template instance.
 *
 * client/src/entry.tsx (JSX + TS) → one ESM bundle: dist/aiti-updater-client-v2.mjs
 * (matches the `client` field in index.ts; same shape as the other JSX extensions).
 * The three classic pitfalls (fixed by the template, do not regress):
 * jsx automatic / regex aliases / external [].
 */
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react",
    // Production lib bundle: never let the JSX runtime follow the build shell's NODE_ENV.
    // Vite infers jsxDev from NODE_ENV; a build from a dev-instance shell inherits
    // NODE_ENV=development -> jsxDEV(), but jsx-runtime.ts only exports jsx/jsxs/Fragment.
    jsxDev: false,
  },
  resolve: {
    // Regex-precise aliases (a string alias is prefix-matching: find 'react' would
    // swallow 'react/jsx-runtime' — keep them separate).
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
      fileName: () => "aiti-updater-client-v2.mjs",
    },
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    minify: false,
    sourcemap: false,
    // Inline every dependency (npm packages included): the browser cannot import
    // bare specifiers. `@aiti-ai/ext-shared` resolves through the repo-root
    // node_modules workspace link (see package.json dependencies).
    rollupOptions: { external: [] },
  },
});
