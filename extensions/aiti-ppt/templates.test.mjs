/**
 * aiti-ppt template catalog: toolkit module + server API endpoints.
 * Uses a temporary local catalog so no network access is needed.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { withDeckHeader } from "./deck-index.ts";

const TMP = mkdtempSync(path.join(tmpdir(), "aiti-ppt-tpl-test-"));
const CATALOG = path.join(TMP, "catalog");
const WORK = path.join(TMP, "workspace");
const CACHE = path.join(TMP, "cache");
mkdirSync(CATALOG, { recursive: true });
mkdirSync(WORK, { recursive: true });

const HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>.slide{width:1920px;height:1080px;position:relative;overflow:hidden}</style></head><body><section class="slide" data-layout="cover" data-pptx-notes="note"><h1>中文模板占位</h1></section></body></html>\n`;
const HTML_EN = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>.slide{width:1920px;height:1080px;position:relative;overflow:hidden}</style></head><body><section class="slide" data-layout="cover" data-pptx-notes="note"><h1>English template placeholder</h1></section></body></html>\n`;
const DESIGN = "# Fixture Template\n\n## 颜色角色\n\n- accent #123456\n\n## 来源与许可\n\n- MIT\n";
const DESIGN_EN = "# Fixture Template\n\n## Color roles\n\n- accent #123456\n\n## Source and license\n\n- MIT\n";
const PREVIEW = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PREVIEW_EN = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
const sha = (v) => createHash("sha256").update(v).digest("hex");

function writeFixtureCatalog(root, { tamperHtml = false } = {}) {
  const dir = path.join(root, "fixture-theme");
  mkdirSync(dir, { recursive: true });
  const html = HTML + (tamperHtml ? "<!-- tampered -->" : "");
  const meta = {
    id: "fixture-theme", name: "测试模板", nameEn: "Fixture Theme", description: "fixture", descriptionEn: "fixture en",
    tags: ["测试", "浅色"], tagsEn: ["Test", "Light"], scheme: "light",
    palette: { bg: "#ffffff", surface: "#f5f5f5", ink: "#111111", muted: "#666666", accent: "#123456", accent2: "#654321", line: "#dddddd" },
    slideCount: 1, layouts: ["cover"], preview: "fixture-theme/preview.png", previewEn: "fixture-theme/preview.en.png",
    html: "fixture-theme/template.ppt.html", htmlEn: "fixture-theme/template.en.ppt.html",
    design: "fixture-theme/design.md", designEn: "fixture-theme/design.en.md",
    source: { repo: "https://example.test/fixture", license: "MIT", commit: "abc123", upstreamPath: "x", modified: true },
    sha256: { html: sha(HTML), htmlEn: sha(HTML_EN), design: sha(DESIGN), designEn: sha(DESIGN_EN), preview: sha(PREVIEW), previewEn: sha(PREVIEW_EN) },
  };
  writeFileSync(path.join(dir, "template.ppt.html"), html);
  writeFileSync(path.join(dir, "template.en.ppt.html"), HTML_EN);
  writeFileSync(path.join(dir, "design.md"), DESIGN);
  writeFileSync(path.join(dir, "design.en.md"), DESIGN_EN);
  writeFileSync(path.join(dir, "preview.png"), PREVIEW);
  writeFileSync(path.join(dir, "preview.en.png"), PREVIEW_EN);
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  const catalog = { schema_version: 1, generated_at: "2026-12-29T00:00:00.000Z", base_path: "/ppt-templates/", template_count: 1, templates: [meta] };
  writeFileSync(path.join(root, "index.json"), JSON.stringify(catalog, null, 2));
  return { dir, meta };
}

writeFixtureCatalog(CATALOG);
process.env.AITI_PPT_TEMPLATES_DIR = CATALOG;
process.env.AITI_PPT_TEMPLATES_CACHE = CACHE;

const mod = await import("../../skills/ppt-deck/scripts/templates.mjs");
const ext = (await import("./index.ts")).default;

test("templates.mjs: local catalog list/get/preview", async () => {
  const { catalog, source } = await mod.readCatalog();
  assert.equal(source, "dir");
  assert.equal(catalog.templates.length, 1);
  const tpl = await mod.getTemplate("fixture-theme");
  assert.equal(tpl.source, "dir");
  assert.equal(tpl.html, HTML);
  assert.match(tpl.design, /Fixture Template/);
  const out = path.join(TMP, "out.ppt.html");
  const designOut = path.join(TMP, "out.design.md");
  const written = mod.writeTemplate(tpl, { out, designOut });
  assert.equal(written.html, out);
  assert.equal(readFileSync(out, "utf8"), withDeckHeader(HTML));
  assert.equal(readFileSync(designOut, "utf8"), DESIGN);
  const prev = await mod.getPreview("fixture-theme");
  assert.equal(prev.bytes.length, PREVIEW.length);
  const en = await mod.getTemplate("fixture-theme", { lang: "en" });
  assert.equal(en.lang, "en");
  assert.equal(en.html, HTML_EN);
  assert.match(en.design, /Color roles/);
  assert.ok(en.htmlPath.endsWith("template.en.ppt.html"));
  const prevEn = await mod.getPreview("fixture-theme", { lang: "en" });
  assert.equal(prevEn.bytes[prevEn.bytes.length - 1], 1);
});

test("templates.mjs: rejects invalid ids / path escapes", async () => {
  await assert.rejects(() => mod.getTemplate("../etc/passwd"), /invalid template id/);
  await assert.rejects(() => mod.getTemplate("unknown-theme"), /template not found/);
});

test("templates.mjs: remote catalog fetch + cache + checksum validation + stale fallback", async () => {
  const serverRoot = path.join(TMP, "server-root");
  const { meta } = writeFixtureCatalog(serverRoot);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const rel = decodeURIComponent(req.url.replace(/^\/+/, ""));
    if (rel === "ppt-templates/index.json") {
      const catalog = JSON.parse(readFileSync(path.join(serverRoot, "index.json"), "utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(catalog));
      return;
    }
    if (rel === "ppt-templates/bad/index.json") { res.writeHead(404).end("no"); return; }
    const sub = rel.replace(/^ppt-templates\//, "");
    const file = path.join(serverRoot, sub);
    if (!existsSync(file)) { res.writeHead(404).end("missing"); return; }
    res.writeHead(200);
    res.end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/ppt-templates`;
  const savedDir = process.env.AITI_PPT_TEMPLATES_DIR;
  const savedBase = process.env.AITI_PPT_TEMPLATES_BASE;
  const cacheDir = path.join(TMP, "remote-cache");
  delete process.env.AITI_PPT_TEMPLATES_DIR;
  process.env.AITI_PPT_TEMPLATES_BASE = base;
  try {
    const r1 = await mod.readCatalog({ cacheDir });
    assert.equal(r1.source, "remote");
    const tpl = await mod.getTemplate("fixture-theme", { cacheDir });
    assert.equal(tpl.source, "remote");
    assert.equal(tpl.html, HTML);
    const tpl2 = await mod.getTemplate("fixture-theme", { cacheDir });
    assert.equal(tpl2.source, "cache");
    const preview = await mod.getPreview("fixture-theme", { cacheDir });
    assert.equal(preview.bytes.length, PREVIEW.length);
    const en = await mod.getTemplate("fixture-theme", { cacheDir, lang: "en" });
    assert.equal(en.html, HTML_EN);
    assert.equal(en.source, "remote");
    const previewEn = await mod.getPreview("fixture-theme", { cacheDir, lang: "en" });
    assert.equal(previewEn.bytes[previewEn.bytes.length - 1], 1);

    // Corrupt expected hash on the server -> checksum mismatch, no cache write.
    const serverMetaPath = path.join(serverRoot, "index.json");
    const idx = JSON.parse(readFileSync(serverMetaPath, "utf8"));
    idx.templates[0].sha256.html = "0".repeat(64);
    writeFileSync(serverMetaPath, JSON.stringify(idx));
    const freshCache = path.join(TMP, "remote-cache2");
    await assert.rejects(() => mod.getTemplate("fixture-theme", { cacheDir: freshCache, refresh: true }), /checksum mismatch/);

    // Server gone -> stale cache fallback still serves the catalog.
    idx.templates[0].sha256.html = meta.sha256.html;
    writeFileSync(serverMetaPath, JSON.stringify(idx));
    await new Promise((resolve) => server.close(resolve));
    const stale = await mod.readCatalog({ cacheDir, refresh: true });
    assert.equal(stale.source, "stale-cache");
    assert.equal(stale.catalog.templates[0].id, "fixture-theme");
    assert.ok(requests.length > 0);
  } finally {
    server.close();
    if (savedDir === undefined) delete process.env.AITI_PPT_TEMPLATES_DIR; else process.env.AITI_PPT_TEMPLATES_DIR = savedDir;
    if (savedBase === undefined) delete process.env.AITI_PPT_TEMPLATES_BASE; else process.env.AITI_PPT_TEMPLATES_BASE = savedBase;
  }
});

function apiCtx(pathParts, { search = "", cacheDir = CACHE } = {}) {
  return { path: pathParts, searchParams: new URLSearchParams(search), cacheDir, stateDir: cacheDir, configDir: cacheDir };
}

test("extension API: GET /templates and /templates/:id/preview", async () => {
  const r = await ext.server.api(new Request("http://127.0.0.1/api/extensions/aiti-ppt/templates"), apiCtx(["templates"]));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.source, "dir");
  assert.equal(body.template_count, 1);
  assert.equal(body.templates[0].id, "fixture-theme");
  assert.equal(body.templates[0].descriptionEn, "fixture en");
  assert.deepEqual(body.templates[0].tagsEn, ["Test", "Light"]);

  const p = await ext.server.api(new Request("http://127.0.0.1/api/extensions/aiti-ppt/templates/fixture-theme/preview"), apiCtx(["templates", "fixture-theme", "preview"]));
  assert.equal(p.status, 200);
  assert.equal(p.headers.get("content-type"), "image/png");
  const bytes = Buffer.from(await p.arrayBuffer());
  assert.equal(bytes.length, PREVIEW.length);

  const pEn = await ext.server.api(new Request("http://127.0.0.1/api/extensions/aiti-ppt/templates/fixture-theme/preview?lang=en"), apiCtx(["templates", "fixture-theme", "preview"], { search: "lang=en" }));
  assert.equal(pEn.status, 200);
  const bytesEn = Buffer.from(await pEn.arrayBuffer());
  assert.equal(bytesEn[bytesEn.length - 1], 1);

  const bad = await ext.server.api(new Request("http://127.0.0.1/api/extensions/aiti-ppt/templates/..%2Fevil/preview"), apiCtx(["templates", "../evil", "preview"]));
  assert.equal(bad.status, 400);
});

test("extension API: POST /templates/create materializes a project with collision suffix", async () => {
  const makeReq = (body) => new Request("http://127.0.0.1/api/extensions/aiti-ppt/templates/create", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const r = await ext.server.api(makeReq({ templateId: "fixture-theme", cwd: WORK, name: "我的演示" }), apiCtx(["templates", "create"]));
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.ok, true);
  assert.equal(path.basename(d.path), "我的演示.ppt.html");
  assert.equal(readFileSync(d.path, "utf8"), withDeckHeader(HTML));
  assert.ok(d.designPath.endsWith(path.join("fixture-theme", "design.md")));
  assert.ok(existsSync(d.designPath));

  const r2 = await ext.server.api(makeReq({ templateId: "fixture-theme", cwd: WORK, name: "我的演示" }), apiCtx(["templates", "create"]));
  const d2 = await r2.json();
  assert.equal(d2.ok, true);
  assert.notEqual(d2.path, d.path);
  assert.match(path.basename(d2.path), /^我的演示-\d+\.ppt\.html$/);

  const rEn = await ext.server.api(makeReq({ templateId: "fixture-theme", cwd: WORK, name: "English Deck", lang: "en" }), apiCtx(["templates", "create"]));
  const dEn = await rEn.json();
  assert.equal(dEn.ok, true);
  assert.equal(dEn.lang, "en");
  assert.equal(dEn.path, path.join(WORK, "English-Deck.ppt.html"));
  assert.equal(readFileSync(dEn.path, "utf8"), withDeckHeader(HTML_EN));
  assert.ok(dEn.designPath.endsWith(path.join("fixture-theme", "design.en.md")));

  const missing = await ext.server.api(makeReq({ templateId: "fixture-theme", cwd: path.join(TMP, "nope") }), apiCtx(["templates", "create"]));
  assert.equal(missing.status, 400);
  const badId = await ext.server.api(makeReq({ templateId: "../evil", cwd: WORK }), apiCtx(["templates", "create"]));
  assert.equal(badId.status, 400);
});

test.after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
