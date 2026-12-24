import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The composer as a phone renders it, with useIsMobile aliased to a fixture, in
// a process of its own (SessionSidebar.tabs.test.mjs says why, and why the
// alias takes this form).
const mobileHook = fileURLToPath(new URL("../hooks/useIsMobile", import.meta.url))
  .replaceAll("\\", "/")
  .replace(/^[a-z]:/, (drive) => drive.toUpperCase());
const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
  alias: { [mobileHook]: fileURLToPath(new URL("./__fixtures__/phone-viewport.mjs", import.meta.url)) },
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { setDraft } = await jiti.import("@/lib/draft-store");
const { ChatInput } = await jiti.import("./ChatInput.tsx");

/** The names of the composer row's buttons in order, and the folded controls' markup. */
function render(props) {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(ChatInput, {
    onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, onSideChat() {}, ...props,
  })));
  const [row, controls = ""] = html.split('class="chat-input-controls"');
  const buttons = row.slice(row.indexOf("<textarea")).matchAll(/<button\b[^>]*aria-label="([^"]+)"/g);
  return { row: [...buttons].map((match) => match[1]), controls };
}

test("the fixture stands in for the whole hook module", async () => {
  const hookSource = await readFile(new URL("../hooks/useIsMobile.ts", import.meta.url), "utf8");
  const fixture = await import("./__fixtures__/phone-viewport.mjs");
  const exported = [...hookSource.matchAll(/^export (?:const|function) (\w+)/gm)].map((match) => match[1]);
  assert.deepEqual(Object.keys(fixture).sort(), exported.sort());
});

// 合并适配：fork 的手机 composer 是 v4 方案（折叠态底排只留持久按钮；发送/停止/引导/排队
// 等在展开的浮动按钮组里），不采用上游 stopInRunRow 结构。以下断言按 fork 的折叠态 SSR 输出改写。
test("on a phone a run's Stop is in the draft row while the folded controls have none", () => {
  const { row, controls } = render({ isStreaming: true });
  assert.deepEqual(row, ["More", "Add image", "Stop"]);
  assert.equal(controls, "", "fork v4 renders no desktop controls row on a phone");
});

test("a phone's `!` draft during a run keeps Stop", () => {
  setDraft("phone-bash", { value: "!ls", images: [] });
  const { row, controls } = render({ isStreaming: true, draftKey: "phone-bash" });
  assert.deepEqual(row, ["More", "Add image", "Stop"]);
  assert.equal(controls, "", "fork v4 renders no desktop controls row on a phone");
});

test("an idle phone's collapsed row keeps its persistent buttons", () => {
  const { row } = render({ isStreaming: false });
  // Send lives in v4's expanded/floating group, not the collapsed row.
  assert.deepEqual(row, ["Add image"]);
});
