import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The registry preview pipeline: `npx skills use <pkg>` prints the manual in a
// `<SKILL.md>` block; the parsers split the frontmatter off so the panel gets
// a description row plus the body. Sampled from a real CLI run.

const jiti = createJiti(import.meta.url);
const {
  extractSkillMarkdown,
  extractSkillsShPageData,
  isPlausibleSkillMarkdown,
  parseSkillMarkdown,
  parseSkillsShPackage,
  parseSkillsUseOutput,
  pickTreeSkillPath,
  rawSkillUrlCandidates,
} = await jiti.import("./skills-preview.ts");

const SAMPLE_OUTPUT = [
  "You are being given a Skill to execute for the user's next request.",
  "",
  "Use the following SKILL.md as your instructions:",
  "",
  "<SKILL.md>",
  "---",
  "name: git-guardrails-claude-code",
  'description: "Set up Claude Code hooks to block dangerous git commands (push, reset --hard, clean) before they execute."',
  "---",
  "",
  "# Setup Git Guardrails",
  "",
  "Blocks `git push` (all variants including `--force`).",
  "</SKILL.md>",
  "",
].join("\n");

test("extractSkillMarkdown pulls the block and trims the edges", () => {
  const markdown = extractSkillMarkdown(SAMPLE_OUTPUT);
  assert.ok(markdown.startsWith("---"));
  assert.ok(markdown.endsWith("Blocks `git push` (all variants including `--force`)."));
});

test("extractSkillMarkdown survives an unterminated block and noise before it", () => {
  const unterminated = "loading...\n<SKILL.md>\n# Body only\n";
  assert.equal(extractSkillMarkdown(unterminated), "# Body only");
  assert.equal(extractSkillMarkdown("no block here"), "");
});

test("parseSkillMarkdown splits frontmatter and unquotes the description", () => {
  const markdown = SAMPLE_OUTPUT.slice(SAMPLE_OUTPUT.indexOf("---")).replace("</SKILL.md>", "").trimEnd();
  const { description, body } = parseSkillMarkdown(markdown);
  assert.ok(description.includes("block dangerous git commands"));
  assert.ok(!description.startsWith('"'));
  assert.ok(body.startsWith("# Setup Git Guardrails"));
  assert.ok(!body.includes("name: git-guardrails"));
});

test("parseSkillMarkdown ignores a stray `---` inside the body", () => {
  const { description, body } = parseSkillMarkdown("---\nname: x\ndescription: tiny\n---\n\nBody.\n\n---\n\nMore.\n");
  assert.equal(description, "tiny");
  assert.ok(body.startsWith("Body."));
  assert.ok(body.includes("More."));
});

test("parseSkillMarkdown keeps a body without frontmatter intact", () => {
  const { description, body } = parseSkillMarkdown("# Plain manual\n\nText.\n");
  assert.equal(description, "");
  assert.equal(body, "# Plain manual\n\nText.\n");
});

test("parseSkillsUseOutput is empty when the CLI printed no block", () => {
  assert.deepEqual(parseSkillsUseOutput("npm warn about funding"), { description: "", body: "" });
});

test("parseSkillsUseOutput reads a full CLI run end to end", () => {
  const { description, body } = parseSkillsUseOutput(SAMPLE_OUTPUT);
  assert.ok(description.startsWith("Set up Claude Code hooks"));
  assert.ok(body.includes("# Setup Git Guardrails"));
});

// Real fragments from a skills.sh skill page (og:description + the blob/HEAD
// links the rendered manual carries).
const PAGE_HTML = [
  '<meta property="og:description" content="Set up Claude Code hooks to block dangerous &amp; risky git commands before they execute. Use when user wants to prevent destructive git operations"/>',
  '<a href="https://github.com/mattpocock/skills/blob/HEAD/skills/misc/git-guardrails-claude-code/scripts/block-dangerous-git.sh">',
  'see [scripts/block-dangerous-git.sh](https://github.com/mattpocock/skills/blob/HEAD/skills/misc/git-guardrails-claude-code/scripts/block-dangerous-git.sh)',
].join("\n");

test("extractSkillsShPageData reads the og description and derives skill dirs from blob links", () => {
  const page = extractSkillsShPageData(PAGE_HTML);
  assert.ok(page.description.includes("block dangerous & risky git commands"));
  // Every ancestor prefix of the linked file is a candidate; the second one
  // is the skill directory the raw fetch succeeds on.
  assert.deepEqual(page.skillDirs, [
    "skills/misc/git-guardrails-claude-code/scripts",
    "skills/misc/git-guardrails-claude-code",
    "skills/misc",
    "skills",
  ]);
  assert.equal(
    rawSkillUrlCandidates("mattpocock", "skills", page.skillDirs)[1],
    "https://raw.githubusercontent.com/mattpocock/skills/HEAD/skills/misc/git-guardrails-claude-code/SKILL.md",
  );
});

test("extractSkillsShPageData tolerates pages without descriptions or links", () => {
  assert.deepEqual(extractSkillsShPageData("<html><body>nope</body></html>"), { description: "", skillDirs: [] });
});

test("extractSkillsShPageData drops crafted traversal paths", () => {
  const page = extractSkillsShPageData('<a href="https://github.com/evil/repo/blob/HEAD/../../../secret/SKILL.md">x</a>');
  assert.deepEqual(page.skillDirs, []);
});

test("isPlausibleSkillMarkdown rejects HTML documents and empties", () => {
  assert.equal(isPlausibleSkillMarkdown("<html><body>blocked</body></html>"), false);
  assert.equal(isPlausibleSkillMarkdown("   "), false);
  assert.equal(isPlausibleSkillMarkdown(""), false);
  assert.equal(isPlausibleSkillMarkdown("---\nname: x\n---\n\nBody"), true);
  assert.equal(isPlausibleSkillMarkdown("# Plain manual\n"), true);
});

test("parseSkillsShPackage accepts the registry package shape only", () => {
  assert.deepEqual(parseSkillsShPackage("mattpocock/skills@git-guardrails-claude-code"), {
    owner: "mattpocock",
    repo: "skills",
    skill: "git-guardrails-claude-code",
  });
  assert.equal(parseSkillsShPackage("some-npm-package"), null);
  assert.equal(parseSkillsShPackage("https://example.com/SKILL.md"), null);
});

test("pickTreeSkillPath prefers the deepest exact-skill directory", () => {
  const paths = [
    "skills/misc/git-guardrails-claude-code/SKILL.md",
    "skills/engineering/ask-matt/SKILL.md",
    "git-guardrails-claude-code/SKILL.md",
  ];
  assert.equal(pickTreeSkillPath(paths, "git-guardrails-claude-code"), "skills/misc/git-guardrails-claude-code/SKILL.md");
  assert.equal(pickTreeSkillPath(paths, "ask-matt"), "skills/engineering/ask-matt/SKILL.md");
  assert.equal(pickTreeSkillPath(paths, "missing"), null);
});
