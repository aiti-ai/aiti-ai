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
const { HostToastHost } = await jiti.import("./HostToastHost.tsx");
const { piWebToastService: svc, getToasts, dismissToast } = await jiti.import("../lib/pi-web-toast-store.ts");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const h = React.createElement;

/** The store is a module singleton; each test starts from an empty queue. */
function drain() {
  for (const toast of getToasts()) dismissToast(toast.id);
}

function render() {
  const html = renderToStaticMarkup(h(I18nProvider, null, h(HostToastHost)));
  return html.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

test("an empty queue renders nothing", () => {
  drain();
  assert.equal(render(), "");
});

test("a plain toast is one line with the legacy glyph and a labelled close", () => {
  drain();
  svc.show("hello", { ms: 0 });
  const html = render();
  assert.match(html, /^<div class="host-toast-stack"><div class="host-toast" role="status">/);
  assert.match(html, /<span class="host-toast-glyph" aria-hidden="true">ℹ<\/span><span class="host-toast-body">hello<\/span>/);
  assert.match(html, /<button type="button" aria-label="[^"]+" title="[^"]+" class="host-toast-close">✕<\/button>/);
  assert.doesNotMatch(html, /host-toast-structured/);
  drain();
});

test("a structured toast keeps its message, detail, note, tone icon and countdown", () => {
  drain();
  svc.show("Archived", { ms: 5000, tone: "success", detail: "Fix the flaky test", note: "2 skipped" });
  const html = render();
  assert.match(html, /class="host-toast host-toast-structured"/);
  assert.match(html, /class="host-toast-message" dir="auto" style="color:var\(--ok\)">Archived<\/span>/);
  assert.match(html, /<span class="host-toast-detail" dir="auto" title="Fix the flaky test">Fix the flaky test<\/span>/);
  assert.match(html, /<span class="host-toast-note" dir="auto">2 skipped<\/span>/);
  assert.match(html, /class="host-toast-progress" style="animation-duration:5000ms;color:var\(--ok\)"/);
  drain();
});

test("every tone renders its own icon and token color", () => {
  drain();
  const expected = {
    success: "--ok",
    error: "--danger",
    warn: "--warn",
    info: "--accent",
  };
  for (const [tone, token] of Object.entries(expected)) {
    svc.show(tone, { ms: 0, tone });
    const html = render();
    assert.match(html, new RegExp(`class="host-toast-icon" style="color:var\\(${token}\\)"`), `${tone} icon uses ${token}`);
    assert.match(html, /<svg[^>]*aria-hidden="true"/, `${tone} has an icon`);
    if (tone === "info") {
      // Info is the neutral notice: the status line keeps the card's text color.
      assert.match(html, /class="host-toast-message" dir="auto">info<\/span>/);
    } else {
      assert.match(html, new RegExp(`class="host-toast-message" dir="auto" style="color:var\\(${token}\\)">${tone}</span>`), `${tone} colors its status line`);
    }
    drain();
  }
  drain();
});

test("action buttons render in order before the close button", () => {
  drain();
  svc.show("Archived", {
    ms: 0,
    tone: "success",
    detail: "name",
    actions: [
      { id: "undo", label: "Undo", onClick() {} },
      { id: "view", label: "View", onClick() {} },
    ],
  });
  const html = render();
  assert.match(html, /<span class="host-toast-actions"><button type="button" class="host-toast-action">Undo<\/button><button type="button" class="host-toast-action">View<\/button><\/span><button type="button" aria-label="[^"]+" title="[^"]+" class="host-toast-close">✕<\/button>/);
  drain();
});

test("actions alone make a toast structured; ms 0 drops the countdown", () => {
  drain();
  svc.show("act", { ms: 0, actions: [{ id: "retry", label: "Retry", onClick() {} }] });
  const html = render();
  assert.match(html, /host-toast-structured/);
  assert.doesNotMatch(html, /host-toast-progress/);
  drain();
});

test("the toast stack sits below the top bar", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const rule = css.match(/(?:^|\n)\.host-toast-stack \{([^}]*)\}/)?.[1];
  assert.ok(rule, ".host-toast-stack rule not found");
  assert.match(rule, /top: calc\(env\(safe-area-inset-top, 0px\) \+ var\(--top-bar-height, 44px\) \+ 12px\);/);
});

test("concurrent toasts render top to bottom in queue order", () => {
  drain();
  svc.show("first", { ms: 0 });
  svc.show("second", { ms: 0, tone: "error" });
  const html = render();
  const first = html.indexOf("first");
  const second = html.indexOf("second");
  assert.ok(first >= 0 && second > first);
  assert.equal((html.match(/class="host-toast host-toast-structured"|class="host-toast"/g) ?? []).length, 2);
  drain();
});
