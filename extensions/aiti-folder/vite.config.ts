/**
 * aiti-folder client 构建配置（Vite lib mode）——JSX 模板实例。
 *
 * client/src/entry.tsx（JSX + TS）→ 单个 ESM bundle：client/aiti-folder-client.mjs
 * （与 index.ts 的 client 字段一致；产物覆盖原手写版，源码在 git 历史可回溯）。
 *
 * 模板与原理：pi-web-ext/templates/ext-jsx-client/ + docs/aiti-ext-jsx-vite-plan.md
 * 三个必踩的坑（模板已修好，勿回退）：jsx automatic / 正则 alias / external []。
 */
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  // Real-React CJS products (react-dom pulled in via @aiti-ai/ext-shared git-ops-client
  // row-menu's createPortal) reference process.env.NODE_ENV — undefined in the browser.
  // Vite lib mode does NOT auto-replace it (only app builds do) -> explicit define.
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react",
    // Production lib bundle: never let the JSX runtime follow the build shell's NODE_ENV.
    // Vite infers jsxDev from NODE_ENV; a build from a dev-instance shell inherits
    // NODE_ENV=development -> jsxDEV(), but jsx-runtime.ts only exports jsx/jsxs/Fragment.
    jsxDev: false,
  },
  resolve: {
    alias: [
      // 正则精确匹配（字符串 alias 是前缀匹配，find 'react' 会吞掉 'react/jsx-runtime'）
      { find: /^react\/jsx-dev-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react\/jsx-runtime$/, replacement: fileURLToPath(new URL("client/src/jsx-runtime.ts", import.meta.url)) },
      { find: /^react$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
      // react-dom -> host-shim (createPortal delegates to host ctx). Without this, the
      // real npm react-dom CJS bundle gets inlined and its top-level process.env.NODE_ENV
      // selector crashes the whole client bundle in the browser.
      { find: /^react-dom$/, replacement: fileURLToPath(new URL("client/src/host-shim.ts", import.meta.url)) },
    ],
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL("client/src/entry.tsx", import.meta.url)),
      formats: ["es"],
      fileName: () => "aiti-folder-client.mjs",
    },
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    // 薄壳拆分（2026-09-14）：chunk 由浏览器按需直接拉取（不再经宿主批量包二次
    // minify），必须自身压缩；entry 共享 chunk 同理。
    minify: true,
    sourcemap: false,
    rollupOptions: {
      external: [], // npm 包全部内联进单个 .mjs
    },
  },
});
