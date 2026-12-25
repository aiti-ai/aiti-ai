import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { loadHtmlParser, loadMathPlugins, markdownRehypePlugins, markdownRemarkPlugins, normalizeDisplayMath, rehypeRawHtml } from "./markdown.ts";

function render(markdown, math = null) {
  return renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: [...(markdownRemarkPlugins ?? []), ...(math?.remark ?? [])],
    rehypePlugins: [...(markdownRehypePlugins ?? []), ...(math?.rehype ?? [])],
  }, normalizeDisplayMath(markdown)));
}

function renderHtml(markdown, onLoaded) {
  const rehypePlugins = (markdownRehypePlugins ?? []).map((plugin) => plugin === rehypeRawHtml ? [rehypeRawHtml, { onLoaded }] : plugin);
  return renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: markdownRemarkPlugins, rehypePlugins }, normalizeDisplayMath(markdown)));
}

test("a formula shows its LaTeX until the math plugins load, and Markdown without one never asks for them", async () => {
  const formulas = "Energy $E = mc^2$ is\n\n$$\n\\frac{a}{b} < c\n$$\n\n```math\na^2\n```";
  // Currency and shell text stay text: the currency-safe tokenizer never makes them formulas.
  assert.match(render("It costs $5 or $10.\n\n```sh\necho $PATH $HOME\n```"), /echo \$PATH \$HOME/);

  const before = render(formulas);
  // The fork keeps remark-math's tokenizer static (currency-safe), so math arrives as
  // language-math code; what must wait for the pack is KaTeX itself.
  assert.doesNotMatch(before, /class="katex/);
  assert.match(before, /Energy <code class="language-math math-inline">E = mc\^2<\/code> is/);
  assert.match(before, /<div class="markdown-math-display" data-math-source="\\frac\{a\}\{b\} &lt; c">/);

  const math = await loadMathPlugins();
  const after = render(formulas, math);
  assert.equal((after.match(/class="katex"/g) ?? []).length, 3);
  assert.equal((after.match(/class="katex-display"/g) ?? []).length, 2);
  assert.doesNotMatch(render("It costs $5 or $10.", math), /katex/);
});

test("HTML shows as written until its parser has loaded, and Markdown without any never asks for it", async () => {
  const html = "One<br>two <b onclick=\"x()\">bold</b>\n\n<details><summary>More</summary>\n\nInside\n\n</details>\n\n<script>alert(1)</script>";
  let asked = 0;
  assert.match(renderHtml("**a** `<br>` &lt;b&gt; 1 < 2\n\n| a |\n|---|\n| b |\n\n```html\n<p>x</p>\n```", () => { asked += 1; }), /<strong>a<\/strong>/);

  let before = "";
  await new Promise((resolve) => { before = renderHtml(html, resolve); });
  assert.equal(asked, 0);
  assert.match(before, /One&lt;br&gt;two &lt;b onclick=&quot;x\(\)&quot;&gt;bold&lt;\/b&gt;/);
  assert.doesNotMatch(before, /<(br|b|details|script)\b/);

  const after = renderHtml(html, () => assert.fail("already loaded"));
  assert.match(after, /One<br\/>two <b>bold<\/b>/);
  assert.match(after, /<details><summary>More<\/summary>\s*<p>Inside<\/p>\s*<\/details>/);
  assert.doesNotMatch(after, /script|alert/);
  await loadHtmlParser();
});
