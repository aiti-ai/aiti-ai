/**
 * Extension client build config (Vite lib mode) - JSX + npm dependencies.
 *
 * Bundles client/src/entry.tsx (JSX + TS + npm deps) into one ESM file:
 *   dist/aiti-ppt.mjs
 *
 * Three pitfalls that are already fixed here - do not regress:
 *   1. esbuild.jsx must be "automatic": vite defaults to classic, which emits
 *      React.createElement while the bundle has no React -> browser ReferenceError.
 *   2. Aliases must be exact regexes: vite string aliases are prefix matches
 *      (find "react" would swallow "react/jsx-runtime"), so keep /^react$/ and
 *      /^react\/jsx-runtime$/ separate.
 *   3. rollupOptions.external must be []: vite lib mode externalizes dependencies by
 *      default, and the browser cannot import bare npm packages - force inlining.
 *
 * Build: npm run build:client (or npm run watch for rebuild-on-change).
 */
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  // Real-React CJS products reference process.env.NODE_ENV - undefined in the browser.
  // Vite lib mode does NOT auto-replace it (only app builds do) -> explicit define.
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  // Automatic JSX runtime: JSX becomes jsx(type, props) imported from react/jsx-runtime
  // (resolve.alias routes that to client/src/jsx-runtime.ts -> host-shim).
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react",
  },
  resolve: {
    alias: [
      // Exact regexes because vite string aliases are prefix matches.
      { find: /^react\/jsx-dev-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react\/jsx-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
      // react-dom -> host-shim (createPortal delegates to host ctx).
      { find: /^react-dom$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
    ],
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL("client/src/entry.tsx", import.meta.url)),
      formats: ["es"],
      fileName: () => "aiti-ppt.mjs",
    },
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    minify: true,
    sourcemap: false,
    rollupOptions: {
      // Never externalize: every npm dependency is inlined into the single .mjs.
      external: [],
    },
  },
});
