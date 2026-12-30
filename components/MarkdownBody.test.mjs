import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { MarkdownBody, clickOwnedByControl } = await jiti.import("./MarkdownBody.tsx");
const { cacheMermaidSvg, clearMermaidSvgCache, mermaidSvgCacheKey } = await jiti.import("./MermaidBlock.tsx");
const { loadPrismLanguage } = await jiti.import("@/lib/prism-languages");
// Import through the same alias the component uses: jiti keeps relative and
// alias specifiers in separate module instances, and loadMathPlugins() only
// primes the instance MarkdownBody reads from.
const { normalizeDisplayMath, loadMathPlugins, loadHtmlParser, markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins, markdownRemarkPlugins, markdownRehypePlugins } = await jiti.import("@/lib/markdown");
await loadHtmlParser();
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function renderMarkdown(markdown, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MarkdownBody, {
        cwd: "/home/me/project",
        onOpenFile() {},
        ...props,
      }, markdown),
    ),
  );
}

test("a click on a control inside a clickable block belongs to the control", () => {
  const dom = new JSDOM(`
    <ul><li id="li">
      <p id="prose">refresh it:</p>
      <div class="markdown-code-block">
        <div class="markdown-code-header"><span id="lang">cmd</span><button id="copy">Copy</button></div>
        <pre><code id="code">ie4uinit.exe -show</code></pre>
      </div>
      <a id="link" href="#">link</a>
      <input id="check" type="checkbox" />
    </li></ul>`);
  const doc = dom.window.document;
  // The code fence copy button (and other controls) must not open the paragraph popover.
  assert.equal(clickOwnedByControl(doc.getElementById("copy")), true);
  assert.equal(clickOwnedByControl(doc.getElementById("link")), true);
  assert.equal(clickOwnedByControl(doc.getElementById("check")), true);
  // Plain text targets stay clickable for the quote popover.
  assert.equal(clickOwnedByControl(doc.getElementById("prose")), false);
  assert.equal(clickOwnedByControl(doc.getElementById("lang")), false);
  assert.equal(clickOwnedByControl(doc.getElementById("code")), false);
  assert.equal(clickOwnedByControl(doc.getElementById("li")), false);
  assert.equal(clickOwnedByControl(null), false);
});

test("renders CJK sentence emphasis without spaces after closing punctuation", () => {
  const sentence = "今天天气很好。";
  const markdown = `**${sentence}**我们去公园散步吧。`;
  for (const props of [{}, { keepLineBreaks: true }]) {
    const html = renderMarkdown(markdown, props);
    assert.ok(html.includes(`<strong>${sentence}</strong>我们`));
    assert.doesNotMatch(html, /\*\*/);
  }
  const preview = renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: markdownPreviewRemarkPlugins,
    rehypePlugins: markdownPreviewRehypePlugins,
  }, markdown));
  assert.ok(preview.includes(`<strong>${sentence}</strong>我们`));
});

test("renders CJK brackets next to prose while preserving nested emphasis", () => {
  assert.match(renderMarkdown("这是**「重要」**内容。"), /这是<strong>「重要」<\/strong>内容。/);
  assert.match(renderMarkdown("これは**テスト。**テスト"), /これは<strong>テスト。<\/strong>テスト/);
  assert.match(renderMarkdown("**outer *inner* text**"), /<strong>outer <em>inner<\/em> text<\/strong>/);
});

test("keeps CJK emphasis markers literal in code and escaped text", () => {
  const literal = "**需要。**即使";
  for (const markdown of [`\`${literal}\``, `\`\`\`\n${literal}\n\`\`\``, "\\*\\*需要。\\*\\*即使"]) {
    const html = renderMarkdown(markdown);
    assert.doesNotMatch(html, /<strong>/);
    assert.ok(html.includes(literal));
  }
});

test("opens non-file markdown links in a safe new tab", () => {
  const html = renderMarkdown("[docs](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>docs<\/a>/,
  );
  assert.doesNotMatch(html, /\snode=/);
});

test("opens desktop app links like other external links (#1108)", () => {
  for (const props of [{}, { onOpenFile: undefined }]) {
    const html = renderMarkdown("[note](obsidian://open?vault=notes)", props);

    assert.match(
      html,
      /<a (?=[^>]*href="obsidian:\/\/open\?vault=notes")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>note<\/a>/,
    );
  }
});

test("keeps local file markdown links in the app", () => {
  const relativeHtml = renderMarkdown("[file](components/MarkdownBody.tsx)");
  const fileUrlHtml = renderMarkdown("[report](file:///home/me/project/report.html)");

  assert.match(relativeHtml, /<a href="components\/MarkdownBody\.tsx"[^>]*>file<\/a>/);
  assert.doesNotMatch(relativeHtml, /target=|rel=|\snode=/);
  assert.match(fileUrlHtml, /<a href="file:\/\/\/home\/me\/project\/report\.html"[^>]*>report<\/a>/);
  assert.doesNotMatch(fileUrlHtml, /target=|rel=|\snode=/);
});

test("keeps Windows drive report links in chat and user messages", () => {
  for (const keepLineBreaks of [false, true]) {
    for (const url of ["C:/reports/REPORT.md", "/C:/reports/REPORT.md", "d:/报告 one%20%2520.md:12:3#片段"]) {
      const normalized = `file:///${url.replace(/^\//, "")}`;
      const expected = renderMarkdown(`[report](<${normalized}>)`, { keepLineBreaks });
      assert.equal(renderMarkdown(`[report](<${url}>)`, { keepLineBreaks }), expected);
      assert.equal(renderMarkdown(`[report][ref]\n\n[ref]: <${url}>`, { keepLineBreaks }), expected);
      assert.match(expected, /href="file:\/\/\//);
      assert.doesNotMatch(expected, /target=|rel=/);
      const inert = renderMarkdown(`[report](<${url}>)`, { keepLineBreaks, onOpenFile: undefined });
      assert.match(inert, /<a target="_blank" rel="noopener noreferrer">report<\/a>/);
    }
  }
});

test("opens a bare file name with a line suffix in the app", () => {
  const html = renderMarkdown("[app.ts:42](app.ts:42) <a href=\"README.md:10\">readme</a>");
  assert.match(html, /<a href="app\.ts:42"[^>]*>app\.ts:42<\/a>/);
  assert.match(html, /<a href="README\.md:10"[^>]*>readme<\/a>/);
  assert.doesNotMatch(html, /target=/);
  for (const props of [{ onOpenFile: undefined }, { onOpenFile: undefined, onNavigateLink() {} }]) {
    assert.doesNotMatch(renderMarkdown("[app.ts:42](app.ts:42)", props), /href=/);
  }
});

test("keeps file URLs inert without an in-app file handler", () => {
  const html = renderMarkdown("[report](file:///home/me/project/report.html)", { onOpenFile: undefined });

  assert.match(html, /<a target="_blank" rel="noopener noreferrer">report<\/a>/);
});

test("keeps single-tilde CJK numeric ranges literal instead of striking them", () => {
  const html = renderMarkdown("5~7U 保证金 × 100~200倍杠杆");

  assert.doesNotMatch(html, /<del>/);
  assert.match(html, /5~7U/);
  assert.match(html, /100~200倍/);
});

test("still renders double-tilde strikethrough", () => {
  const html = renderMarkdown("~~gone~~");

  assert.match(html, /<del>gone<\/del>/);
});

test("renders backslash-escaped backticks inside inline code", () => {
  const html = renderMarkdown("`AudioManager\\`1.cs`");

  assert.match(html, /<code[^>]*>AudioManager`1\.cs<\/code>/);
  assert.doesNotMatch(html, /<\/code>1\.cs`/);
});

test("renders LaTeX parenthesis delimiters as inline math", async () => {
  await loadMathPlugins(); // P1.2: math plugins load lazily — preload in tests (the hook's initial value reads the loaded snapshot)
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.match(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("keeps prices and bold headings intact across a paragraph line break", () => {
  const html = renderMarkdown("**3. Membership — $20/mo (+tax)**\nOne free hour monthly. Waives the $6 activation fee.\n→ https://example.com/pricing");

  assert.match(html, /<strong>3\. Membership — \$20\/mo \(\+tax\)<\/strong>/);
  assert.match(html, /One free hour monthly\. Waives the \$6 activation fee\./);
  assert.match(html, /href="https:\/\/example\.com\/pricing"/);
  assert.doesNotMatch(html, /class="katex|\*\*/);
});

test("keeps adjacent amounts, ranges and decimals as currency", () => {
  for (const prices of ["$15+$15", "$20–$30", "$1,200.50 or $900.00", "**$20** and *$6*", "US$20 / CA$30"]) {
    const html = renderMarkdown(prices);
    assert.doesNotMatch(html, /class="katex/, prices);
    assert.equal((html.match(/\$/g) ?? []).length, 2, prices);
  }
});

test("does not let a price consume later math in the same paragraph", async () => {
  await loadMathPlugins();
  const html = renderMarkdown("Pay $20 for the $x + 1$ option, or $30 for $2x + 3$.");

  assert.match(html, /Pay \$20 for the/);
  assert.match(html, /or \$30 for/);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 2);
  assert.match(html, /<annotation encoding="application\/x-tex">x \+ 1<\/annotation>/);
  assert.match(html, /<annotation encoding="application\/x-tex">2x \+ 3<\/annotation>/);
});

test("retains single-dollar equations, numeric math, balanced padding and multiline math", async () => {
  await loadMathPlugins();
  for (const math of ["$x + y$", "$2 + 2 = 4$", "$20$", "$ x + y $", "$x $", "$ x$", "$x$2", "$x +\ny$", "$$x + y$$"]) {
    const html = renderMarkdown(math);
    assert.match(html, /class="katex"/, math);
    assert.doesNotMatch(html, /katex-error/, math);
  }
});

test("file previews and minimap Markdown use the same currency-safe math rules", async () => {
  await loadMathPlugins();
  const { mathRehypePlugins } = await jiti.import("../lib/markdown-math.ts");
  const html = renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: markdownPreviewRemarkPlugins,
    // 合并后架构：tokenizer 静态在场（remarkCurrencySafeMath），懒加载只补 katex 渲染层
    rehypePlugins: [...markdownPreviewRehypePlugins, ...mathRehypePlugins],
  }, "**Price: $20/month**\nPlus a $6 fee. Formula: $2 + 2 = 4$."));
  assert.match(html, /<strong>Price: \$20\/month<\/strong>/);
  assert.match(html, /Plus a \$6 fee/);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 1);
});

test("leaves escaped currency, code and link destinations intact", () => {
  const html = renderMarkdown("Prices: \\$20 and \\$6. Code: `$20 + $6`. [Price](https://example.com/$20/$6)");
  assert.doesNotMatch(html, /class="katex/);
  assert.match(html, /Prices: \$20 and \$6\./);
  assert.match(html, /<code[^>]*>\$20 \+ \$6<\/code>/);
  assert.match(html, /href="https:\/\/example\.com\/\$20\/\$6"/);
  const fenced = renderMarkdown("```text\n$20 + $6\n```");
  assert.doesNotMatch(fenced, /class="katex/);
});

test("currency text still passes through HTML and URL sanitization", () => {
  const html = renderMarkdown('$20 <img src="x" onerror="alert(1)"> $6 [click](javascript:alert(1))');
  assert.doesNotMatch(html, /onerror|javascript:|class="katex/);
  assert.match(html, /\$20/);
  assert.match(html, /\$6/);
});

test("renders paired LaTeX bracket delimiters as display math", async () => {
  await loadMathPlugins();
  const html = renderMarkdown(String.raw`\[
P(\lambda)=o_b+\lambda r_b
\]`);
  const oneLineHtml = renderMarkdown(String.raw`\[P(\lambda)=o_b+\lambda r_b\]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /lambda/);
  assert.match(oneLineHtml, /class="katex-display"/);
});

test("renders model-emitted bracket-only formula lines as display math", async () => {
  await loadMathPlugins();
  const html = renderMarkdown(String.raw`平均一致性：

[ C(x) = \frac{2}{T(T-1)} \sum_{i<j} S(\hat{y}^{(i)}, \hat{y}^{(j)}) ]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /\\sum/);
});

test("leaves an unmatched LaTeX bracket delimiter unchanged", () => {
  const markdown = String.raw`before
\[
x + y
after`;

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside Markdown code", () => {
  const markdown = "    \\(indented\\)\n\n`code\n\\(inline\\)`\n\n```text\n\\[\nfenced\n\\]\n```";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("renders map notation as inline math in completed and streamed replies", () => {
  const markdown = String.raw`Let \(F:\Sigma\to S^3\) be a minimal immersion, with \(x\in\Sigma\).`;
  for (const isStreaming of [false, true]) {
    const html = renderMarkdown(markdown, { isStreaming });
    assert.equal((html.match(/class="katex"/g) ?? []).length, 2, html);
    assert.doesNotMatch(html, /katex-error|katex-display/);
    assert.match(html, /<annotation encoding="application\/x-tex">F:\\Sigma\\to S\^3<\/annotation>/);
  }
});

test("does not normalize LaTeX delimiters inside raw HTML code", () => {
  const markdown = "<code>\\(inline\\)</code>\n\n<pre>\n\\(block\\)\n</pre>";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize escaped delimiters or link destinations", () => {
  const escaped = String.raw`Literal: \\(x+y\\).`;
  const link = String.raw`[docs](https://example.com/\(manual\))`;

  assert.equal(normalizeDisplayMath(escaped), escaped);
  assert.equal(normalizeDisplayMath(link), link);
});

test("previews completed Mermaid diagrams by default", () => {
  const html = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```");

  assert.match(html, /mermaid-block-loading/);
  assert.match(html, />Source</);
  assert.doesNotMatch(html, /A --&gt; B/);
});

// [fork] Upstream's per-block streaming fences (#2105) are not part of the fork's MarkdownBody:
// it re-parses the whole reply on a 200ms throttle instead of splitting blocks, so its diagram
// previews carry no closed/open fence distinction. The throttle is pinned elsewhere.

test("renders data: image markdown with src intact (file-editor extension viewer entry)", () => {
  const gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const html = renderMarkdown(`![dot](${gif})`);
  assert.match(html, new RegExp(`<img src="${gif}"`));

  // also allowed when there is no in-app file handler (welcome / no-cwd scenarios)
  const htmlNoHandler = renderMarkdown(`![dot](${gif})`, { onOpenFile: undefined });
  assert.match(htmlNoHandler, new RegExp(`<img src="${gif}"`));
});

test("still strips non-image data: URLs from markdown img src", () => {
  const html = renderMarkdown("![x](data:text/html;base64,PGI+aGk8L2I+)");
  assert.match(html, /<img alt="x"[^>]*>/);
  assert.doesNotMatch(html, /<img[^>]+src=/);
});

test("opens markdown images in the shared image preview", () => {
  const localHtml = renderMarkdown("![chart](docs/tmp/chart.png)");
  const remoteHtml = renderMarkdown("![logo](https://example.com/logo.png)");

  // 本地文件（融合设计）：票据换址（SSR 无 src），点击交给 onOpenFile 打开右侧文件面板，
  // 不走上游的直接 /api/files?type=read 直链，也不套预览按钮。
  assert.match(localHtml, /<img[^>]+alt="chart"/);
  assert.doesNotMatch(localHtml, /src="\/api\/files\/home/);
  assert.doesNotMatch(localHtml, /<button/);
  // 远程图片：ImagePreview 按钮 → 扩展查看器优先、原生灯箱兑底（融合行为）。
  assert.match(remoteHtml, /<button[^>]+aria-label="Preview image[^"]*"[^>]*>/);
  assert.match(remoteHtml, /<img[^>]+src="https:\/\/example\.com\/logo\.png"/);
});

test("local media carries the session id so files outside the allowed roots authorize (fork ticket channel)", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./MarkdownBody.tsx", import.meta.url), "utf8");
  // The path never enters a URL: LocalImage / LocalMedia exchange a ticket whose GET carries sessionId.
  assert.match(source, /buildTicketUrl\(filePath, "read", sessionId \? \{ sessionId \} : \{\}\)/);
  assert.match(source, /<LocalImage\s+filePath=\{filePath\}[\s\S]*?sessionId=\{sessionId\}/);
  assert.match(source, /<LocalMedia filePath=\{mediaFilePath\}[\s\S]*?sessionId=\{sessionId\}/);
  const sessionId = "01a2c0cd-bc59-7230-88b7-dd75a3f59e93";
  const html = renderMarkdown("![ide](/tmp/abm-78022-76006-ide/ide-01.png)\n\n![clip](/tmp/abm-78022-76006-ide/clip.mp4)", { sessionId });
  assert.doesNotMatch(html, /src="\/api\/files\//);
  assert.match(html, /<video (?=[^>]*controls="")(?=[^>]*preload="metadata")[^>]*>/);
});

test("shows an image at a Windows drive path through the file API (#2159)", () => {
  for (const withHandler of [true, false]) {
    const props = withHandler ? { cwd: "D:/repro" } : { cwd: "D:/repro", onOpenFile: undefined };
    const html = renderMarkdown("![rel](image.png)\n\n![abs](<D:/repro/image.png>)", props);
    // Fork semantics: a local image exchanges a ticket for its src on mount, so SSR has
    // no src. What this test pins is that the drive path resolves as the relative path
    // does (both local, neither dropped nor kept as a raw file: URL or remote preview).
    assert.doesNotMatch(html, /src="file:/);
    assert.doesNotMatch(html, /<button/);
    const images = [...html.matchAll(/<img[^>]*alt="(rel|abs)"[^>]*>/g)].map((match) => match[0]);
    assert.equal(images.length, 2);
    for (const image of images) {
      if (withHandler) assert.match(image, /cursor:\s*zoom-in/);
      else assert.doesNotMatch(image, /cursor:\s*zoom-in/);
    }
  }
});

test("keeps linked markdown images as links instead of nested preview buttons", () => {
  const html = renderMarkdown("[![diagram](docs/tmp/diagram.png)](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")[^>]*>/,
  );
  assert.match(html, /<img[^>]+alt="diagram"/);
  assert.doesNotMatch(html, /<a[^>]*>[\s\S]*<button/);
  assert.doesNotMatch(html, /<button[^>]*>[\s\S]*<\/a>/);
});

test("uses a generic preview label when a markdown image has no alt text", () => {
  const html = renderMarkdown("![](https://example.com/shot.png)");

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.doesNotMatch(html, /Preview image:/);
});

test("plays a markdown audio or video file inline instead of showing a broken image", () => {
  const audioHtml = renderMarkdown("![take 2](out/take2.wav)");
  // 合并适配：fork 的票证契约 —— 本地媒体 src 由客户端异步换取（SSR HTML 永不含明文路径，
  // 与 LocalImage 同一安全形态）；audio 元素本体 + controls/preload/aria 在 SSR 即可断言。
  assert.match(
    audioHtml,
    /<audio (?=[^>]*controls="")(?=[^>]*preload="metadata")(?=[^>]*aria-label="take 2")[^>]*>/,
  );
  assert.doesNotMatch(audioHtml, /<img|<button|\snode=/);
  assert.doesNotMatch(audioHtml, /out\/take2\.wav/); // 路径不进 SSR HTML

  const videoHtml = renderMarkdown("![](https://example.com/clip.mp4?v=2)");
  assert.match(
    videoHtml,
    /<video (?=[^>]*controls="")(?=[^>]*playsInline="")(?=[^>]*preload="metadata")(?=[^>]*src="https:\/\/example\.com\/clip\.mp4\?v=2")[^>]*>/,
  );
  assert.doesNotMatch(videoHtml, /aria-label|<img|<button/);

  // A linked clip stays a plain player inside its link, as a linked image does.
  const linkedHtml = renderMarkdown("[![demo](out/demo.webm)](https://example.com/demo)");
  assert.match(linkedHtml, /<a [^>]*href="https:\/\/example\.com\/demo"[^>]*><video [^>]*><\/video><\/a>/);
  assert.doesNotMatch(linkedHtml, /demo\.webm/); // 同上：票证化

  // Images keep their preview.
  // 合并适配：fork 的本地图走 LocalImage（票证 src + 点击开右侧文件面板，cursor:zoom-in），
  // 只有远程图才包 ImagePreview 按钮（基线 @305 的钉子）；上游测试假定的本地图按钮不存在。
  const localImgHtml = renderMarkdown("![chart](out/chart.png)");
  assert.match(localImgHtml, /<img alt="chart" loading="lazy" style="cursor:zoom-in"/);
  assert.doesNotMatch(localImgHtml, /out\/chart\.png/); // 路径不进 SSR HTML
  assert.match(renderMarkdown("![chart](https://example.com/chart.png)"), /<button[^>]+aria-label="Preview image: chart"/);
});

test("keeps CJK prose out of an autolinked URL", () => {
  const html = renderMarkdown("开 http://localhost:4321，或直接开 library/x.png。");

  assert.match(html, /<a (?=[^>]*href="http:\/\/localhost:4321")[^>]*>http:\/\/localhost:4321<\/a>/);
  assert.match(html, /<\/a>，或直接开 library\/x\.png。/);
  assert.doesNotMatch(html, /%EF%BC%8C/);
});

test("stops a bare autolink at trailing CJK punctuation", () => {
  const html = renderMarkdown("见 https://example.com/docs。");

  assert.match(html, /<a (?=[^>]*href="https:\/\/example\.com\/docs")[^>]*>https:\/\/example\.com\/docs<\/a>/);
  assert.match(html, /<\/a>。/);
});

test("leaves explicit markdown links, CJK paths and query strings intact", () => {
  const explicit = renderMarkdown("[文档](https://example.com/docs)，说明");
  assert.match(explicit, /<a (?=[^>]*href="https:\/\/example\.com\/docs")[^>]*>文档<\/a>/);
  assert.match(explicit, /<\/a>，说明/);

  const cjkPath = renderMarkdown("https://zh.wikipedia.org/wiki/中文条目");
  assert.match(cjkPath, /href="https:\/\/zh\.wikipedia\.org\/wiki\/%E4%B8%AD%E6%96%87%E6%9D%A1%E7%9B%AE"/);

  const query = renderMarkdown("https://a.com/p?a=1&b=2，后面");
  assert.match(query, /href="https:\/\/a\.com\/p\?a=1&amp;b=2"/);
  assert.match(query, /<\/a>，后面/);
});

test("turns line endings into <br> only when asked to keep line breaks", () => {
  assert.match(renderMarkdown("one\ntwo"), /<p>one\ntwo<\/p>/);
  assert.doesNotMatch(renderMarkdown("one\ntwo"), /<br/);

  for (const markdown of ["one\ntwo", "one\r\ntwo", "one\rtwo", "one   \t\n   two"]) {
    assert.match(renderMarkdown(markdown, { keepLineBreaks: true }), /<p>one<br\/>two<\/p>/);
  }
});

test("keeps typed line breaks in tight list items and headings", () => {
  const ordered = renderMarkdown("1. 看门狗的原理是（ ）\nA. 监控温度\nB. 计数器\n2. 下一题", { keepLineBreaks: true });
  const nested = renderMarkdown("- outer\n  more\n  - inner\n- next", { keepLineBreaks: true });
  const heading = renderMarkdown("Heading one\nheading two\n===", { keepLineBreaks: true });

  assert.match(ordered, /<li>看门狗的原理是（ ）<br\/>A\. 监控温度<br\/>B\. 计数器<\/li>/);
  assert.match(ordered, /<li>下一题<\/li>/);
  // The newline before a nested list separates blocks, so it must not become a <br>.
  assert.match(nested, /<li>outer<br\/>more\n<ul\b[^>]*>\n<li>inner<\/li>/);
  assert.match(heading, /<h1>Heading one<br\/>heading two<\/h1>/);
  assert.doesNotMatch(renderMarkdown("- alpha\n\n- beta", { keepLineBreaks: true }), /<br/);
});

test("keeps a custom message's text layout as pi's TUI does", () => {
  const layout = (markdown) => renderMarkdown(markdown, { keepTextLayout: true });

  assert.match(layout("╭──╮\n│  ACP  │\n╰──╯\nnext"), /<p>╭──╮<br\/>│  ACP  │<br\/>╰──╯<br\/>next<\/p>/);
  assert.match(layout("Breakdown:\n  Tool   ██  46%\n  Code   █   15%"), /<p>Breakdown:<br\/> {2}Tool {3}██ {2}46%<br\/> {2}Code {3}█ {3}15%<\/p>/);
  // The first line's indent, and each line's own: more than a code block's four.
  assert.match(layout("  one\n      two\nthree"), /<p> {2}one<br\/> {6}two<br\/>three<\/p>/);
  // Past inline nodes, which split the text and leave its pieces without a position.
  assert.match(layout("via http://a.test/x\n  next **b**\n  **c**"), /<\/a><br\/> {2}next <strong>b<\/strong><br\/> {2}<strong>c<\/strong><\/p>/);
  assert.match(layout("*one\n  two*\n  three"), /<em>one<br\/> {2}two<\/em><br\/> {2}three<\/p>/);
  // A code span across lines moves on by a line with no break to count.
  assert.match(layout("`a\nb`\n    c\n  d"), />a b<\/code><br\/> {4}c<br\/> {2}d<\/p>/);
  assert.match(layout("one\r\n  two\r\n    three"), /<p>one<br\/> {2}two<br\/> {4}three<\/p>/);
  assert.match(layout("a  \n  b\\\n  c"), /<p>a<br\/> {2}b<br\/> {2}c<\/p>/);

  // Markdown still renders, and each paragraph counts its own lines.
  assert.match(layout("# Title\n\ntext\n\n\n  more\n    lines"), /<h1>Title<\/h1>\n<p>text<\/p>\n<p> {2}more<br\/> {4}lines<\/p>/);
  // The block's lines are rendered through the row renderer: strip tags to read the preserved indent.
  assert.match(layout("    code\n      block").replace(/<[^>]+>/g, ""), /code\n {2}block/);
  assert.match(layout("<b>hi</b>\nnext"), /&lt;b&gt;hi&lt;\/b&gt;<br\/>next/);
  // A list's or a quote's own prefix is not an indent.
  assert.match(layout("- a\n  b\n- c"), /<li>a<br\/>b<\/li>/);
  assert.match(layout("> a\n>   b"), /<p>a<br\/>b<\/p>/);

  // Other messages stay as they were.
  assert.match(renderMarkdown("one\n  two", { keepLineBreaks: true }), /<p>one<br\/>two<\/p>/);
  assert.match(renderMarkdown("one\n  two"), /<p>one\ntwo<\/p>/);
});

test("renders a hard break once when keeping line breaks", () => {
  // remark-rehype writes an mdast break as <br> plus "\n", which the user
  // bubble's pre-wrap paragraphs would show as a blank line.
  const html = renderMarkdown("trailing spaces  \nbackslash\\\nend", { keepLineBreaks: true });

  assert.match(html, /<p>trailing spaces<br\/>backslash<br\/>end<\/p>/);
});

test("leaves code and math line endings alone when keeping line breaks", async () => {
  await loadMathPlugins();
  const code = renderMarkdown("```\nfirst\nsecond\n```", { keepLineBreaks: true });
  const math = renderMarkdown("$$\nx = 1\ny = 2\n$$", { keepLineBreaks: true });
  const emphasis = renderMarkdown("*one\ntwo* `a b`", { keepLineBreaks: true });

  assert.doesNotMatch(code, /<br/);
  assert.match(code, /first[\s\S]*\n[\s\S]*second/);
  assert.doesNotMatch(math, /<br/);
  assert.match(math, /<annotation encoding="application\/x-tex">x = 1\ny = 2<\/annotation>/);
  assert.match(emphasis, /<em>one<br\/>two<\/em>/);
});

test("display math gets a Copy button for its LaTeX source; inline math does not", () => {
  const copyButtons = (html) => (html.match(/markdown-math-copy/g) ?? []).length;
  const markdown = "$$\n\\frac{a}{b} < c\n$$\n\n```math\na^2\n```\n\nInline $x$ and $$y$$ stay plain.";
  for (const props of [{}, { onNavigateLink() {} }, { isStreaming: true }]) {
    const html = renderMarkdown(markdown, props);
    assert.equal(copyButtons(html), 2);
    assert.equal((html.match(/class="katex-display"/g) ?? []).length, 2);
    assert.doesNotMatch(html, /data-math-source/);
  }
  // The source is the Markdown's, kept before KaTeX writes its glyphs.
  const sources = [];
  renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: markdownRemarkPlugins,
    rehypePlugins: markdownRehypePlugins,
    components: {
      div({ node, children }) {
        sources.push(node.properties.dataMathSource);
        return React.createElement("div", null, children);
      },
    },
  }, markdown));
  assert.deepEqual(sources, ["\\frac{a}{b} < c", "a^2"]);
  // A half-streamed formula renders KaTeX's error text and still copies.
  assert.equal(copyButtons(renderMarkdown("$$\n\\frac{a", { isStreaming: true })), 1);
  // A user's own HTML cannot carry the attribute: the sanitizer drops it.
  assert.equal(copyButtons(renderMarkdown('<div data-math-source="x">hi</div>')), 0);
});

test("shows a user message's HTML as the text typed, like pi's TUI", () => {
  // #1407: the tag was parsed by rehype-raw and stripped by the sanitizer.
  const sample = '<TableOperator v-model="columns" :tableId="TABLE_ID_CONST.BUSINESS.${basic.businessModule.toUpperCase()}.Demo" :refresh="queryData" /> 咋更离谱呢，要不就去掉 ${basic.businessModule.toUpperCase()} 不要这个变量，直接拼后面部分';
  const escaped = sample.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  assert.equal(renderMarkdown(sample, { keepLineBreaks: true }), `<div class="markdown-body markdown-bidi"><p>${escaped}</p></div>`);

  // Inline and block HTML, raw-text tags included, keep their characters and line breaks.
  assert.match(renderMarkdown("normal <kbd>Ctrl</kbd>\nline two", { keepLineBreaks: true }), /<p>normal &lt;kbd&gt;Ctrl&lt;\/kbd&gt;<br\/>line two<\/p>/);
  assert.match(renderMarkdown("Use a <textarea> here\nand a button", { keepLineBreaks: true }), /<p>Use a &lt;textarea&gt; here<br\/>and a button<\/p>/);
  assert.match(renderMarkdown("<div>\n<b>hi</b>\n</div>\n\nafter", { keepLineBreaks: true }), /<p>&lt;div&gt;<br\/>&lt;b&gt;hi&lt;\/b&gt;<br\/>&lt;\/div&gt;<\/p>\n<p>after<\/p>/);
  assert.match(renderMarkdown("- item <script>a()</script>\n- <!-- note -->", { keepLineBreaks: true }), /<li>item &lt;script&gt;a\(\)&lt;\/script&gt;<\/li>\n<li>&lt;!-- note --&gt;<\/li>/);
  assert.match(renderMarkdown("> <img src=x onerror=alert(1)>", { keepLineBreaks: true }), /<blockquote dir="auto">\n<p>&lt;img src=x onerror=alert\(1\)&gt;<\/p>\n<\/blockquote>/);

  // Markdown around it still renders; code keeps its own text; assistant text keeps rendering HTML.
  const mixed = renderMarkdown("**bold** <u>x</u> [link](https://example.com) `<b>`\n\n```html\n<p>code</p>\n```", { keepLineBreaks: true });
  assert.match(mixed, /<strong>bold<\/strong> &lt;u&gt;x&lt;\/u&gt; <a href="https:\/\/example\.com"[^>]*>link<\/a> <code[^>]*>&lt;b&gt;<\/code>/);
  assert.match(mixed.replace(/<[^>]+>/g, ""), /&lt;p&gt;code&lt;\/p&gt;/);
  assert.match(renderMarkdown("normal <kbd>Ctrl</kbd>"), /<kbd>Ctrl<\/kbd>/);
});

test("quotes, lists and tables take their own direction without flipping the message", () => {
  const html = renderMarkdown("> سلام!\n\nEnglish explanation.\n\n1. اول\n\n| ستون |\n| --- |\n| مقدار |");
  assert.match(html, /^<div class="markdown-body markdown-bidi"><blockquote dir="auto">/);
  assert.match(html, /<p>English explanation\.<\/p>/);
  assert.match(html, /<ol [^>]*\bdir="auto"/);
  assert.match(html, /<div class="markdown-table-frame" dir="auto"><div class="markdown-table-wrap">/);
  // No word counting: the first strong character decides, so quoting a phrase never flips a sentence.
  assert.match(renderMarkdown("What does «خوش آمدید» mean?"), /<p>What does/);
  assert.match(renderMarkdown("- What does «خوش آمدید» mean?"), /<ul dir="auto">\n<li>What does/);
});

test("code and math use LTR inside mixed prose, including during streaming", () => {
  const text = "```js\nexample();\n```\n\n`--help` را اجرا کنید.\n\n$x + 1$\n\n$$\nx + 1\n$$";
  for (const isStreaming of [false, true]) {
    const html = renderMarkdown(text, { isStreaming });
    assert.match(html, /<div class="markdown-code-block" dir="ltr"[^>]*>/);
    assert.match(html, /<code class="markdown-inline-code" dir="ltr"[^>]*>--help<\/code>/);
    assert.match(html, /<span class="katex" dir="ltr">/);
    assert.match(html, /<div class="markdown-math-display" dir="ltr">/);
  }
});

test("renders bracket display math inside a blockquote", () => {
  const html = renderMarkdown("> \\[\n> x^2\n> \\]");

  assert.match(html, /<blockquote[ >]/);
  assert.match(html, /class="katex-display"/);
  assert.doesNotMatch(html, /katex-error/);
});

// [fork] See above: the closed-fence preview (#2105) belongs to upstream's block-splitting path.

test("keeps an open Mermaid fence as source while streaming, and previews it once closed", () => {
  const open = renderMarkdown("```mermaid\ngraph TD\n  A --> B", { isStreaming: true });

  assert.doesNotMatch(open, /mermaid-block-loading/);
  assert.match(open, />Preview</);
  assert.match(open, /A --&gt; B/);

  const closed = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```", { isStreaming: true });
  assert.match(closed, /mermaid-block-loading/);
  assert.match(closed, />Source</);
  assert.doesNotMatch(closed, /A --&gt; B/);
});

test("closed diagram fences preview while a reply streams, without turning Prism on for code fences", async () => {
  await loadPrismLanguage("javascript");
  clearMermaidSvgCache();
  const originalDOMParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString(source) {
      const tag = source.match(/<([a-zA-Z][\w:-]*)([^>]*)>/);
      const xmlns = tag?.[2].match(/\sxmlns="([^"]*)"/)?.[1];
      return {
        getElementsByTagName: () => [],
        documentElement: tag ? {
          localName: tag[1],
          namespaceURI: xmlns || null,
          hasAttribute: (name) => name === "xmlns" && xmlns !== undefined,
        } : null,
      };
    }
  };

  try {
    const mermaidSrc = "graph TD\nA-->B";
    cacheMermaidSvg(mermaidSvgCacheKey(false, mermaidSrc), '<svg data-diagram="mermaid"></svg>');

    const streamingReply = [
      "Intro paragraph.",
      "",
      "```svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect/></svg>',
      "```",
      "",
      "```mermaid",
      mermaidSrc,
      "```",
      "",
      "```plantuml",
      "@startuml",
      "A -> B",
      "@enduml",
      "```",
      "",
      "```javascript",
      "const finishedCode = 1;",
      "```",
      "",
      "```svg",
      '<svg xmlns="http://www.w3.org/2000/svg"><rect',
    ].join("\n");

    const html = renderMarkdown(streamingReply, { isStreaming: true });
    // Closed svg and mermaid fences preview straight away.
    assert.match(html, /<img src="data:image\/svg\+xml;charset=utf-8,/);
    assert.match(html, /data-diagram="mermaid"/);
    // Closed plantuml fence enables its Render on plantuml.com button (not disabled).
    assert.match(html, /<button[^>]*>Render on plantuml\.com<\/button>/);
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>Render on plantuml\.com<\/button>/);
    // Open svg fence stays as source with a disabled Preview button.
    assert.match(html, /<button[^>]*disabled=""[^>]*>Preview<\/button>/);
    assert.match(html, /&lt;svg xmlns=&quot;http:\/\/www\.w3\.org\/2000\/svg&quot;&gt;&lt;rect/);
    // Closed regular code fence still skips Prism highlighting while streaming (#433).
    assert.match(html, /const finishedCode = 1;/);
    assert.doesNotMatch(html, /class="token/);

    // Once streaming ends, the finished message leaves the streaming path and reuses the cached Mermaid SVG.
    // [fork] Highlighting is lazy (SyntaxHighlighterLite through React.lazy): static markup keeps the
    // plain fallback, so what is pinned here is the streaming chunk path being gone, not token classes.
    const finished = renderMarkdown(streamingReply.replace('<svg xmlns="http://www.w3.org/2000/svg"><rect', '<svg xmlns="http://www.w3.org/2000/svg"/>\n```'), { isStreaming: false });
    assert.doesNotMatch(finished, /markdown-code-stream-chunk/);
    assert.match(finished.replace(/<[^>]+>/g, ""), /const finishedCode = 1;/);
    assert.match(finished, /data-diagram="mermaid"/);
    assert.doesNotMatch(finished, /mermaid-block-loading/);
  } finally {
    clearMermaidSvgCache();
    if (originalDOMParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = originalDOMParser;
  }
});
