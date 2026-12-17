/**
 * docx-to-markdown helpers: HTML fixes, markdown cleanup, package inspection.
 *
 * Run: node --experimental-strip-types --test extensions/_shared/docx-to-markdown.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";

const { unwrapCellParagraphs, promoteTableHeader, cleanupMarkdown, prepareDocx, fixPreBlocks } = await import("./docx-to-markdown.ts");

test("unwrapCellParagraphs removes <p> inside table cells only", () => {
  const html = "<table><tr><td><p>A</p></td><th><p>B</p></th></tr></table><p>outside</p>";
  assert.equal(unwrapCellParagraphs(html), "<table><tr><td>A</td><th>B</th></tr></table><p>outside</p>");
});

test("promoteTableHeader turns the first row into <th> when none exists", () => {
  const out = promoteTableHeader("<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>");
  assert.match(out, /<th>A<\/th><th>B<\/th>/);
  assert.match(out, /<td>1<\/td><td>2<\/td>/);
});

test("promoteTableHeader keeps tables that already have a header", () => {
  const html = "<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>";
  assert.equal(promoteTableHeader(html), html);
});

test("cleanupMarkdown rewrites footnote refs/definitions and list markers", () => {
  const md = [
    "正文[\\[1\\]](#footnote-1)与[\\[2\\]](#footnote-2)。",
    "",
    "1.  第一条脚注。 [↑](#footnote-ref-1)",
    "    ",
    "2.  第二条脚注。 [↑](#footnote-ref-2)",
  ].join("\n");
  const out = cleanupMarkdown(md);
  assert.match(out, /正文\[\^1\]与\[\^2\]。/);
  assert.match(out, /\[\^1\]: 第一条脚注。/);
  assert.match(out, /\[\^2\]: 第二条脚注。/);
  assert.doesNotMatch(out, /↑|footnote-ref/);
});

test("cleanupMarkdown normalizes padded list markers", () => {
  const out = cleanupMarkdown("-   一\n1.  二\n    -   三");
  assert.equal(out, "- 一\n1. 二\n    - 三");
});

test("prepareDocx converts symbols and equations and collects code styles", async () => {
  const zip = new JSZip();
  zip.file("word/document.xml",
    '<w:document><w:body><w:p><w:r><w:sym w:font="MS Gothic" w:char="2611"/></w:r></w:p>'
    + "<w:p><m:oMath><m:r><m:t>E=mc</m:t></m:r></m:oMath></w:p></w:body></w:document>");
  zip.file("word/styles.xml", '<w:styles><w:style w:type="paragraph" w:styleId="MdCode-java"/></w:styles>');
  const prepared = await prepareDocx(new Uint8Array(await zip.generateAsync({ type: "uint8array" })));
  assert.deepEqual(prepared.codeLangs, ["java"]);
  const out = await JSZip.loadAsync(prepared.bytes);
  const xml = await out.file("word/document.xml").async("string");
  assert.match(xml, /☑/);
  assert.match(xml, /\$E=mc\$/);
  assert.ok(prepared.warnings.some((w) => /equation/.test(w)));
});

test("prepareDocx returns the original bytes when nothing changed", async () => {
  const zip = new JSZip();
  zip.file("word/document.xml", "<w:document><w:body><w:p><w:r><w:t>plain</w:t></w:r></w:p></w:body></w:document>");
  const bytes = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
  const prepared = await prepareDocx(bytes);
  assert.equal(prepared.bytes, bytes);
});

test("prepareDocx is defensive on non-zip input", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  assert.equal((await prepareDocx(bytes)).bytes, bytes);
});

test("fixPreBlocks turns <br> code lines into a real fenced-code source", () => {
  assert.equal(fixPreBlocks("<pre>a<br/>b</pre>"), "<pre><code>a\nb</code></pre>");
  assert.equal(
    fixPreBlocks('<pre><code class="language-jsonc">{"a":1}</code></pre>'),
    '<pre><code class="language-jsonc">{"a":1}</code></pre>',
  );
});

test("cleanupMarkdown collapses doubled emphasis, heading escapes and leading YAML", () => {
  assert.equal(cleanupMarkdown("****bold****"), "**bold**");
  assert.equal(cleanupMarkdown("## 1\\. Title"), "## 1. Title");
  assert.equal(cleanupMarkdown("```yaml\ntitle: x\n```\n\nbody"), "---\ntitle: x\n---\n\nbody");
});

test("cleanupMarkdown lifts a leading plain fence that looks like YAML", () => {
  assert.equal(cleanupMarkdown("# T\n\n```\ntitle: x\nauthor: y\n```\n\nbody"), "---\ntitle: x\nauthor: y\n---\n\n# T\n\nbody");
  // Not YAML: braces or no key lines -> untouched.
  assert.equal(cleanupMarkdown("```\n{\"a\":1}\n```\n"), "```\n{\"a\":1}\n```\n");
});

test("cleanupMarkdown restores single backslashes inside math", () => {
  assert.equal(cleanupMarkdown("$\\\\frac{a}{b}$"), "$\\frac{a}{b}$");
  assert.equal(cleanupMarkdown("```\n$a \\\\to b$\n```"), "```\n$a \\\\to b$\n```");
});

test("cleanupMarkdown keeps failed images usable and drops zero-width separators", () => {
  assert.equal(cleanupMarkdown("\\[!alt\\](a.png)"), "![alt](a.png)");
  assert.equal(cleanupMarkdown("a\n\n\u200b\n\nb"), "a\n\nb");
});
