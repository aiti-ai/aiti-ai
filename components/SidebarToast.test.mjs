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
const { SidebarToast } = await jiti.import("./SidebarToast.tsx");
const source = await readFile(new URL("./SidebarToast.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/sidebar-menu.css", import.meta.url), "utf8");

const h = React.createElement;

function decode(html) {
  return html.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`));
  assert.ok(match, `${selector} rule not found`);
  return match[1];
}

function render(toast) {
  return decode(renderToStaticMarkup(h(SidebarToast, { toast, onDismiss() {}, dismissLabel: "Dismiss" })));
}

test("an empty toast keeps its live region on the page", () => {
  assert.equal(render(null), '<div class="sidebar-toast-region" role="status" aria-live="polite"></div>');
});

test("a toast shows its status line, its actions and a labelled dismiss button", () => {
  const html = render({
    id: 3,
    message: "Archived",
    actions: [
      { id: "undo", label: "Undo", onClick() {} },
      { id: "view", label: "View", onClick() {} },
    ],
  });
  assert.match(html, /^<div class="sidebar-toast-region" role="status" aria-live="polite"><div class="sidebar-toast is-info">/);
  assert.match(html, /<span class="sidebar-toast-tone"[^>]*><svg[^>]*aria-hidden="true"/);
  assert.match(html, /<span class="sidebar-toast-message" dir="auto" title="Archived">Archived<\/span>/);
  assert.match(html, /<button type="button" class="sidebar-toast-action">Undo<\/button><button type="button" class="sidebar-toast-action">View<\/button>/);
  assert.match(html, /<button type="button" class="sidebar-toast-dismiss" aria-label="Dismiss" title="Dismiss"><svg[^>]*aria-hidden="true"/);
});

test("the session name takes its own line under the status", () => {
  const html = render({ id: 4, message: "Archived", detail: "Fix the flaky test", tone: "success", actions: [] });
  assert.match(html, /class="sidebar-toast is-success"/);
  assert.match(html, /<span class="sidebar-toast-message" dir="auto" title="Archived">Archived<\/span><span class="sidebar-toast-detail has-tail" title="Fix the flaky test"><span class="sidebar-toast-detail-name" dir="auto">Fix the flaky test<\/span><\/span>/);
});

test("a tail stays in view after the detail, which alone is cut", () => {
  const html = render({ id: 5, message: "Forked", detail: "PR#1030 状态栏命令按钮", tail: " · 3f9a", actions: [] });
  assert.match(html, /<span class="sidebar-toast-detail has-tail" title="PR#1030 状态栏命令按钮 · 3f9a"><span class="sidebar-toast-detail-name" dir="auto">PR#1030 状态栏命令按钮<\/span><span class="sidebar-toast-detail-tail"> · 3f9a<\/span><\/span>/);
  assert.match(cssRule(".sidebar-toast-detail"), /display: flex;\s*min-width: 0;/);
  assert.match(cssRule(".sidebar-toast-detail-name"), /min-width: 0;\s*overflow: hidden;\s*text-overflow: ellipsis;/);
  assert.match(cssRule(".sidebar-toast-detail-tail"), /flex: none;\s*white-space: pre;/, "never shrinks; keeps its leading space");
  // Without one, the body is the status line alone.
  assert.doesNotMatch(render({ id: 6, message: "Forked", actions: [] }), /sidebar-toast-detail/);
});

test("tones: success greens the card, error reds it, info stays neutral", () => {
  assert.match(cssRule(".sidebar-toast.is-success"), /color: var\(--ok/);
  assert.match(cssRule(".sidebar-toast.is-error"), /color: var\(--danger/);
  assert.match(cssRule(".sidebar-toast.is-info .sidebar-toast-tone"), /color: var\(--text-dim\)/);
});

test("durations: a notice lingers 15s, an error 20s", () => {
  assert.match(source, /const DEFAULT_TOAST_DURATION_MS = 15_000;/);
  assert.match(source, /const ERROR_TOAST_DURATION_MS = 20_000;/);
  assert.match(source, /durationMs \?\? \(toast\?\.tone === "error" \? ERROR_TOAST_DURATION_MS : DEFAULT_TOAST_DURATION_MS\)/);
});

test("each toast id is its own element, so its timer and entrance run once", () => {
  assert.match(source, /<SidebarToastCard\s+key=\{toast\.id\}/);
  // The timer pauses while hovered (by a mouse) or focused, and reads onDismiss from a ref,
  // so a parent re-render with a new callback does not restart it.
  assert.match(source, /const paused = hovered \|\| focused;/);
  assert.match(source, /if \(paused \|\| toast\.sticky\) return;\s*const timer = window\.setTimeout\(\(\) => onDismissRef\.current\(\), durationMs\);\s*return \(\) => window\.clearTimeout\(timer\);/);
  assert.match(source, /if \(event\.pointerType === "mouse"\) setHovered\(true\);/);
  assert.match(source, /if \(!event\.currentTarget\.contains\(event\.relatedTarget as Node \| null\)\) setFocused\(false\);/);
  // An action dismisses the toast first, so a toast it shows itself survives.
  assert.match(source, /onDismissRef\.current\(\);\s*action\.onClick\(\);/);
  assert.doesNotMatch(source, /createPortal/, "the toast renders in place inside the sidebar");
});

test("a countdown bar runs unless sticky, freezing while hovered, hidden under reduced motion", () => {
  assert.match(source, /!toast\.sticky && \(\s*<span\s+key=\{resumes\}/);
  assert.match(source, /sidebar-toast-progress\$\{paused \? " is-paused" : ""\}/);
  assert.match(source, /animationDuration: `\$\{durationMs\}ms`/);
  assert.match(cssRule(".sidebar-toast-progress"), /animation: sidebar-toast-countdown linear forwards;/);
  assert.match(cssRule(".sidebar-toast-progress.is-paused"), /animation-play-state: paused;/);
  assert.match(css, /@keyframes sidebar-toast-countdown \{[\s\S]*?transform: scaleX\(1\);[\s\S]*?transform: scaleX\(0\);/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.sidebar-toast-progress \{\s*display: none;/);
});

test("toast styles: in place at the bottom of the sidebar, entrance off under reduced motion", () => {
  assert.match(cssRule(".sidebar-toast-region"), /position: absolute;\s*right: 8px;\s*bottom: 8px;\s*left: 8px;\s*z-index: 30;\s*pointer-events: none;/);
  assert.match(cssRule(".sidebar-toast"), /pointer-events: auto;[\s\S]*animation: sidebar-toast-in 0\.16s ease-out;/);
  assert.match(cssRule(".sidebar-toast"), /position: relative;\s*display: flex;/);
  assert.match(cssRule(".sidebar-toast-message"), /text-overflow: ellipsis;\s*white-space: nowrap;\s*font-weight: 600;/);
  assert.match(cssRule(".sidebar-toast-action"), /color: var\(--accent\);[\s\S]*font-weight: 600;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.sidebar-toast \{\s*animation: none;/);
});
