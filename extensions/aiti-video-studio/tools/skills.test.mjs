import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = join(import.meta.dirname, "..", "skills");

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return {};
  return Object.fromEntries(m[1].split("\n").map((line) => {
    const i = line.indexOf(":");
    if (i < 0) return ["", ""];
    return [line.slice(0, i).trim(), line.slice(i + 1).trim().replace(/^"|"$/g, "")];
  }));
}

test("skills index lists the registered skills", () => {
  const names = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
  assert.ok(Array.isArray(names) && names.length >= 2, "index.json holds at least the two core skills");
  assert.ok(names.includes("video-authoring") && names.includes("extension-ui"));
  for (const name of names) {
    const file = join(root, name, "SKILL.md");
    assert.ok(existsSync(file), `${name}/SKILL.md exists`);
    const text = readFileSync(file, "utf8");
    const meta = frontmatter(text);
    assert.equal(meta.name, name);
    assert.ok(meta.title && meta.summary);
  }
  const authoring = readFileSync(join(root, "video-authoring", "SKILL.md"), "utf8");
  const ui = readFileSync(join(root, "extension-ui", "SKILL.md"), "utf8");
  assert.match(authoring, /extension-ui\/SKILL\.md/);
  assert.match(ui, /video-authoring\/SKILL\.md/);
});

test("video-authoring stays a small entry with per-feature references", () => {
  const dir = join(root, "video-authoring");
  const main = readFileSync(join(dir, "SKILL.md"), "utf8");
  assert.ok(main.split("\n").length <= 200, "SKILL.md must stay an entry point, not the full manual");
  const refs = readdirSync(join(dir, "references")).filter((f) => f.endsWith(".md")).sort();
  assert.ok(refs.length >= 4, `expected split references, got ${refs.join(", ")}`);
  for (const f of refs) {
    const text = readFileSync(join(dir, "references", f), "utf8");
    assert.match(text, /^# /, `${f} has a title`);
    assert.ok(main.includes(`./references/${f}`), `${f} is linked from SKILL.md`);
  }
  // every relative link resolves (entry + references + cross-skill links)
  const files = [[join(dir, "SKILL.md"), dir], ...refs.map((f) => [join(dir, "references", f), join(dir, "references")])];
  for (const [file, base] of files) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\]\((\.{1,2}\/[^)#]+)(?:#[^)]*)?\)/g)) {
      assert.ok(existsSync(resolve(base, m[1])), `${file}: broken link ${m[1]}`);
    }
  }
});
