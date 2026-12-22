import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { BackendSelector, backendCliSuffix, filterBackendOptions } = await jiti.import("./BackendSelector.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const render = (element) => renderToStaticMarkup(createElement(I18nProvider, null, element));

test("filters backends by label, type and agent key", () => {
  const options = [
    { type: "a/one", label: "Claude Code CLI", agentKey: "claude" },
    { type: "b/two", label: "Codex", agentKey: "codex" },
  ];
  assert.equal(filterBackendOptions(options, "").length, 2);
  assert.equal(filterBackendOptions(options, "   ").length, 2);
  assert.deepEqual(filterBackendOptions(options, "claude").map((o) => o.type), ["a/one"]);
  assert.deepEqual(filterBackendOptions(options, "b/").map((o) => o.type), ["b/two"]);
  assert.deepEqual(filterBackendOptions(options, "nope"), []);
});

test("the version suffix prefers an update marker", () => {
  assert.equal(backendCliSuffix(undefined), "");
  assert.equal(backendCliSuffix({ installedVersion: "1.2.3" }), " · 1.2.3");
  assert.equal(backendCliSuffix({ installedVersion: "1.2.3", latestVersion: "1.3.0", behind: true }), " · 1.2.3 ↑");
  assert.equal(backendCliSuffix({ installedVersion: null }), "");
});

test("the trigger shows the selected backend and its cached version", () => {
  const html = render(createElement(BackendSelector, {
    options: [{ type: "a/one", label: "Claude Code CLI" }],
    value: "a/one",
    onChange: () => {},
    cliChecks: { "a/one": { installedVersion: "0.16.1", latestVersion: "0.23.1", behind: true } },
  }));
  assert.match(html, /Claude Code CLI · 0\.16\.1 ↑/);
  assert.match(html, /aria-haspopup="listbox"/);
  assert.match(html, /aria-expanded="false"/);
});

test("the trigger falls back to the built-in pi label", () => {
  const html = render(createElement(BackendSelector, {
    options: [{ type: "a/one", label: "Claude Code CLI" }],
    value: null,
    onChange: () => {},
  }));
  assert.match(html, /Pi \(built-in\)/);
});
