#!/usr/bin/env node
/**
 * aiti-drawio-selfhost · aiti-editor provider for .drawio files.
 *
 * The extension is a thin manifest + static asset server:
 *   - server.api serves the self-hosted draw.io static runtime from vendor/drawio/
 *     (served under /api/extensions/aiti-drawio-selfhost/drawio/...).
 *   - the client provider (dist/aiti-drawio-selfhost-client.mjs) registers into
 *     aiti-editor via registerEditorProvider and renders preview / edit views.
 *
 * Zero changes to aiti-editor or pi-web core; no Docker, no Java, no external requests.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { handleDrawioRequest } from "./server/drawio-static.ts";

const EXT_ID = "aiti-drawio-selfhost";

function readLockVersion(): string {
  try {
    const lock = JSON.parse(readFileSync(join(__dirname, "vendor", "drawio.lock.json"), "utf8")) as { version?: string };
    return String(lock.version || "");
  } catch {
    return "";
  }
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  id: EXT_ID,
  name: EXT_ID,
  description: "自托管 .drawio 支持：只读预览（draw.io viewer）+ 可视化编辑（自托管 draw.io 静态版 embed 编辑器），完全离线，无需 Docker",
  client: "dist/aiti-drawio-selfhost-client.mjs",
  icon: "icon.svg",

  ui: {
    clientImmediately: false,
    prefetchOnIdle: true,
    i18n: {
      "zh-CN": {
        "ext.displayName": "draw.io 图表",
        "ext.description": "自托管 .drawio 支持：只读预览 + 可视化编辑（离线、无需 Docker）",
        "feat.drawio.edit": "draw.io 可视化编辑",
        "feat.drawio.edit.desc": "允许切换到 draw.io 编辑器做可视化编辑；关闭后只保留只读预览",
      },
      en: {
        "ext.displayName": "draw.io Diagrams",
        "ext.description": "Self-hosted .drawio support: read-only preview + visual editing (offline, no Docker)",
        "feat.drawio.edit": "draw.io visual editing",
        "feat.drawio.edit.desc": "Allow switching to the draw.io editor for visual editing; when off only the read-only preview remains",
      },
    },
  },

  features: [
    {
      id: "drawio.edit",
      label: "draw.io 可视化编辑",
      description: "允许切换到 draw.io 编辑器做可视化编辑；关闭后只保留只读预览",
      default: true,
    },
  ],

  server: {
    startup() {
      const version = readLockVersion();
      const vendor = existsSync(join(__dirname, "vendor", "drawio", "js", "app.min.js"));
      console.log(`[${EXT_ID}] ready · draw.io ${version} · vendor=${vendor ? "ok" : "MISSING (run node tools/vendor-drawio.mjs)"}`);
    },
    async api(req: Request) {
      const res = await handleDrawioRequest(req, {
        extId: EXT_ID,
        version: readLockVersion(),
        vendorDir: join(__dirname, "vendor", "drawio"),
        previewFile: join(__dirname, "web", "preview.html"),
      });
      if (res) return res;
      return jsonError(404, "not found");
    },
  },
};
