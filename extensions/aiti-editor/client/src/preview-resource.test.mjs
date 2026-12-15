/**
 * preview-resource.ts tests + markdown iframe resolver parity.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/client/src/preview-resource.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

const {
  slashes, samePath, relWithin, namespaceRootOf, docDirRel, entryRel, encodeRelPath,
  previewBasePath, previewDocBase, absPreviewBase, normalizeRel,
  resolvePreviewRef, resolvePreviewPath, rewriteSrcset, rewriteCssUrls, rewriteElementUrls, blockMediaUrls,
} = await import("./preview-resource.ts");
const { markdownPreviewHtml } = await import("./markdown.ts");
const { makeDoc } = await import("./mini-dom.mjs");

const BASE = "http://h/dev/api/extensions/aiti-editor/preview/tk/";
const NS = { base: BASE, docDir: "docs/sub" };

// ── path helpers ──

test("slashes/relWithin：POSIX 与 Windows 分隔符统一，大小写不敏感", () => {
  assert.equal(slashes("D:\\work\\\\a\\b"), "D:/work/a/b");
  assert.equal(relWithin("/proj/docs/a.md", "/proj"), "docs/a.md");
  assert.equal(relWithin("D:\\Work\\Docs\\A.MD", "d:/work"), "Docs/A.MD");
  assert.equal(relWithin("/proj/docs/a.md", "/proj/"), "docs/a.md");
  assert.equal(relWithin("/other/a.md", "/proj"), "");
  assert.equal(samePath("/proj/", "/PROJ"), true);
});

test("namespaceRootOf/docDirRel/entryRel：只有文件在 cwd 内才启用根命名空间", () => {
  assert.equal(namespaceRootOf("/proj/docs/sub/a.md", "/proj"), "/proj");
  assert.equal(namespaceRootOf("/proj/docs/sub/a.md", "/proj/"), "/proj");
  assert.equal(namespaceRootOf("/elsewhere/a.md", "/proj"), "");
  assert.equal(namespaceRootOf("/proj/a.md", ""), "");
  assert.equal(docDirRel("/proj/docs/sub/a.md", "/proj"), "docs/sub");
  assert.equal(docDirRel("/proj/a.md", "/proj"), "");
  assert.equal(docDirRel("/elsewhere/a.md", "/proj"), "");
  assert.equal(entryRel("/proj/docs/sub/a.md", "/proj"), "docs/sub/a.md");
  assert.equal(entryRel("/proj/a.md", "/proj"), "a.md");
  assert.equal(entryRel("/elsewhere/a.md", "/proj"), "");
});

test("encodeRelPath：逐段解码一次再编码（字面 % 与已编码形态都能往返）", () => {
  assert.equal(encodeRelPath("docs/sub/a b.png"), "docs/sub/a%20b.png");
  assert.equal(encodeRelPath("docs/100%25.png"), "docs/100%25.png");
  assert.equal(encodeRelPath("docs/100%.png"), "docs/100%25.png");
});

test("previewBasePath/previewDocBase/absPreviewBase", () => {
  assert.equal(previewBasePath("/api/extensions/aiti-editor", "tk"), "/api/extensions/aiti-editor/preview/tk/");
  assert.equal(previewBasePath("/api/extensions/aiti-editor/", "tk"), "/api/extensions/aiti-editor/preview/tk/");
  assert.equal(previewBasePath("/api/extensions/aiti-editor", ""), "");
  assert.equal(previewDocBase("/p/tk/", "docs/sub"), "/p/tk/docs/sub/");
  assert.equal(previewDocBase("/p/tk/", ""), "/p/tk/");
  assert.equal(previewDocBase("/p/tk", "a b"), "/p/tk/a%20b/");
  assert.equal(absPreviewBase("/p/tk/", "http://h/dev/"), "http://h/p/tk/");
  assert.equal(absPreviewBase("http://h/x/", "http://other/"), "http://h/x/");
  assert.equal(absPreviewBase("", "http://h/"), "");
  assert.equal(absPreviewBase("/p/", ""), "");
});

test("normalizeRel：. 与空段折叠，.. 越过根返回 null", () => {
  assert.equal(normalizeRel("a/./b//c"), "a/b/c");
  assert.equal(normalizeRel("a/b/../c"), "a/c");
  assert.equal(normalizeRel("a/../../c"), null);
  assert.equal(normalizeRel("../a"), null);
});

// ── URL resolution ──

test("resolvePreviewRef：相对、./、/ 开头都按文档目录；.. 最多退到命名空间根", () => {
  const base = BASE + "docs/sub/";
  for (const ref of ["img/a.png", "./img/a.png", "/img/a.png"]) {
    assert.equal(resolvePreviewRef(ref, NS), base + "img/a.png", ref);
  }
  assert.equal(resolvePreviewRef("../x.png", NS), BASE + "docs/x.png");
  assert.equal(resolvePreviewRef("../../x.png", NS), BASE + "x.png");
  assert.equal(resolvePreviewRef("../../../x.png", NS), "", "越过命名空间根不解析");
  assert.equal(resolvePreviewRef("a/../../x.png", NS), BASE + "docs/x.png", "仍在根内");
});

test("resolvePreviewRef：外链/锚点/data/协议相对/app 路径保持原样（返回空）", () => {
  for (const ref of ["#a", "https://x/y.png", "http://x/y.png", "data:image/png;base64,AAAA",
    "blob:http://h/x", "mailto:a@b.c", "//cdn/x.png", "/api/extensions/x", "/_next/static/x.js", ""]) {
    assert.equal(resolvePreviewRef(ref, NS), "", ref);
  }
});

test("resolvePreviewRef：query/hash 保留，百分号编码逐段规范化", () => {
  assert.equal(resolvePreviewRef("img/a.png?x=1#y", NS), BASE + "docs/sub/img/a.png?x=1#y");
  assert.equal(resolvePreviewRef("img/100%25.png", NS), BASE + "docs/sub/img/100%25.png");
  assert.equal(resolvePreviewRef("img/100%.png", NS), BASE + "docs/sub/img/100%25.png");
  assert.equal(resolvePreviewRef("img\\a.png", NS), BASE + "docs/sub/img/a.png");
  assert.equal(resolvePreviewRef("?only-query", NS), "");
});

test("resolvePreviewPath：链接改道到绝对路径；越界/协议/绝对路径返回空", () => {
  assert.equal(resolvePreviewPath("../img/x.png", NS, "/proj"), "/proj/docs/img/x.png");
  assert.equal(resolvePreviewPath("/img/x.png", NS, "/proj"), "/proj/docs/sub/img/x.png");
  assert.equal(resolvePreviewPath("../../../x.png", NS, "/proj"), "");
  assert.equal(resolvePreviewPath("https://x/y", NS, "/proj"), "");
  assert.equal(resolvePreviewPath("#a", NS, "/proj"), "");
  assert.equal(resolvePreviewPath("a.md", NS, ""), "");
  assert.equal(resolvePreviewPath("a.md", NS, "D:\\work"), "D:\\work\\docs\\sub\\a.md");
});

// ── srcset / CSS / DOM ──

test("rewriteSrcset：逐候选改写，描述符保留，data: 整体跳过", () => {
  assert.equal(rewriteSrcset("a.png 1x, b.png 2x", NS), BASE + "docs/sub/a.png 1x, " + BASE + "docs/sub/b.png 2x");
  assert.equal(rewriteSrcset("https://x/a.png 1x", NS), "https://x/a.png 1x");
  const data = "data:image/png;base64,AAAA 1x";
  assert.equal(rewriteSrcset(data, NS), data);
});

test("rewriteCssUrls：url(...) 内的相对/根路径改写，外链保持", () => {
  const css = "a{background:url(/bg.png)}b{background:url('../x.png')}c{background:url(https://x/y.png)}";
  assert.equal(rewriteCssUrls(css, NS),
    "a{background:url(" + BASE + "docs/sub/bg.png)}b{background:url(" + BASE + "docs/x.png)}c{background:url(https://x/y.png)}");
});

test("rewriteElementUrls：img/src/srcset、a/href、style 与 style 标签一次遍历", () => {
  const doc = makeDoc({});
  const p = doc.createElement("p");
  p.innerHTML = '<img src="a.png" srcset="a.png 1x, b.png 2x"><a href="/x.md">x</a>'
    + '<div style="background:url(/bg.png)"></div><style>i{background:url(../i.png)}</style>';
  rewriteElementUrls(p, NS);
  const img = p.children[0], a = p.children[1], div = p.children[2], style = p.children[3];
  assert.equal(img.getAttribute("src"), BASE + "docs/sub/a.png");
  assert.equal(img.getAttribute("srcset"), BASE + "docs/sub/a.png 1x, " + BASE + "docs/sub/b.png 2x");
  assert.equal(a.getAttribute("href"), BASE + "docs/sub/x.md");
  assert.equal(a.getAttribute("data-aiti-ref"), "/x.md");
  assert.equal(div.getAttribute("style"), "background:url(" + BASE + "docs/sub/bg.png)");
  assert.equal(style.textContent, "i{background:url(" + BASE + "docs/i.png)}");
});

// ── markdown iframe parity + behaviour ──

const CONTENT = "# t\n";
const MD_HTML = () => '<p><img src="img/a.png" alt="A"><a href="../other.md">o</a></p>';

function runMdScript(extra = {}, fetchImpl) {
  const html = markdownPreviewHtml(CONTENT, false, undefined, false, undefined, NS);
  const messages = [];
  const win = {
    innerHeight: 800, parent: { postMessage: (m) => messages.push(m) }, scrollTo() {},
    addEventListener() {}, getSelection: () => null, fetch: fetchImpl,
  };
  const doc = makeDoc(win);
  win.document = doc;
  const content = doc.createElement("div"); content.id = "content";
  const toc = doc.createElement("div"); toc.id = "tocHost";
  doc.body.appendChild(content); doc.body.appendChild(toc);
  const marked = {
    parse: () => MD_HTML(),
    lexer: () => [{ type: "paragraph", raw: CONTENT + "\n" }],
  };
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], { marked, document: doc, window: win, ...(fetchImpl ? { fetch: fetchImpl } : {}), ...extra });
  return { html, doc, win, content, messages };
}

test("markdown 预览：注入文档目录 base", () => {
  const { html } = runMdScript();
  assert.match(html, /<base href="http:\/\/h\/dev\/api\/extensions\/aiti-editor\/preview\/tk\/docs\/sub\/">/);
});

test("markdown 预览：iframe 解析器与 TS 解析器逐例一致（防两实现漂移）", () => {
  const { doc } = runMdScript();
  const refs = ["img/a.png", "./img/a.png", "/img/a.png", "../x.png", "../../x.png", "../../../x.png",
    "a/../../x.png", "img/a.png?x=1#y", "img/100%25.png", "img/100%.png", "img\\a.png",
    "#a", "https://x/y.png", "data:image/png;base64,AAAA", "//cdn/x", "/api/x", "/_next/x", ""];
  for (const ref of refs) {
    assert.equal(doc.__aitiPreview.url(ref), resolvePreviewRef(ref, NS), ref);
  }
});

test("markdown 预览：块内 URL 被改写，块签名在错误占位后仍稳定", () => {
  const { doc, content, messages } = runMdScript();
  const p = content.children[0];
  const img = p.children[0], a = p.children[1];
  assert.equal(img.getAttribute("src"), BASE + "docs/sub/img/a.png");
  assert.equal(a.getAttribute("href"), BASE + "docs/other.md");
  assert.equal(a.getAttribute("data-aiti-ref"), "../other.md");

  // Click on a local link → postMessage with the original reference (parent reroutes to dock).
  doc.fire("click", { target: a, preventDefault() { this.prevented = true; } });

  assert.equal(messages.length, 1);
  // vm-created objects have another realm's prototypes: compare fields, not deepEqual.
  assert.equal(messages[0].type, "aiti-editor-preview-open");
  assert.equal(messages[0].href, "../other.md");

  // Broken image → SVG placeholder, no retry.
  doc.fire("error", { target: img });
  assert.equal(img.getAttribute("data-aiti-broken"), "1");
  assert.match(img.getAttribute("src"), /^data:image\/svg\+xml;charset=utf-8,/);

  // The placeholder is live-DOM only: the pristine block signature is unchanged, so the
  // next incremental update is still a no-op.
  const r = doc.__aitiMd.apply(CONTENT, []);
  assert.equal(r.changed, false);
});

test("markdown 预览：无 preview 配置时不注入 base、不改写（旧行为）", () => {
  const html = markdownPreviewHtml(CONTENT, false);
  assert.doesNotMatch(html, /<base href=/);
  assert.doesNotMatch(html, /pvFixEl/);
});


test("markdown 预览：图片 403 过期票据 → 通知父页换票；其他错误不通知", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      status: 403,
      clone() { return this; },
      json: async () => ({ error: "ticket is invalid or expired" }),
    };
  };
  const { doc, content, messages } = runMdScript({}, fetchImpl);
  const img = content.children[0].children[0];
  doc.fire("error", { target: img });
  assert.equal(img.getAttribute("data-aiti-broken"), "1");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 1);
  const expired = messages.filter((m) => m.type === "aiti-editor-preview-ticket-expired");
  assert.equal(expired.length, 1);
});


test("blockMediaUrls：图片/媒体换占位并存原值；data URI 与普通链接不动", () => {
  const doc = makeDoc({});
  const p = doc.createElement("p");
  p.innerHTML = '<img src="a.png"><img src="data:image/png;base64,AAA">'
    + '<video poster="/p.png"></video><source srcset="a.png 1x, b.png 2x"><a href="x.md">x</a>';
  blockMediaUrls(p);
  const [img, dataImg] = p.children;
  const video = p.children[2], source = p.children[3], a = p.children[4];
  assert.match(img.getAttribute("src"), /^data:image\/svg\+xml/);
  assert.equal(img.getAttribute("data-aiti-blocked-src"), "a.png");
  assert.equal(img.getAttribute("data-aiti-blocked"), "1");
  assert.equal(dataImg.getAttribute("src"), "data:image/png;base64,AAA");
  assert.equal(dataImg.getAttribute("data-aiti-blocked"), null);
  assert.match(video.getAttribute("poster"), /^data:image\/svg\+xml/);
  assert.equal(video.getAttribute("data-aiti-blocked-poster"), "/p.png");
  assert.match(source.getAttribute("srcset"), /^data:image\/svg\+xml/);
  assert.equal(source.getAttribute("data-aiti-blocked-srcset"), "a.png 1x, b.png 2x");
  assert.equal(a.getAttribute("href"), "x.md");
  assert.equal(a.getAttribute("data-aiti-blocked"), null);
});
