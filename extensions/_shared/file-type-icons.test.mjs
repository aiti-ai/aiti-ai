/**
 * file-type icon shared module tests (category mapping + decl markup + React flavor).
 * Run: node --experimental-strip-types --test extensions/_shared/file-type-icons.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const m = await import("./file-type-icons.ts");
const { fileIconCategory, fileTypeIconDecl, FILE_TYPE_ICON_NODES, FILE_ICON_TINT } = m;

test("extension mapping covers the main types", () => {
  assert.equal(fileIconCategory("user-service.ts"), "typescript");
  assert.equal(fileIconCategory("chart-widget.jsx"), "javascript");
  assert.equal(fileIconCategory("train_model.py"), "python");
  assert.equal(fileIconCategory("parser.rs"), "code");
  assert.equal(fileIconCategory("manifest.json"), "json");
  assert.equal(fileIconCategory("README.md"), "markdown");
  assert.equal(fileIconCategory("index.html"), "html");
  assert.equal(fileIconCategory("theme.scss"), "css");
  assert.equal(fileIconCategory("docker-compose.yml"), "docker"); // whole-name rule wins over .yaml
  assert.equal(fileIconCategory("hero-banner.png"), "image");
  assert.equal(fileIconCategory("demo-recording.mp4"), "video");
  assert.equal(fileIconCategory("voice-memo.mp3"), "audio");
  assert.equal(fileIconCategory("release-v0.20.1.tar.gz"), "archive");
  assert.equal(fileIconCategory("spec-draft.pdf"), "pdf");
  assert.equal(fileIconCategory("metrics-2026.xlsx"), "excel");
  assert.equal(fileIconCategory("metrics-2026.csv"), "sheet");
  assert.equal(fileIconCategory("kickoff-deck.pptx"), "slides");
  assert.equal(fileIconCategory("kickoff-deck.ppt.html"), "deck");
  assert.equal(fileIconCategory("scene.json"), "scene");
  assert.equal(fileIconCategory("other.json"), "json");
  assert.equal(fileIconCategory("index.html"), "html");
  assert.equal(fileIconCategory("meeting-notes.docx"), "word");
  assert.equal(fileIconCategory("error-stack.log"), "text");
  assert.equal(fileIconCategory("backup.sh"), "shell");
  assert.equal(fileIconCategory("data.bin"), "default");
});

test("whole-name rules win over extension mapping", () => {
  assert.equal(fileIconCategory("Dockerfile"), "docker");
  assert.equal(fileIconCategory("docker-compose.yml"), "docker");
  assert.equal(fileIconCategory(".dockerignore"), "docker");
  assert.equal(fileIconCategory(".gitignore"), "git");
  assert.equal(fileIconCategory(".gitattributes"), "git");
  assert.equal(fileIconCategory(".env.local"), "secret");
  assert.equal(fileIconCategory("server.pem"), "secret");
  assert.equal(fileIconCategory("id_rsa.key"), "secret");
  assert.equal(fileIconCategory("package-lock.json"), "lock");
  assert.equal(fileIconCategory("pnpm-lock.yaml"), "lock");
  assert.equal(fileIconCategory("yarn.lock"), "lock");
});

test("dir flag forces the folder category", () => {
  assert.equal(fileIconCategory("whatever.txt", true), "folder");
  assert.equal(fileIconCategory("src", true), "folder");
});

test("deck and scene categories carry distinct glyphs and tints", () => {
  assert.notEqual(FILE_ICON_TINT.deck, null);
  assert.notEqual(FILE_ICON_TINT.scene, null);
  assert.ok(FILE_TYPE_ICON_NODES.deck.some((n) => n.tag === "rect"));
  assert.ok(FILE_TYPE_ICON_NODES.scene.some((n) => n.tag === "path" && n.attrs.d === "M10 13l5 3-5 3z"));
});

test("every category has glyph nodes; tint palette is aligned", () => {
  const categories = Object.keys(FILE_TYPE_ICON_NODES);
  assert.ok(categories.length >= 24);
  for (const c of categories) {
    assert.ok(Array.isArray(FILE_TYPE_ICON_NODES[c]) && FILE_TYPE_ICON_NODES[c].length > 0, c);
    assert.ok(c in FILE_ICON_TINT, `tint missing for ${c}`);
  }
});

test("html uses a document glyph tinted HTML5 orange, not a globe", () => {
  const nodes = FILE_TYPE_ICON_NODES.html;
  assert.ok(nodes.some((n) => n.tag === "path" && String(n.attrs.d).startsWith("M15 2H6")), "document silhouette");
  assert.ok(!nodes.some((n) => n.tag === "circle"), "no globe circle");
  assert.equal(FILE_ICON_TINT.html, "#e34f26");
});

test("decl markup: nodes serialized, tinted categories carry stroke", () => {
  const decl = fileTypeIconDecl("user-service.ts");
  assert.ok(decl.svg.startsWith("<path"));
  assert.ok(decl.svg.includes('stroke="#3178c6"'));
  const neutral = fileTypeIconDecl("data.bin");
  assert.ok(neutral.svg.includes('stroke="var(--text-dim)"'));
  const mono = fileTypeIconDecl("user-service.ts", { tint: false });
  assert.ok(mono.svg.includes('stroke="var(--text-dim)"'));
  const dirDecl = fileTypeIconDecl("src", { dir: true });
  assert.ok(dirDecl.svg.includes("M20 20a2")); // dock-icons folder silhouette
});

test("React flavor returns an svg element without throwing", () => {
  const el = m.FileTypeIcon({ name: "README.md", size: 13 });
  assert.ok(el && typeof el === "object");
  const dirEl = m.FileTypeIcon({ name: "src", dir: true, size: 14 });
  assert.ok(dirEl && typeof dirEl === "object");
});
