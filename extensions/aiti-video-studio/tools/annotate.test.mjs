import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAnnotate, mergeAnnotate, resolveAnnotateConfig, atToBox, rectToBox,
  estimateTextWidth, planAnnotateLayout, annotateMarkup, annotatePageHtml,
  ANNOTATE_FN, annotateCss, interpolateAnnotate,
} from "../runner/annotate.mjs";

test("array shorthand normalizes to numbered marks with level colors", () => {
  const r = normalizeAnnotate([
    { selector: "#a", label: "Alpha", level: "fail" },
    { selector: "#b" },
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.config.marks.length, 2);
  assert.deepEqual(r.config.marks.map((m) => m.n), [1, 2]);
  assert.equal(r.config.marks[0].color, "#ef4444");
  assert.equal(r.config.legend.enabled, true);
});

test("duplicate n is an error and the later mark is dropped", () => {
  const r = normalizeAnnotate({ marks: [{ n: 1, selector: "#a" }, { n: 1, selector: "#b" }] });
  assert.equal(r.ok, false);
  assert.equal(r.config.marks.length, 1);
  assert.ok(r.errors.some((e) => /duplicate n=1/.test(e)));
});

test("exactly one anchor is required", () => {
  assert.equal(normalizeAnnotate({ marks: [{ label: "x" }] }).ok, false);
  assert.equal(normalizeAnnotate({ marks: [{ selector: "#a", rect: { x: 0, y: 0, width: 1, height: 1 } }] }).ok, false);
});

test("rect and at anchors normalize; at is viewport-relative", () => {
  assert.deepEqual(rectToBox({ x: "10", y: 20, width: 100, height: "50" }), { x: 10, y: 20, width: 100, height: 50 });
  assert.equal(rectToBox({ x: 0, y: 0, width: 0, height: 10 }), null);
  assert.deepEqual(atToBox({ x: 0.5, y: 0.25 }, { width: 1000, height: 500 }), { x: 489, y: 114, width: 22, height: 22 });
  assert.deepEqual(atToBox({ px: 100, py: 80 }, { width: 1000, height: 500 }), { x: 89, y: 69, width: 22, height: 22 });
});

test("legend defaults off without labels and false disables it", () => {
  assert.equal(normalizeAnnotate({ marks: [{ selector: "#a" }] }).config.legend.enabled, false);
  assert.equal(normalizeAnnotate({ marks: [{ selector: "#a", label: "A" }], legend: false }).config.legend.enabled, false);
});

test("summary items are validated and kept", () => {
  const r = normalizeAnnotate({
    marks: [{ selector: "#a" }],
    summary: { title: "结论", items: [{ level: "fail", text: "bad" }, { text: "still bad" }] },
  });
  assert.equal(r.ok, true);
  assert.equal(r.config.summary.items.length, 2);
  assert.equal(r.config.summary.items[0].level, "fail");
  assert.equal(r.config.summary.items[1].level, "info");
  assert.equal(normalizeAnnotate({ marks: [{ selector: "#a" }], summary: { items: [{ text: "" }] } }).ok, false);
});

test("from merges a runtime value under the static config", () => {
  const runtime = { marks: [{ selector: "#ai", label: "AI" }], legend: { title: "AI" } };
  const merged = mergeAnnotate(runtime, { legend: { title: "Static" } });
  assert.equal(merged.marks.length, 1);
  assert.equal(merged.marks[0].selector, "#ai");
  assert.equal(merged.legend.title, "Static");
  const vars = { review: runtime };
  const resolved = resolveAnnotateConfig({ from: "var:review", legend: { title: "Static" } }, vars);
  assert.equal(resolved.marks.length, 1);
  assert.equal(resolveAnnotateConfig({ from: "var:missing" }, vars).from, "var:missing");
  const asString = resolveAnnotateConfig({ from: "var:review" }, { review: JSON.stringify(runtime) });
  assert.equal(asString.marks.length, 1, "JSON string values are parsed");
});

test("estimateTextWidth counts CJK wider than ASCII", () => {
  assert.ok(estimateTextWidth("保存入口", 14) > estimateTextWidth("save", 14));
});

test("layout clamps off-screen boxes and reports it", () => {
  const layout = planAnnotateLayout({
    marks: [{ n: 1, box: { x: -20, y: 10, width: 100, height: 40 }, pad: 0 }],
    viewport: { width: 640, height: 360 },
    style: { fontSize: 14 },
  });
  assert.equal(layout.marks.length, 1);
  assert.equal(layout.marks[0].box.x, 0);
  assert.ok(layout.warnings.some((w) => /partially outside/.test(w)));
  const gone = planAnnotateLayout({
    marks: [{ n: 1, box: { x: 700, y: 10, width: 100, height: 40 } }],
    viewport: { width: 640, height: 360 }, style: {},
  });
  assert.equal(gone.marks.length, 0);
  assert.ok(gone.warnings.some((w) => /outside/.test(w)));
});

test("label flips left when there is no room on the right", () => {
  const layout = planAnnotateLayout({
    marks: [{ n: 1, box: { x: 560, y: 120, width: 60, height: 40 }, label: "edge", color: "#ef4444" }],
    viewport: { width: 640, height: 360 },
    style: { fontSize: 14 },
  });
  assert.equal(layout.marks[0].label.side, "left");
  assert.ok(layout.marks[0].label.x >= 4);
});

test("overlapping marks produce a warning", () => {
  const layout = planAnnotateLayout({
    marks: [
      { n: 1, box: { x: 100, y: 100, width: 200, height: 100 }, color: "#ef4444" },
      { n: 2, box: { x: 120, y: 110, width: 200, height: 100 }, color: "#3b82f6" },
    ],
    viewport: { width: 800, height: 600 },
    style: {},
  });
  assert.ok(layout.warnings.some((w) => /overlap/.test(w)));
});

test("legend and summary are placed and stacked away from marks", () => {
  const layout = planAnnotateLayout({
    marks: [
      { n: 1, box: { x: 16, y: 16, width: 120, height: 40 }, label: "top-left", color: "#ef4444" },
      { n: 2, box: { x: 600, y: 16, width: 120, height: 40 }, label: "top-right", color: "#3b82f6" },
    ],
    viewport: { width: 800, height: 600 },
    legend: { enabled: true, title: "Legend", placement: "top-right" },
    summary: { enabled: true, title: "Summary", items: [{ level: "fail", text: "bad" }] },
    style: { fontSize: 14 },
  });
  assert.ok(layout.legend);
  assert.ok(layout.summary);
  assert.notEqual(layout.legend.placement, layout.summary.placement);
});

test("markup escapes user text", () => {
  const layout = planAnnotateLayout({
    marks: [{ n: 1, box: { x: 10, y: 10, width: 50, height: 30 }, label: "<b>x</b>", color: "#ef4444" }],
    viewport: { width: 400, height: 300 },
    legend: { enabled: true, title: "<i>t</i>" },
    style: {},
  });
  const html = annotateMarkup(layout, {});
  assert.ok(!html.includes("<b>x</b>"));
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
  assert.ok(html.includes("&lt;i&gt;t&lt;/i&gt;"));
});

test("desktop page is transparent and sized to the frame", () => {
  const layout = planAnnotateLayout({
    marks: [{ n: 1, box: { x: 10, y: 10, width: 50, height: 30 }, label: "A", color: "#ef4444" }],
    viewport: { width: 640, height: 360 }, style: {},
  });
  const html = annotatePageHtml({ layout, style: {}, width: 640, height: 360 });
  assert.ok(html.includes("width:640px;height:360px"));
  assert.ok(html.includes("background:transparent"));
  assert.ok(html.includes("vs-ann-box"));
});

test("ANNOTATE_FN injects the layer and clears it on timeout", async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.setContent("<html><body style='margin:0'><div id=x style='position:absolute;left:40px;top:50px;width:120px;height:60px'>X</div></body></html>");
    const layout = planAnnotateLayout({
      marks: [{ n: 1, box: { x: 40, y: 50, width: 120, height: 60 }, label: "Target", color: "#ef4444" }],
      viewport: { width: 640, height: 360 },
      legend: { enabled: true, title: "Legend" },
      style: {},
    });
    await page.evaluate(ANNOTATE_FN, {
      html: annotateMarkup(layout, {}), css: annotateCss({}),
      ms: 400, scrollX: 0, scrollY: 0, fadeMs: 100,
    });
    assert.equal(await page.locator("[data-demo-annotate] .vs-ann-box").count(), 1);
    assert.equal(await page.locator("[data-demo-annotate] .vs-ann-badge").innerText(), "1");
    assert.equal(await page.locator("[data-demo-annotate] .vs-ann-card").count(), 1);
    await page.waitForTimeout(700);
    assert.equal(await page.locator("[data-demo-annotate]").count(), 0);
    assert.equal(await page.locator("style[data-demo-annotate-style]").count(), 0);
  } finally { await browser.close(); }
});

test("surface accepts auto/burn/widget and rejects unknown values", () => {
  const ok = normalizeAnnotate({ marks: [{ selector: "#a" }], surface: "widget" });
  assert.equal(ok.ok, true);
  assert.equal(ok.config.surface, "widget");
  assert.equal(normalizeAnnotate({ marks: [{ selector: "#a" }] }).config.surface, "auto");
  const bad = normalizeAnnotate({ marks: [{ selector: "#a" }], surface: "window" });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /surface/.test(e)));
});

test("caption server serves run-local pages and rejects traversal", async () => {
  const { startCaptionServer } = await import("../runner/caption-server.mjs");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "vs-ann-srv-"));
  const srv = await startCaptionServer(dir, { projectDir: dir });
  try {
    writeFileSync(join(dir, "annotate-widget-0.html"), "<html><body>ANN</body></html>");
    const ok = await fetch(`http://127.0.0.1:${srv.port}/run/annotate-widget-0.html`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /ANN/);
    const bad = await fetch(`http://127.0.0.1:${srv.port}/run/%2e%2e/secret.txt`);
    assert.equal(bad.status, 404);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interpolateAnnotate resolves legend/summary templates but leaves marks alone", () => {
  const out = interpolateAnnotate({
    marks: [{ selector: "{{vars.sel}}", label: "{{vars.label}}" }],
    legend: { title: "L {{vars.n}}" },
    summary: { title: "S {{vars.n}}", items: [{ level: "fail", text: "item {{vars.n}}" }] },
  }, (tpl) => tpl.replace(/\{\{vars\.(\w+)\}\}/g, (_m, k) => ({ sel: "#s", label: "L", n: "7" })[k] ?? ""));
  assert.equal(out.legend.title, "L 7");
  assert.equal(out.summary.title, "S 7");
  assert.equal(out.summary.items[0].text, "item 7");
  assert.equal(out.marks[0].selector, "{{vars.sel}}", "marks resolve through their own anchor path");
});

test("unknown top-level annotate fields are reported", () => {
  const r = normalizeAnnotate({ marks: [{ selector: "#a" }], mark: [] });
  assert.ok(r.warnings.some((w) => /mark: unknown field/.test(w)));
});
