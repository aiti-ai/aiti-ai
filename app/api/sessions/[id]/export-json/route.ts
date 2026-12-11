import { NextResponse } from "next/server";
import { readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { exportExternalSession, importExternalSession } from "@/lib/external-cold-read";

/**
 * E20-4 / E10 option 4: export a cold external session into a user-picked folder,
 * optionally importing the same source as a native pi session in one step.
 * No backend process is started.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const body = await req.json() as { dir?: string; filename?: string; importToo?: boolean };
    if (!body.dir || typeof body.dir !== "string") {
      return NextResponse.json({ error: "dir is required" }, { status: 400 });
    }
    const file = await resolveSessionPath(id).catch(() => null);
    const header = file ? readSessionHeader(file) as unknown as { extId?: string } | null : null;
    const extId = header?.extId ?? (id.includes(":") && !id.startsWith("pi:") ? id : null);
    if (!extId) {
      return NextResponse.json({ error: "Only external sessions can be exported here" }, { status: 400 });
    }
    const sid = extId.slice(extId.indexOf(":") + 1);
    const payload = await exportExternalSession([extId, id, sid], { dir: body.dir, filename: body.filename });
    if (!payload || typeof payload.path !== "string") {
      return NextResponse.json({ error: "Export failed (source unavailable or invalid directory)" }, { status: 400 });
    }
    const imported = body.importToo ? await importExternalSession([extId, id, sid]) : null;
    return NextResponse.json({ ok: true, path: payload.path, messageCount: payload.messageCount, ...(imported ? { imported } : {}) });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
