/**
 * aiti-drawio-selfhost client build config (Vite lib mode).
 *
 * Bundles client/src/entry.ts into dist/aiti-drawio-selfhost-client.mjs.
 * The draw.io runtime itself is NOT bundled: it is served as static files
 * from vendor/drawio/ through the extension API route.
 */
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL("client/src/entry.ts", import.meta.url)),
      formats: ["es"],
      fileName: () => "aiti-drawio-selfhost-client.mjs",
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
