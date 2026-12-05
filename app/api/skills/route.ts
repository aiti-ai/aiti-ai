import { NextResponse } from "next/server";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SkillToggleResult } from "@/lib/api-types";
import { loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { setDisableModelInvocation } from "@/lib/skill-frontmatter";
import { cwdAccessRefusal, getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

// Uses DefaultResourceLoader (same logic as AgentSession startup) so settings.json
// skill paths, package skills, and .agents/skills directories are all included.
async function handleSkills(cwd: string | null): Promise<Response> {
  if (!cwd) return NextResponse.json({ error: "cwd required" }, { status: 400 });
  try {
    const refused = await cwdAccessRefusal(cwd);
    if (refused) return refused;
    return NextResponse.json(await loadSkillsWithInstallInfo(cwd));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

// GET /api/skills?cwd=<path> — the query-string form is kept for existing callers;
// new code must use POST (cwd goes in the JSON body, so it never lands in URLs/access logs).
export async function GET(req: Request) {
  return handleSkills(new URL(req.url).searchParams.get("cwd"));
}

// POST /api/skills  body: { cwd } — same semantics.
export async function POST(req: Request) {
  let bodyCwd: string | null = null;
  try {
    const body = (await req.json()) as { cwd?: unknown };
    if (typeof body.cwd === "string") bodyCwd = body.cwd;
  } catch {
    /* fallthrough → cwd required */
  }
  return handleSkills(bodyCwd);
}

async function getSkillEditRoots(): Promise<Set<string>> {
  const allowedRoots = new Set(await getAllowedFileRoots());
  allowedRoots.add(getAgentDir());
  // Globally installed skills live in ~/.agents/skills and are symlinked into
  // the agent's skills dir; isExistingFilePathAllowed resolves the symlink, so
  // the real target sits outside getAgentDir(). Allow the global skills root
  // too (the SDK always treats ~/.agents/skills as trusted).
  const globalSkillsDir = path.join(homedir(), ".agents", "skills");
  if (existsSync(globalSkillsDir)) allowedRoots.add(globalSkillsDir);
  return allowedRoots;
}

/**
 * The path a skill edit may touch, resolved and checked against the allowed
 * roots (the same boundary as `/api/files`, which the loader's skill paths live
 * inside). Returns null when the path is outside every root, so the file sinks
 * below never see an unchecked request path.
 */
function resolveWithinAllowedRoots(filePath: string, allowedRoots: Set<string>): string | null {
  if (filePath.includes("\0")) return null;
  const resolved = path.resolve(filePath);
  for (const root of allowedRoots) {
    const base = path.resolve(root);
    if (resolved === base || resolved.startsWith(base + path.sep)) return resolved;
  }
  return null;
}

/** Edits one SKILL.md, or returns the status and message that refused it. */
function toggleSkillFile(
  filePath: string,
  disableModelInvocation: boolean,
  allowedRoots: Set<string>,
): { status: number; error: string } | null {
  // Skills are SKILL.md or *.md files. The allowed roots also hold settings,
  // auth.json and project files, whose top a frontmatter edit would break.
  if (path.extname(filePath).toLowerCase() !== ".md") return { status: 400, error: "Not a skill file" };
  const checkedPath = resolveWithinAllowedRoots(filePath, allowedRoots);
  if (!checkedPath) return { status: 403, error: "Access denied" };
  if (!existsSync(checkedPath)) return { status: 404, error: "file not found" };
  if (!isExistingFilePathAllowed(checkedPath, allowedRoots)) {
    return { status: 403, error: "Access denied" };
  }
  const content = readFileSync(checkedPath, "utf8");
  const updated = setDisableModelInvocation(content, disableModelInvocation);
  // A skill already in the requested state keeps its file and mtime.
  if (updated !== content) writeFileSync(checkedPath, updated, "utf8");
  return null;
}

// PATCH /api/skills — toggle disable-model-invocation on SKILL.md files.
// Body: { filePath, disableModelInvocation } for one skill, or
// { filePaths, disableModelInvocation } for the panel's "Enable all" /
// "Disable all". A batch edits each file on its own and reports every one, so
// a skill the route refuses does not stop the rest.
export async function PATCH(req: Request) {
  try {
    const body = await req.json() as {
      filePath?: string;
      filePaths?: unknown;
      disableModelInvocation: boolean;
    };
    const { filePath, filePaths, disableModelInvocation } = body;

    if (filePaths !== undefined) {
      if (!Array.isArray(filePaths) || !filePaths.every((item) => typeof item === "string" && item)) {
        return NextResponse.json({ error: "filePaths must be a list of paths" }, { status: 400 });
      }
      if (typeof disableModelInvocation !== "boolean") {
        return NextResponse.json({ error: "disableModelInvocation must be a boolean" }, { status: 400 });
      }
      const allowedRoots = await getSkillEditRoots();
      const results: SkillToggleResult[] = [];
      for (const target of new Set(filePaths as string[])) {
        try {
          const refused = toggleSkillFile(target, disableModelInvocation, allowedRoots);
          results.push(refused ? { filePath: target, error: refused.error } : { filePath: target });
        } catch (e) {
          results.push({ filePath: target, error: errorMessage(e) });
        }
      }
      return NextResponse.json({ results });
    }

    if (!filePath) return NextResponse.json({ error: "filePath required" }, { status: 400 });
    const refused = toggleSkillFile(filePath, disableModelInvocation, await getSkillEditRoots());
    if (refused) return NextResponse.json({ error: refused.error }, { status: refused.status });
    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
