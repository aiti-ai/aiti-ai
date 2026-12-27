import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

test("the new-session column scrolls above a soft keyboard instead of clipping the composer", () => {
  // [fork] The root's ref is a callback filling chatRootRef and chatContentRef together.
  const outer = source.slice(
    source.indexOf('ref={setChatRoots}'),
    source.indexOf("onDragEnter", source.indexOf('ref={setChatRoots}')),
  );
  assert.match(outer, /ref=\{setChatRoots\}/);
  // Session view keeps overflow-hidden: its transcript is the only scroller.
  assert.match(outer, /overflow-x-hidden\$\{isEmptyNew \? " scrollbar-subtle overflow-y-auto" : " overflow-y-hidden"\}/);
  assert.match(source, /className="scrollbar-subtle min-w-0 flex-1 overflow-x-hidden overflow-y-auto/);

  const effect = source.slice(
    source.indexOf("Welcome page with a soft keyboard:"),
    source.indexOf("Step-follow is fully owned", source.indexOf("Welcome page with a soft keyboard:")),
  );
  assert.match(effect, /useEffect\(\(\) => \{\s*if \(!isEmptyNew\) return;/);
  assert.match(effect, /viewport\.addEventListener\("resize", revealComposer\)/);
  assert.match(effect, /window\.addEventListener\("focusin", revealComposer\)/);
  // The reveal waits for the viewport hook's flag, only moves the welcome
  // column while the composer's own textarea owns the keyboard, and re-pins
  // for a few frames while focus and the browser's caret scroll settle.
  assert.match(effect, /document\.documentElement\.dataset\.keyboardOpen === "true"/);
  assert.match(effect, /instanceof HTMLTextAreaElement && active\.classList\.contains\("chat-input-textarea"\)/);
  assert.match(effect, /content\.scrollTop = content\.scrollHeight/);
  assert.match(effect, /REVEAL_FRAMES = 8/);
  assert.match(effect, /requestAnimationFrame\(revealFrame\)/);
  // Focus grows the composer after the viewport event; the observer re-reveals it.
  assert.match(effect, /new ResizeObserver\(revealComposer\)/);
  assert.match(effect, /observer\?\.observe\(composer\)/);
  assert.match(effect, /observer\?\.disconnect\(\)/);
  assert.match(effect, /removeEventListener\("resize", revealComposer\)/);
  // The composer itself must stay unsqueezed so scrolling can always reveal it.
  assert.match(source, /isEmptyNew \? " shrink-0" : ""/);
});
