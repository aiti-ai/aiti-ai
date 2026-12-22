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
const { ContextMenu, isTouchContextMenu } = await jiti.import("./ContextMenu.tsx");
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

test("touch long press can be left to the browser's own text selection", () => {
  assert.match(source, /touchLongPress\?: boolean;/);
  assert.match(source, /if \(!touchLongPressRef\.current\) return;/);
  // The contextmenu a touch long press fires is ignored too, or the menu would pop
  // anyway on Android.
  assert.match(source, /if \(!touchLongPressRef\.current && isTouchContextMenu\(event\.nativeEvent, lastTouchPressAt\.current, lastRightClickAt\.current\)\) return;/);
});

test("isTouchContextMenu tells a touch long press from a right-click or the keyboard", () => {
  const now = Date.now();
  assert.equal(isTouchContextMenu({ sourceCapabilities: { firesTouchEvents: true } }, null, null), true);
  assert.equal(isTouchContextMenu({ sourceCapabilities: { firesTouchEvents: false } }, null, now), false);
  // A fresh mouse right-click opens even with capabilities absent.
  assert.equal(isTouchContextMenu({ clientX: 20, clientY: 20 }, null, now), false);
  // Vendor shells (HuaweiBrowser) synthesize the long-press contextmenu at 0,0
  // without sourceCapabilities — the fresh touch press keeps it classified as touch.
  assert.equal(isTouchContextMenu({ clientX: 0, clientY: 0 }, now - 600, null), true);
  // Same for one carrying coordinates after the finger lifted.
  assert.equal(isTouchContextMenu({ clientX: 12, clientY: 30 }, now - 600, null), true);
  // The keyboard's Shift+F10: 0,0 with no touch press anywhere in the window.
  assert.equal(isTouchContextMenu({ clientX: 0, clientY: 0 }, null, null), false);
  assert.equal(isTouchContextMenu({ clientX: 0, clientY: 0 }, now - 60000, null), false);
  // Anything unknown with coordinates and no press record is treated as touch.
  assert.equal(isTouchContextMenu({ clientX: 12, clientY: 30 }, null, null), true);
});
