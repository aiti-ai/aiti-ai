import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getRegistry } from "@/lib/ext/registry";
import { normalizeManifestLocale, pruneManifestI18n } from "@/lib/ext/manifest-i18n";

export const dynamic = "force-dynamic";
export const runtime = "nodejs"; // createHash needs the node runtime

// GET /api/extensions/manifest — client-side extension manifest (UI metadata,
// client bundle URL, i18n tables) + the client-modules boot graph + load failures.
// Consumed by components/ExtSlots.tsx (metadata + failure list registered into the
// error indicator) and the client bundle loader (graph: rev-anchored entry rows for
// two-stage load / HMR diffing).
export async function GET(req: NextRequest): Promise<Response> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const reg = getRegistry();
  // The boot-time bundled-dependency reconcile installs in the background: when it
  // finished after this server's scan, the extensions it unblocked load here, on the
  // page's first manifest fetch, instead of needing a restart.
  await reg.applyLateBundledReconcile().catch(() => {});
  // `?locale=<loc>`: ui.i18n tables are pruned to the keys the client can actually
  // resolve for that locale (lib/ext/manifest-i18n.ts) — the full tables are ~85% of
  // the payload. Without the param the full manifest is served (debuggers, older
  // clients). The client refetches when the UI locale changes.
  const locale = normalizeManifestLocale(new URL(req.url).searchParams.get("locale"));
  const extensions = locale ? pruneManifestI18n(reg.manifest(), locale) : reg.manifest();
  // ETag/304: the manifest is stable until an extension reload; the client holds a
  // localStorage copy and sends If-None-Match — on an unchanged manifest, 304 means zero
  // transfer (the body differs per locale, and the ETag is derived from the pruned body).
  const body = JSON.stringify(
    { extensions, graph: reg.bootGraph(), failed: reg.loadFailures() },
  );
  const etag = `"${createHash("sha1").update(body).digest("hex")}"`;
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { etag, "cache-control": "no-store" } });
  }
  return new Response(body, {
    headers: { "content-type": "application/json", etag, "cache-control": "no-store" },
  });
}
