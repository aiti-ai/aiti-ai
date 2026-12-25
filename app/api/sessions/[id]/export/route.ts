import { randomUUID } from "crypto";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { pathToFileURL } from "url";
import { NextResponse } from "next/server";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { resolveSessionPath, readSessionHeader } from "@/lib/session-reader";
import { contentDisposition } from "@/lib/content-disposition";
import { exportExternalSession } from "@/lib/external-cold-read";

export const runtime = "nodejs";

type ExportHtmlModule = {
  exportFromFile: (inputPath: string, outputPath: string) => Promise<string>;
};

// What `pi --export` runs. Starting the CLI for it loads all of pi first, which
// takes seconds on some machines; the export itself is about 10 ms per MB.
async function exportSession(filePath: string, outputPath: string): Promise<void> {
  const exporterUrl = pathToFileURL(join(getPackageDir(), "dist", "core", "export-html", "index.js")).href;
  // A runtime file URL: keep the import native for Node instead of bundling.
  const { exportFromFile } = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ exporterUrl)) as ExportHtmlModule;
  await exportFromFile(filePath, outputPath);
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const paramsUrl = new URL(req.url).searchParams;
  const inline = paramsUrl.get("inline") === "1";

  try {
    // E20-2: portable JSON for a cold external session — no backend process,
    // no HTML CLI export. Falls through to the pi HTML exporter for pi sessions.
    if (paramsUrl.get("format") === "json") {
      const file = await resolveSessionPath(id).catch(() => null);
      const header = file ? readSessionHeader(file) as unknown as { extId?: string } | null : null;
      const extId = header?.extId ?? (id.includes(":") && !id.startsWith("pi:") ? id : null);
      if (extId) {
        const sid = extId.slice(extId.indexOf(":") + 1);
        const payload = await exportExternalSession([extId, id, sid]);
        if (payload) {
          const name = `${extId.replace(/[^\w-]+/g, "-")}.json`;
          return new Response(JSON.stringify(payload, null, 2), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", name, "session.json"),
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }
        return NextResponse.json({ error: "Source history is unavailable for export" }, { status: 400 });
      }
    }

    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Per-request private directory. A fixed /tmp/pi-web-export is created by
    // whichever OS user runs the first WebUI process; other users on the same
    // host then cannot write into it and history export fails.
    const tempDir = mkdtempSync(join(tmpdir(), "pi-web-export-"));
    const sessionBase = basename(filePath, ".jsonl");
    const fileName = `pi-session-${sessionBase}.html`;
    const outputPath = join(tempDir, `${randomUUID()}.html`);

    try {
      await exportSession(filePath, outputPath);

      const html = readFileSync(outputPath, "utf8");
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", fileName, "session.html"),
          "Cache-Control": "no-cache",
          "Content-Security-Policy": "frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
