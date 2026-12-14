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
const { ContextMenu, useContextMenu, useContextMenuTrigger } = await jiti.import("./ContextMenu.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const source = await readFile(new URL("./ContextMenu.tsx", import.meta.url), "utf8");
const h = React.createElement;

test("the menu waits for the client before portaling, so server markup is empty", () => {
  const html = renderToStaticMarkup(h(I18nProvider, null, h(ContextMenu, {
    open: true,
    anchor: { kind: "point", x: 10, y: 10 },
    items: [{ type: "item", id: "copy", label: "Copy", onSelect: () => {} }],
    ariaLabel: "Message actions",
    onClose: () => {},
  })));
  assert.equal(html, "");
});

test("the menu is the sidebar menu: mobile sheet read and cancel label from i18n", () => {
  assert.match(source, /const sheet = useIsMobile\(\);/);
  assert.match(source, /const \{ t \} = useI18n\(\);/);
  assert.match(source, /cancelLabel=\{t\("i18n\.cancel"\)\}/);
  assert.match(source, /<SidebarMenu[\s\S]*?items=\{items\}/);
});

test("opening dispatches the enrichment event before showing anything", () => {
  assert.match(source, /if \(dispatchContextMenuEnrich\(detail\)\) return null;/);
  assert.match(source, /setState\(\{\s*anchor: contextMenuAnchor\(point, opts\.element\)/);
  // The hook exposes the renderer as a ReactNode, rendered by the surface.
  assert.match(source, /createElement\(ContextMenu, \{/);
  assert.match(source, /return \{ open, openAt, close, isOpen: state !== null, element \};/);
});

test("the trigger covers mouse right-click, keyboard and touch long press", () => {
  assert.match(source, /const onContextMenu = useCallback\(\(event: ReactMouseEvent<HTMLElement>\) => \{/);
  assert.match(source, /event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*openRef\.current\(\{ clientX: event\.clientX, clientY: event\.clientY \}/);
  assert.match(source, /if \(event\.pointerType === "mouse" \|\| event\.button !== 0\) return;/);
  assert.match(source, /isTextEntryTarget\(event\.target as HTMLElement\) \|\| hasTextSelection\(\)/);
  assert.match(source, /createLongPress\(\{/);
  assert.match(source, /swallowNextClick\(current\.element\.ownerDocument, current\.element\)/);
  assert.match(source, /doc\.addEventListener\("scroll", onScroll, true\)/);
});
