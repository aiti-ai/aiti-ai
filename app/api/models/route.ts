import { existsSync } from "fs";
import { stat } from "fs/promises";
import { resolve } from "path";
import { loadModelsWithCache, withSafeModelLoadFailure } from "@/lib/models-cache";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { inferRemovedWorktree } from "@/lib/worktree";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { EMPTY_MODELS, loadModelsData } from "@/lib/models-load";

export const dynamic = "force-dynamic";

async function handleModels(requestedCwd: string | null, scopeAll = false): Promise<Response> {
  const resolvedCwd = resolve(requestedCwd || process.cwd());
  // A subagent run isolated in a worktree has that worktree removed when the run
  // finishes, yet its session file still records the worktree as its cwd. Fall back
  // to the main repo it branched from, so opening a finished subagent resolves the
  // same models a non-isolated one would. The roots check below runs on the folder
  // actually answered from, so the fallback reaches no project that was not allowed
  // by name already. The list still says the asked folder is gone (`missingCwd`):
  // a prompt there is refused all the same, so the composer warns before it (#1891).
  const cwd = existsSync(resolvedCwd)
    ? resolvedCwd
    : inferRemovedWorktree(resolvedCwd)?.projectRoot ?? resolvedCwd;
  const missingCwd = cwd === resolvedCwd ? undefined : resolvedCwd;

  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    // Typed: a moved project's session is not a model problem (#1422).
    return Response.json(cwdMissingBody(cwd), { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 });
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  try {
    const cacheKey = scopeAll ? `${cwd}#all` : cwd;
    const data = await loadModelsWithCache(cacheKey, () => loadModelsData(cwd, scopeAll));
    return Response.json(missingCwd ? { ...data, missingCwd } : data);
  } catch {
    const data = withSafeModelLoadFailure(EMPTY_MODELS);
    return Response.json(missingCwd ? { ...data, missingCwd } : data);
  }
}

// GET /api/models?cwd= — the query-string form is kept for existing callers; new
// code should always use POST (cwd travels in the JSON body, never in URLs/access logs).
export async function GET(req: Request) {
  const url = new URL(req.url);
  return handleModels(url.searchParams.get("cwd"), url.searchParams.get("scope") === "all");
}

// POST /api/models  body: { cwd?, scope? } — same semantics; when cwd is omitted, process.cwd()
// is used (consistent with GET without the cwd parameter). `scope: "all"` mirrors the GET
// form's ?scope=all (the model picker's "all" scope), so callers never need the query string.
export async function POST(req: Request) {
  let bodyCwd: string | null = null;
  let scopeAll = false;
  try {
    const body = (await req.json()) as { cwd?: unknown; scope?: unknown; scopeAll?: unknown };
    if (typeof body.cwd === "string" && body.cwd.trim()) bodyCwd = body.cwd;
    scopeAll = body.scope === "all" || body.scopeAll === true;
  } catch {
    // Empty/non-JSON body → default cwd
  }
  return handleModels(bodyCwd, scopeAll);
}
