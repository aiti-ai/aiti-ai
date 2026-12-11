import { stripAnsi } from "./ansi.ts";

/**
 * skills.sh registry preview: the search API carries no description, so the
 * registry panel fetches one package's SKILL.md through the same CLI the
 * install uses (`npx skills use <pkg>`), which prints the manual in a
 * `<SKILL.md>` block. Pure parsers here; the route runs the CLI.
 */

export interface SkillPreview {
  /** The frontmatter `description:` line, when present. */
  description: string;
  /** The manual body with the frontmatter split off. */
  body: string;
}

export interface SkillsShPageData {
  /** og:description — skills.sh truncates it, so the raw frontmatter wins when available. */
  description: string;
  /** Candidate skill directories derived from the page's blob/HEAD links
   *  (the manual's relative links are rendered as absolute GitHub blob URLs). */
  skillDirs: string[];
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/** Reads the skills.sh skill page HTML: its og:description (truncated) and the
 *  GitHub blob/HEAD links the rendered manual carries. The manual's relative
 *  links point into the skill's directory (possibly a nested one), so every
 *  ancestor prefix becomes a raw-URL candidate — the 404s are cheap. */
export function extractSkillsShPageData(html: string): SkillsShPageData {
  const description = decodeHtmlEntities(html.match(/og:description" content="([^"]*)"/)?.[1] ?? "");
  const dirs: string[] = [];
  const blobRe = /github\.com\/[\w.-]+\/[\w.-]+\/blob\/[^/"'<> ]+\/([^"\\'<> ]+)/g;
  for (const match of html.matchAll(blobRe)) {
    const path = match[1].replace(/\/$/, "");
    // Path traversal in a crafted page yields nothing fetchable; drop it early.
    if (!path || path.includes("..")) continue;
    let dir = path.endsWith("/SKILL.md") ? path.slice(0, -"/SKILL.md".length) : path.slice(0, path.lastIndexOf("/"));
    while (dir) {
      if (!dirs.includes(dir)) dirs.push(dir);
      const cut = dir.lastIndexOf("/");
      dir = cut > 0 ? dir.slice(0, cut) : "";
    }
  }
  return { description, skillDirs: dirs };
}

/** Rejects error pages that pass the 404 check (CDN interstitials, HTML
 *  documents): a SKILL.md starts with frontmatter or a markdown heading,
 *  never with markup. */
export function isPlausibleSkillMarkdown(text: string): boolean {
  const head = text.trimStart();
  return !!head && !head.startsWith("<");
}

/** Builds the raw SKILL.md URLs to try for a GitHub-hosted skill directory. */
export function rawSkillUrlCandidates(owner: string, repo: string, dirs: string[]): string[] {
  return dirs.map((dir) => `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${dir}/SKILL.md`);
}

/** The `/^owner\/repo@skill$/` shape every skills.sh search result carries. */
export function parseSkillsShPackage(pkg: string): { owner: string; repo: string; skill: string } | null {
  const match = pkg.match(/^([\w.-]+)\/([\w.-]+)@([\w.-]+)$/);
  return match ? { owner: match[1], repo: match[2], skill: match[3] } : null;
}

/** Picks the SKILL.md path for `<skill>` out of a repo tree listing: the
 *  deepest directory named exactly like the skill wins, root-level second. */
export function pickTreeSkillPath(paths: string[], skill: string): string | null {
  const suffix = `/${skill}/SKILL.md`;
  const matches = paths.filter((p) => p === `${skill}/SKILL.md` || p.endsWith(suffix));
  return matches.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Extracts the text between `<SKILL.md>` and `</SKILL.md>`; empty when absent. */
export function extractSkillMarkdown(raw: string): string {
  const clean = stripAnsi(raw);
  const open = clean.lastIndexOf("<SKILL.md>");
  if (open < 0) return "";
  const close = clean.indexOf("</SKILL.md>", open);
  const text = (close < 0 ? clean.slice(open + "<SKILL.md>".length) : clean.slice(open + "<SKILL.md>".length, close));
  return text.replace(/^\r?\n/, "").replace(/\s+$/, "");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Splits the YAML frontmatter off and reads its single-line `description:`.
 *  The opening `---` is located by `startsWith`, so the close search must run
 *  after it (a plain multiline match would hit the opening line itself). */
export function parseSkillMarkdown(markdown: string): SkillPreview {
  const text = markdown.replace(/^\uFEFF/, "");
  if (!text.startsWith("---")) return { description: "", body: text };
  const openEnd = text.indexOf("\n");
  if (openEnd < 0) return { description: "", body: text };
  const closeOffset = text.slice(openEnd + 1).search(/^---\s*$/m);
  if (closeOffset < 0) return { description: "", body: text };
  const closeStart = openEnd + 1 + closeOffset;
  const frontmatter = text.slice(3, closeStart);
  const bodyLineEnd = text.indexOf("\n", closeStart);
  const body = bodyLineEnd < 0 ? "" : text.slice(bodyLineEnd + 1).replace(/^\r?\n/, "");
  const match = frontmatter.match(/^description:\s*(.+)$/m);
  return { description: match ? unquote(match[1]) : "", body };
}

/** Convenience: the CLI output straight to a preview (empty when no block). */
export function parseSkillsUseOutput(raw: string): SkillPreview {
  const markdown = extractSkillMarkdown(raw);
  if (!markdown) return { description: "", body: "" };
  return parseSkillMarkdown(markdown);
}
