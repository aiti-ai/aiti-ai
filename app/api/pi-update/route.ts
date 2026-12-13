import { NextResponse } from "next/server";
import type {
  PiPluginUpdateResponse,
  PiUpdateStatusResponse,
  PluginScope,
} from "@/lib/api-types";
import { errorMessage } from "@/lib/errors";
import { cwdAccessRefusal } from "@/lib/file-access";
import { invalidateModelRuntimeWithExtensions } from "@/lib/model-runtime";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getPiRuntimeStatus } from "@/lib/pi-runtime";
import { checkPiPlugins, forgetPiPluginChecks, updatePiPlugins } from "@/lib/pi-plugins-update";
import { isPiOffline } from "@/lib/pi-offline";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

// /api/pi-update — the third update-center category: the pi runtime the
// next `pi --mode rpc` spawn would use, plus the configured pi packages.
//
// The runtime follows pi-web releases (design decision D1 in
// aiti-dev/docs/pi-web-unified-update-center-plan.md): this route reports it,
// it never replaces it. Plugin updates go through the official
// DefaultPackageManager (the same path `pi update --extensions` and
// Settings → Plugins take).

async function status(cwd: string, force: boolean): Promise<PiUpdateStatusResponse> {
  const [runtime, plugins] = await Promise.all([
    getPiRuntimeStatus(),
    checkPiPlugins(cwd, { force }),
  ]);
  return { offline: isPiOffline(), runtime, plugins };
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const cwd = url.searchParams.get("cwd") ?? "";
  const refused = await cwdAccessRefusal(cwd);
  if (refused) return refused;
  const force = url.searchParams.get("force") === "1";
  return NextResponse.json(await status(cwd, force));
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  let body: { action?: unknown; cwd?: unknown; sources?: unknown };
  try {
    body = await req.json() as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  const refused = await cwdAccessRefusal(cwd);
  if (refused) return refused;

  const action = body.action;
  if (action === "check") {
    return NextResponse.json(await status(cwd, true));
  }

  if (action !== "plugins") {
    return NextResponse.json({ error: `Unsupported action: ${String(action)}` }, { status: 400 });
  }
  if (isPiOffline()) {
    return NextResponse.json({ error: "Plugin updates are disabled while PI_OFFLINE is set." }, { status: 409 });
  }

  const targets: Array<{ source: string; scope: PluginScope }> = [];
  if (body.sources !== undefined) {
    if (!Array.isArray(body.sources)) {
      return NextResponse.json({ error: "sources must be an array" }, { status: 400 });
    }
    for (const entry of body.sources) {
      if (!entry || typeof entry !== "object") {
        return NextResponse.json({ error: "sources entries must be objects" }, { status: 400 });
      }
      const { source, scope } = entry as { source?: unknown; scope?: unknown };
      if (typeof source !== "string" || !source.trim() || (scope !== "global" && scope !== "project")) {
        return NextResponse.json({ error: "each source needs {source, scope: global|project}" }, { status: 400 });
      }
      targets.push({ source: source.trim(), scope });
    }
  }

  try {
    const { updated } = await updatePiPlugins(cwd, targets.length ? { targets } : {});
    forgetPiPluginChecks();
    // Same invalidations as a Settings → Plugins update: a package can add or
    // drop a provider, and its code only shows after the next runtime build.
    invalidateModelRuntimeWithExtensions();
    invalidateModelsCache();
    const plugins = await checkPiPlugins(cwd, { force: true });
    const response: PiPluginUpdateResponse = {
      ok: updated.every((entry) => entry.ok),
      updated,
      plugins,
    };
    return NextResponse.json(response);
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
