import { NextResponse } from "next/server";
import { runNpx } from "@/lib/npx";
import { stripAnsi } from "@/lib/ansi";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  extractSkillsShPageData,
  isPlausibleSkillMarkdown,
  parseSkillMarkdown,
  parseSkillsUseOutput,
  parseSkillsShPackage,
  pickTreeSkillPath,
  rawSkillUrlCandidates,
} from "@/lib/skills-preview";

export const dynamic = "force-dynamic";

// The search API carries no description, so the registry panel loads one
// package's manual on demand. Fast paths first — the skills.sh page (~0.3s)
// reveals the skill's directory via its blob/HEAD links, then raw.github
// serves the original SKILL.md — with the GitHub tree API and finally the
// `skills use` CLI (the same tool the install uses, ~40s) as fallbacks.
const PREVIEW_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_PACKAGE_LENGTH = 300;
const SKILLS_SH_BASE = process.env.SKILLS_API_URL || "https://skills.sh";
// Page fetches need a browser UA: the default fetch UA gets a redirect stub.
const PAGE_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      cache: "no-store",
      headers: { "User-Agent": PAGE_UA, Accept: "text/plain, text/html, */*" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

/** Skills.sh page → blob-link directories → raw SKILL.md (complete frontmatter). */
async function previewViaSkillsShPage(owner: string, repo: string, skill: string): Promise<{ description: string; body: string } | null> {
  const html = await fetchText(`${SKILLS_SH_BASE}/${owner}/${repo}/${skill}`);
  if (!html) return null;
  const page = extractSkillsShPageData(html);
  for (const url of rawSkillUrlCandidates(owner, repo, page.skillDirs)) {
    const markdown = await fetchText(url);
    if (!markdown || /^404\b/.test(markdown.trim())) continue;
    if (!isPlausibleSkillMarkdown(markdown)) continue;
    const preview = parseSkillMarkdown(markdown);
    if (preview.body) return preview;
  }
  return null;
}

/** GitHub tree API → SKILL.md path → raw (for pages whose manual has no relative links). */
async function previewViaGitHubTree(owner: string, repo: string, skill: string): Promise<{ description: string; body: string } | null> {
  const repoInfo = await fetchText(`https://api.github.com/repos/${owner}/${repo}`);
  const branch = repoInfo?.match(/"default_branch"\s*:\s*"([^"]+)"/)?.[1];
  if (!branch) return null;
  const tree = await fetchText(`https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`);
  if (!tree) return null;
  const paths = [...tree.matchAll(/"path"\s*:\s*"([^"]+SKILL\.md)"/g)].map((m) => m[1]);
  const path = pickTreeSkillPath(paths, skill);
  if (!path) return null;
  const markdown = await fetchText(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${path}`);
  if (!markdown) return null;
  const preview = parseSkillMarkdown(markdown);
  return preview.body ? preview : null;
}

/** Last resort for non-GitHub shapes (npm names, URLs) and failed fast paths. */
async function previewViaCli(pkg: string): Promise<{ description: string; body: string } | null> {
  const { stdout, stderr } = await runNpx(["skills", "use", pkg], { timeout: PREVIEW_TIMEOUT_MS });
  const preview = parseSkillsUseOutput(stripAnsi(stdout + stderr));
  return preview.body ? preview : null;
}

// POST /api/skills/preview  body: { package: string } → { description, body }
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  const { package: pkg } = await req.json().catch(() => ({}) as { package?: unknown }) as { package?: unknown };
  if (typeof pkg !== "string" || !pkg.trim()) {
    return NextResponse.json({ error: "package required" }, { status: 400 });
  }
  if (pkg.length > MAX_PACKAGE_LENGTH) {
    return NextResponse.json({ error: "package too long" }, { status: 400 });
  }

  const target = pkg.trim();
  // A leading dash would be parsed as a CLI flag by the `skills` fallback.
  if (target.startsWith("-")) {
    return NextResponse.json({ error: "package must not start with a dash" }, { status: 400 });
  }
  try {
    const gh = parseSkillsShPackage(target);
    let preview: { description: string; body: string } | null = null;
    if (gh) {
      preview = (await previewViaSkillsShPage(gh.owner, gh.repo, gh.skill))
        ?? (await previewViaGitHubTree(gh.owner, gh.repo, gh.skill))
        ?? null;
    }
    if (!preview) preview = await previewViaCli(target);
    if (!preview || !preview.body) {
      return NextResponse.json({ error: "No SKILL.md found for this package" }, { status: 404 });
    }
    return NextResponse.json({ package: target, description: preview.description, body: preview.body });
  } catch (e: unknown) {
    const err = e as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
    const output = stripAnsi((err.stdout ?? "") + (err.stderr ?? ""));
    const message = err.killed
      ? "Preview timed out"
      : (output || err.message || String(e)).slice(-300);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
