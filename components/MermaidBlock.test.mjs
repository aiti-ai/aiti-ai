import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const {
  MermaidBlock,
  CodeBlock,
  downloadMermaidSvg,
  mermaidSvgCacheKey,
  getCachedMermaidSvg,
  cacheMermaidSvg,
  clearMermaidSvgCache,
  renderMermaidSvg,
} = await jiti.import("./MermaidBlock.tsx");
const { default: SyntaxHighlighterLite } = await jiti.import("./SyntaxHighlighterLite.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

// Simple sequenceDiagram for testing
const mermaidSrc = `sequenceDiagram
    Alice->>Bob: Hello
    Bob-->>Alice: Hi`;

function renderMermaid(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MermaidBlock, props),
    ),
  );
}

test("MermaidBlock renders source by default", () => {
  const html = renderMermaid({ code: mermaidSrc });

  assert.match(html, />Preview</);
  assert.match(html, /Alice/);
  assert.doesNotMatch(html, /mermaid-block-loading/);
});

test("MermaidBlock can render preview by default", () => {
  const html = renderMermaid({ code: mermaidSrc, defaultPreview: true });

  assert.match(html, />Source</);
  assert.match(html, /mermaid-block-loading/);
  assert.doesNotMatch(html, /Alice/);
});

test("MermaidBlock with isStreaming falls back to source view", () => {
  const html = renderMermaid({ code: mermaidSrc, isStreaming: true, defaultPreview: true });

  assert.match(html, /disabled/);
  assert.match(html, />Preview</);
  assert.match(html, /Alice/);
  assert.match(html, /-&gt;&gt;/);
});

test("MermaidBlock renders empty graph without error", () => {
  const html = renderMermaid({ code: "graph TD", defaultPreview: true });

  assert.doesNotMatch(html, /mermaid-block-error/);
  assert.match(html, /mermaid-block-loading/);
});

function renderCode(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(CodeBlock, props),
    ),
  );
}

function renderLite(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SyntaxHighlighterLite, props),
    ),
  );
}
test("CodeBlock renders code content when not streaming (highlighter lazy, P1.1)", () => {
  const html = renderCode({ code: "const x = 1;", lang: "javascript" });

  // The highlighter is split into a separate chunk via React.lazy; SSR (React 19) resolves the lazy
  // component and renders full highlighting (token spans), while the client falls back to the
  // Suspense plain-text form until its chunk is ready. Both forms must contain the full code text
  // once tags are stripped.
  assert.match(html, /markdown-code-block/);
  assert.match(html.replace(/<[^>]+>/g, ""), /const x = 1;/);
});

test("SyntaxHighlighterLite highlights code (lazy chunk target)", () => {
  const html = renderLite({ language: "javascript", showLineNumbers: false, children: "const x = 1;" });

  assert.match(html, /class="token/);
  assert.match(html, /const/);
});

test("CodeBlock owns the pre background without a competing shorthand", () => {
  for (const isStreaming of [false, true]) {
    const html = renderCode({ code: "const x = 1;", lang: "javascript", isStreaming });
    const pre = html.match(/<pre\b[^>]*>/)?.[0];
    assert.ok(pre);
    assert.match(pre, /background-color:color-mix/);
    assert.doesNotMatch(pre, /(?:[;\"]|^)background:/);
  }
});

test("a code block shows its code open, its language the button that folds it (#2244)", () => {
  const html = renderCode({ code: "const x = 1;", lang: "javascript" });
  assert.match(html, /<button type="button" class="markdown-code-lang markdown-code-fold" aria-expanded="true" title="Collapse"><svg[\s\S]*?<\/svg>javascript<\/button>/);
  assert.match(html, /const/);
  // The block mounts anew when its reply ends, which would open a folded one again.
  const streaming = renderCode({ code: "const x = 1;", lang: "javascript", isStreaming: true });
  assert.match(streaming, /<span class="markdown-code-lang">javascript<\/span>/);
  assert.doesNotMatch(streaming, /markdown-code-fold/);
});

test("CodeBlock renders plain text without tokenization while streaming", async () => {
  const html = renderCode({ code: "const x = 1;", lang: "javascript", isStreaming: true });

  assert.doesNotMatch(html, /class="token/);
  assert.match(html, /const x = 1;/);
  // [fork] A streamed block wraps its long lines through the .markdown-code-block CSS:
  // the fork's SyntaxHighlighterLite writes the <pre> itself (with `white-space: pre`
  // inline), so the wrap cannot be an inline style.
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.markdown-code-block pre,\n\.markdown-code-block pre code \{\n  white-space: pre-wrap !important;\n  overflow-wrap: anywhere;\n\}/);
});

test("MermaidBlock renders a cached SVG immediately without flashing the loading box", () => {
  clearMermaidSvgCache();
  try {
    const svg = '<svg data-cached="yes"><text>Alice</text></svg>';
    cacheMermaidSvg(mermaidSvgCacheKey(false, mermaidSrc), svg);

    const html = renderMermaid({ code: mermaidSrc, defaultPreview: true });
    assert.match(html, /data-cached="yes"/);
    assert.match(html, />SVG</);
    assert.doesNotMatch(html, /mermaid-block-loading/);

    // A different theme or source misses the cache and stays on the loading box.
    const other = renderMermaid({ code: "graph TD\nA-->B", defaultPreview: true });
    assert.match(other, /mermaid-block-loading/);
    assert.doesNotMatch(other, /data-cached="yes"/);
  } finally {
    clearMermaidSvgCache();
  }
});

test("Mermaid SVG cache is keyed by theme + source and evicts the oldest entry past its bound", () => {
  clearMermaidSvgCache();
  try {
    const lightKey = mermaidSvgCacheKey(false, "graph TD\nA-->B");
    const darkKey = mermaidSvgCacheKey(true, "graph TD\nA-->B");
    assert.notEqual(lightKey, darkKey);

    cacheMermaidSvg(lightKey, "<svg>light</svg>");
    cacheMermaidSvg(darkKey, "<svg>dark</svg>");
    assert.equal(getCachedMermaidSvg(lightKey), "<svg>light</svg>");
    assert.equal(getCachedMermaidSvg(darkKey), "<svg>dark</svg>");

    // Refresh lightKey so darkKey becomes the oldest entry before filling past the 64-entry bound.
    cacheMermaidSvg(lightKey, "<svg>light</svg>");
    for (let i = 0; i < 63; i += 1) {
      cacheMermaidSvg(mermaidSvgCacheKey(false, `graph TD\nN${i}-->M${i}`), `<svg>${i}</svg>`);
    }
    assert.equal(getCachedMermaidSvg(darkKey), undefined);
    assert.equal(getCachedMermaidSvg(lightKey), "<svg>light</svg>");
  } finally {
    clearMermaidSvgCache();
  }
});

test("renderMermaidSvg deduplicates in-flight renders for the same theme + source", async () => {
  clearMermaidSvgCache();
  try {
    let releaseRender;
    const renderGate = new Promise((resolve) => {
      releaseRender = resolve;
    });
    let renderCalls = 0;
    const stub = async () => ({
      initialize() {},
      async parse() {
        return true;
      },
      async render() {
        renderCalls += 1;
        await renderGate;
        return { svg: "<svg>once</svg>" };
      },
    });

    // A remount arriving before the first render resolves joins the existing promise.
    const first = renderMermaidSvg(mermaidSrc, false, stub);
    const second = renderMermaidSvg(mermaidSrc, false, stub);
    assert.equal(first, second);

    releaseRender();
    const [svg1, svg2] = await Promise.all([first, second]);
    assert.equal(svg1, "<svg>once</svg>");
    assert.equal(svg2, "<svg>once</svg>");
    assert.equal(renderCalls, 1);
    assert.equal(getCachedMermaidSvg(mermaidSvgCacheKey(false, mermaidSrc)), "<svg>once</svg>");
  } finally {
    clearMermaidSvgCache();
  }
});

test("renderMermaidSvg serializes theme initialization so concurrent theme switches cannot poison the cache", async () => {
  clearMermaidSvgCache();
  try {
    let releaseLightParse;
    const lightParseGate = new Promise((resolve) => {
      releaseLightParse = resolve;
    });
    let activeTheme = "unset";
    let parseCount = 0;

    const stub = async () => ({
      initialize(config) {
        activeTheme = config.theme;
      },
      async parse() {
        parseCount += 1;
        if (parseCount === 1) await lightParseGate;
        return true;
      },
      async render() {
        return { svg: `<svg data-theme="${activeTheme}"></svg>` };
      },
    });

    const lightPromise = renderMermaidSvg(mermaidSrc, false, stub);
    const darkPromise = renderMermaidSvg(mermaidSrc, true, stub);

    // Give the event loop a turn so both calls have entered the queue before releasing light's parse.
    await Promise.resolve();
    releaseLightParse();

    const [lightSvg, darkSvg] = await Promise.all([lightPromise, darkPromise]);
    assert.equal(lightSvg, '<svg data-theme="default"></svg>');
    assert.equal(darkSvg, '<svg data-theme="dark"></svg>');
    assert.equal(getCachedMermaidSvg(mermaidSvgCacheKey(false, mermaidSrc)), '<svg data-theme="default"></svg>');
    assert.equal(getCachedMermaidSvg(mermaidSvgCacheKey(true, mermaidSrc)), '<svg data-theme="dark"></svg>');
  } finally {
    clearMermaidSvgCache();
  }
});

test("renderMermaidSvg does not cache failures and keeps the queue usable afterwards", async () => {
  clearMermaidSvgCache();
  try {
    const failing = async () => ({
      initialize() {},
      async parse() {
        return false;
      },
      async render() {
        return { svg: "<svg/>" };
      },
    });
    const succeeding = async () => ({
      initialize() {},
      async parse() {
        return true;
      },
      async render() {
        return { svg: "<svg>recovered</svg>" };
      },
    });

    await assert.rejects(() => renderMermaidSvg("bad", false, failing), /Invalid Mermaid diagram/);
    assert.equal(getCachedMermaidSvg(mermaidSvgCacheKey(false, "bad")), undefined);

    const svg = await renderMermaidSvg(mermaidSrc, false, succeeding);
    assert.equal(svg, "<svg>recovered</svg>");
  } finally {
    clearMermaidSvgCache();
  }
});

test("MermaidBlock handles Chinese characters in diagram", () => {
  const chineseMermaid = `sequenceDiagram
    participant PC as PC客户端
    PC->>SV: 请求登录`;

  const html = renderMermaid({ code: chineseMermaid, defaultPreview: true });

  assert.doesNotMatch(html, /mermaid-block-error/);
  assert.match(html, /mermaid-block/);
});

test("downloadMermaidSvg downloads XML-serialized SVG and releases its URL", async () => {
  const originalDocument = globalThis.document;
  const originalXMLSerializer = globalThis.XMLSerializer;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const svgElement = { nodeName: "svg" };
  const serializedSvg = '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">first<br />second</div></foreignObject></svg>';
  const link = { href: "", download: "", clicked: false, click() { this.clicked = true; } };
  let downloadedBlob;
  globalThis.document = { createElement: () => link };
  globalThis.XMLSerializer = class {
    serializeToString(element) {
      assert.equal(element, svgElement);
      return serializedSvg;
    }
  };
  URL.createObjectURL = (blob) => {
    assert.equal(blob.type, "image/svg+xml;charset=utf-8");
    downloadedBlob = blob;
    return "blob:mermaid";
  };
  let revoked = null;
  URL.revokeObjectURL = (url) => { revoked = url; };

  try {
    downloadMermaidSvg(svgElement);
    assert.equal(await downloadedBlob.text(), serializedSvg);
    assert.equal(link.href, "blob:mermaid");
    assert.equal(link.download, "mermaid-diagram.svg");
    assert.equal(link.clicked, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(revoked, "blob:mermaid");
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalXMLSerializer === undefined) delete globalThis.XMLSerializer;
    else globalThis.XMLSerializer = originalXMLSerializer;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});
