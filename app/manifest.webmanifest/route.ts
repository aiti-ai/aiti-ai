import type { MetadataRoute } from "next";
import { withBasePath } from "@/lib/base-path";

export const dynamic = "force-dynamic";

type FileHandler = {
  action: string;
  accept: Record<string, string[]>;
  icons?: Array<{ src: string; sizes?: string; type?: string }>;
  launch_type?: "single-client" | "multiple-clients";
};

type ManifestWithFileHandlers = MetadataRoute.Manifest & { file_handlers?: FileHandler[] };

export function GET() {
  const appName = process.env.PI_WEB_APP_NAME?.trim() || "Pi Web";
  const manifest: ManifestWithFileHandlers = {
    id: withBasePath("/"),
    name: appName,
    short_name: appName,
    description: "Local web interface for the pi coding agent",
    start_url: withBasePath("/"),
    scope: withBasePath("/"),
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#1f1f1f",
    categories: ["developer", "productivity"],
    lang: "en",
    // File Handling API (Chromium desktop installed PWAs): the manifest can only
    // declare MIME types and last extensions, never compound names, so .html and
    // .json are offered as candidates; the app validates *.ppt.html / scene.json
    // after launch (lib/pwa-open-file.ts). file_handlers changes reset Chrome's
    // per-site file-handling permission.
    file_handlers: [
      {
        action: withBasePath("/"),
        accept: {
          "text/html": [".html"],
          "application/json": [".json"],
        },
        icons: [
          { src: withBasePath("/icons/icon-192.png"), sizes: "192x192", type: "image/png" },
          { src: withBasePath("/icons/icon-512.png"), sizes: "512x512", type: "image/png" },
        ],
        launch_type: "single-client",
      },
    ],
    icons: [
      {
        src: withBasePath("/icons/icon-192.png"),
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: withBasePath("/icons/icon-512.png"),
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
    ],
  };

  return Response.json(manifest, {
    headers: { "content-type": "application/manifest+json" },
  });
}
