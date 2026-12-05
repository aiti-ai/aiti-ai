import { NextResponse } from "next/server";
import { readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { importExternalSession } from "@/lib/external-cold-read";

/**
 * E10 option 2 / E20-4: import a cold external session as a native pi session.
 * The actual conversion lives in session-manager (`externalHistory.import`),
 * idempotent via `extImports`. No backend process is started here.
 */
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const file = await resolveSessionPath(id).catch(() => null);
    const header = file ? readSessionHeader(file) as unknown as { extId?: string } | null : null;
    const extId = header?.extId ?? (id.includes(":") && !id.startsWith("pi:") ? id : null);
    if (!extId) {
      return NextResponse.json({ error: "Only external sessions can be imported" }, { status: 400 });
    }
    const sid = extId.slice(extId.indexOf(":") + 1);
    const result = await importExternalSession([extId, id, sid]);
    if (!result) {
      return NextResponse.json({ error: "Source history is unavailable for import" }, { status: 400 });
    }
    return NextResponse.json({ ...result, ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
