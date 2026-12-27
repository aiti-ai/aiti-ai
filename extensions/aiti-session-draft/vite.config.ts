/**
 * aiti-session-draft client build (Vite lib mode, JSX + TS).
 *
 * client/src/entry.tsx → dist/aiti-session-draft.mjs (single ESM bundle).
 * The three pitfalls are the template's (kept verbatim on purpose):
 *   1. esbuild.jsx must be "automatic" (classic emits React.createElement with no React);
 *   2. alias by exact regex (/^react$/ must not swallow react/jsx-runtime);
 *   3. rollupOptions.external must be [] (browser cannot import bare npm packages).
 * react / react-dom are aliased to the host shim: the bundle carries zero React and
 * the host stays the single renderer.
 */
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  // Real-React CJS products reference process.env.NODE_ENV (undefined in the browser).
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react",
    jsxDev: false,
  },
  resolve: {
    alias: [
      { find: /^react\/jsx-dev-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react\/jsx-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
      { find: /^react-dom$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
    ],
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL("client/src/entry.tsx", import.meta.url)),
      formats: ["es"],
      fileName: () => "aiti-session-draft.mjs",
    },
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    minify: true,
    sourcemap: false,
    rollupOptions: {
      external: [],
    },
  },
});
