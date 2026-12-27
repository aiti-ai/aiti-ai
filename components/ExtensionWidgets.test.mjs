import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const {
  DEFAULT_EXPANDED_WIDGET_LINES,
  ExtensionWidgets,
  formatExtensionWidgetContent,
  getNextExpandedWidgetKey,
  getUpdatedExtensionWidgetKeys,
  selectPulseWidgetKeys,
  snapshotExtensionWidgetContents,
} = await jiti.import("./ExtensionWidgets.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function renderWidgets(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ExtensionWidgets, props),
    ),
  );
}

test("renders short extension widgets without a truncation marker", () => {
  const html = renderWidgets({
    widgets: [{ key: "short", lines: ["first", "second"], placement: "aboveEditor" }],
  });

  // Widget bodies are drawn by the terminal renderer (TerminalFrame), so the text is
  // written to the DOM in the browser, not in the server markup: assert the frame is
  // mounted and that the content handed to it is verbatim.
  assert.match(html, /extension-terminal-frame/);
  assert.equal(formatExtensionWidgetContent(["first", "second"]), "first\nsecond");
  assert.doesNotMatch(html, /widget truncated/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /data-direction="up"/);
  assert.doesNotMatch(html, /[\u2191\u2193]/);
});

test("names an expanded widget only on its trigger, like pi draws no title over a widget", () => {
  const html = renderWidgets({
    widgets: [{ key: "release-progress", lines: ["first", "second"], placement: "aboveEditor" }],
  });

  const panel = html.match(/<section[^>]*>[\s\S]*?<\/section>/)?.[0] ?? "";
  assert.match(panel, /aria-labelledby="[^"]*trigger-0"/);
  assert.doesNotMatch(panel, /release-progress/);
  assert.equal(html.match(/>release-progress</g)?.length, 1);
});

test("collapses long widgets by default", () => {
  const lines = Array.from(
    { length: 12 },
    (_, index) => `line-${index + 1}`,
  );
  const html = renderWidgets({
    widgets: [{ key: "long", lines, placement: "belowEditor" }],
  });

  assert.ok(lines.length > DEFAULT_EXPANDED_WIDGET_LINES);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /data-direction="down"/);
  assert.doesNotMatch(html, /<pre/);
  assert.doesNotMatch(html, /line-1/);
  assert.doesNotMatch(html, /line-10/);
  assert.doesNotMatch(html, /line-12/);
});

test("keeps all widget lines available for the scrollable expanded panel", () => {
  const lines = Array.from(
    { length: 12 },
    (_, index) => `line-${index + 1}`,
  );
  const content = formatExtensionWidgetContent(lines);

  assert.match(content, /line-10/);
  assert.match(content, /line-12/);
  assert.doesNotMatch(content, /widget truncated/);
});

test("keeps compact widgets expanded by default", () => {
  const lines = Array.from(
    { length: DEFAULT_EXPANDED_WIDGET_LINES },
    (_, index) => `line-${index + 1}`,
  );
  const html = renderWidgets({
    widgets: [{ key: "compact", lines, placement: "aboveEditor" }],
  });

  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /extension-terminal-frame/);
});

test("expands at most one compact widget", () => {
  const html = renderWidgets({
    widgets: [
      { key: "first", lines: ["one", "two"], placement: "aboveEditor" },
      { key: "second", lines: ["three", "four"], placement: "belowEditor" },
    ],
  });

  assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, 1);
  assert.equal((html.match(/<section/g) ?? []).length, 1);
  assert.match(html, /aria-labelledby="[^"]*trigger-0"/);
  assert.doesNotMatch(html, /aria-labelledby="[^"]*trigger-1"/);
});

test("switching widgets closes the previously expanded widget", () => {
  assert.equal(getNextExpandedWidgetKey(null, "first"), "first");
  assert.equal(getNextExpandedWidgetKey("first", "second"), "second");
  assert.equal(getNextExpandedWidgetKey("second", "second"), null);
});

test("detects only existing widgets whose line content changed", () => {
  const previous = snapshotExtensionWidgetContents([
    { key: "changed", lines: ["one"], placement: "aboveEditor" },
    { key: "same", lines: ["ready"], placement: "belowEditor" },
    { key: "removed", lines: ["gone"], placement: "belowEditor" },
  ]);
  const next = snapshotExtensionWidgetContents([
    { key: "same", lines: ["ready"], placement: "aboveEditor" },
    { key: "changed", lines: ["one", "two"], placement: "belowEditor" },
    { key: "added", lines: ["new"], placement: "aboveEditor" },
  ]);

  assert.deepEqual(getUpdatedExtensionWidgetKeys(previous, next), ["changed"]);
  assert.deepEqual(getUpdatedExtensionWidgetKeys(null, next), []);
});

test("compares widget lines without delimiter collisions", () => {
  const previous = new Map([["status", ["one", "two"]]]);
  const next = new Map([["status", ["one\ntwo"]]]);

  assert.deepEqual(getUpdatedExtensionWidgetKeys(previous, next), ["status"]);
});

test("throttles update pulses per widget with a minimum interval", () => {
  const lastPulseAt = new Map([["busy", 10_000]]);

  // Within the window: no repeated pulse; first-time/unrecorded widgets still pulse.
  assert.deepEqual(
    selectPulseWidgetKeys(["busy", "fresh"], lastPulseAt, 12_000, 5_000),
    ["fresh"],
  );
  // Minimum interval reached: the widget may pulse again.
  assert.deepEqual(
    selectPulseWidgetKeys(["busy"], lastPulseAt, 15_000, 5_000),
    ["busy"],
  );
  assert.deepEqual(selectPulseWidgetKeys([], lastPulseAt, 20_000, 5_000), []);
});

test("keeps one-line widgets compact but expandable", () => {
  const html = renderWidgets({
    widgets: [{ key: "single-line-widget", lines: ["ready"], placement: "belowEditor" }],
  });

  assert.match(html, /extension-widget-triggers/);
  assert.match(html, /<svg[^>]*extension-widget-placement-icon/);
  assert.match(html, /data-direction="down"/);
  assert.doesNotMatch(html, /[\u2191\u2193]/);
  assert.match(html, /Below editor widget/);
  assert.match(html, /<button[^>]*class="extension-widget-trigger/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /title="single-line-widget - Below editor widget - Expand"/);
  assert.match(html, /extension-widget-key/);
  assert.match(html, /extension-widget-update-pulse/);
  assert.doesNotMatch(html, /extension-widget-preview/);
  assert.doesNotMatch(html, /extension-widget-line-count/);
  assert.doesNotMatch(html, />ready</);
  assert.doesNotMatch(html, /<pre/);
});

test("sheet variant renders every widget as a card with its full key and line count", () => {
  const html = renderWidgets({
    variant: "sheet",
    widgets: [
      { key: "subagent-fleet-status", lines: ["1 active agent · Async runs 0/4"], placement: "belowEditor" },
      { key: "subagent-async", lines: ["queued 2"], placement: "aboveEditor" },
    ],
  });

  // No 108px trigger row or hidden collapse: all cards show their content at once.
  assert.doesNotMatch(html, /extension-widget-triggers/);
  assert.doesNotMatch(html, /extension-widget-trigger/);
  assert.equal(html.match(/class="extension-widget-sheet-card"/g)?.length, 2);
  assert.match(html, /class="extension-widget-sheet-key" title="subagent-fleet-status">subagent-fleet-status</);
  assert.match(html, /class="extension-widget-sheet-key" title="subagent-async">subagent-async</);
  assert.equal(html.match(/class="extension-widget-sheet-meta">1 line</g)?.length, 2);
  assert.match(html, /aria-label="Below editor widget: subagent-fleet-status, 1 line"/);
  assert.match(html, /aria-label="Above editor widget: subagent-async, 1 line"/);
  assert.match(html, /extension-terminal-frame/);
  assert.equal(html.match(/class="extension-widget-content"/g)?.length, 2);
});

test("sheet variant shows one-line widgets expanded and renders empty widgets without a frame", () => {
  const oneLine = renderWidgets({
    variant: "sheet",
    widgets: [{ key: "single-line-widget", lines: ["ready"], placement: "belowEditor" }],
  });
  assert.match(oneLine, /extension-terminal-frame/);
  assert.doesNotMatch(oneLine, /aria-expanded/);

  const empty = renderWidgets({
    variant: "sheet",
    widgets: [{ key: "empty-widget", lines: [], placement: "aboveEditor" }],
  });
  assert.match(empty, /extension-widget-sheet-card/);
  assert.match(empty, /class="extension-widget-sheet-key" title="empty-widget">empty-widget</);
  assert.doesNotMatch(empty, /extension-terminal-frame/);
});

test("keeps empty widgets non-interactive", () => {
  const html = renderWidgets({
    widgets: [{ key: "empty-widget", lines: [], placement: "aboveEditor" }],
  });

  assert.match(html, /<div class="extension-widget-trigger/);
  assert.doesNotMatch(html, /<button/);
  assert.doesNotMatch(html, /aria-expanded/);
  assert.match(html, /title="empty-widget - Above editor widget"/);
});
