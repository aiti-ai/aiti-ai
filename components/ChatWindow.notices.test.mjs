import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const hookSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
// Extension UI requests (and the multi-line notice decision) live in useExtensionUi.
const extensionUiSource = await readFile(new URL("../hooks/useExtensionUi.ts", import.meta.url), "utf8");
// The shelf's state moved to the shared hook and its reducer (upstream 0.21.0 split,
// adopted 2026-12-18): pins follow the implementation.
const queueSource = await readFile(new URL("../hooks/useNoticeQueue.ts", import.meta.url), "utf8");
const queueLibSource = await readFile(new URL("../lib/notice-queue.ts", import.meta.url), "utf8");
const globals = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

test("renders temporary notices once at the top right of the chat column", () => {
  // The fork additionally renders a right-aligned NoticeShelf on the empty
  // new-session page — count the floating chat-column shelf specifically.
  const floatingChatShelves = source.match(/<NoticeShelf notices=\{notices\} floating onPauseChange=\{setNoticePaused\} onAskAi=\{askAiAboutNotice\} onDismiss=\{dismissNotice\}/g) ?? [];

  assert.equal(floatingChatShelves.length, 1);
  assert.match(
    source,
    /position: "absolute",\s*top: 12,\s*left: 0,\s*right: isMobile(?: \|\| isCompact)? \? 0 : CHAT_MINIMAP_WIDTH,[\s\S]*?justifyContent: "flex-end",[\s\S]*?<NoticeShelf notices=\{notices\} floating onPauseChange=\{setNoticePaused\} onAskAi=\{askAiAboutNotice\} onDismiss=\{dismissNotice\} \/>/,
  );
});

test("pauses only for a visible notice", () => {
  assert.match(
    queueSource,
    /noticeState\.visible\.some\(\(notice\) => notice\.id === pausedNoticeId\)\) return/,
  );
});

test("centres a one-line notice in the card the entrance animation pins", () => {
  const minHeight = Number(source.match(/const NOTICE_MIN_HEIGHT_PX = (\d+);/)[1]);
  const lineBox = Number(source.match(/const NOTICE_LINE_BOX_PX = (\d+);/)[1]);

  // The padding is half of what one line leaves of the card - the two 1px
  // borders and a 21px line box out - so the line sits in the middle of the
  // card. Filling the card's min-height from the top instead leaves its
  // leftover under the text, which pushes the line above the centre.
  assert.match(source, /const NOTICE_TEXT_PADDING_Y_PX = \(NOTICE_MIN_HEIGHT_PX - 2 - NOTICE_LINE_BOX_PX\) \/ 2;/);
  const padding = (minHeight - 2 - lineBox) / 2;

  // Both keyframes pin the card to one line's height while a notice animates in
  // and out (the "backwards" fill returns the height to the inline styles after
  // it), so the text between the borders has to add up to exactly that height.
  const animatedHeight = Number(globals.match(/@keyframes notice-shelf-in \{[\s\S]*?height: (\d+)px/)[1]);
  assert.equal(2 * padding + lineBox + 2, animatedHeight);
});

test("keeps the type dot on the first text line, however many it has", () => {
  // The text carries the padding the dot's offset is measured from: the dot
  // stays on the first line of a wrapped notice and on the only line of a short
  // one, which is centred by that same padding.
  assert.match(source, /minHeight: NOTICE_MIN_HEIGHT_PX,/);
  assert.match(source, /padding: `\$\{NOTICE_TEXT_PADDING_Y_PX\}px 0`/);
  assert.match(source, /marginTop: NOTICE_TEXT_PADDING_Y_PX \+ 7,/);
  // Every box is border-box (app/globals.css), so the text's max-height already
  // holds its own padding: only the card's two borders come off the card's cap.
  assert.match(globals, /\* \{\s*box-sizing: border-box;/);
  assert.match(source, /const NOTICE_TEXT_MAX_HEIGHT_PX = NOTICE_MAX_HEIGHT_PX - 2;/);
});

test("measures the notice line box from the card's own font size and line height", () => {
  const lineBox = Number(source.match(/const NOTICE_LINE_BOX_PX = (\d+);/)[1]);
  const card = source.match(/className="notice-shelf-item"[\s\S]*?fontSize: (\d+),\s*lineHeight: ([\d.]+),/);
  assert.equal(Number(card[1]) * Number(card[2]), lineBox);
});

test("lets keyboard users pause and scroll long notices", () => {
  assert.match(source, /onFocus=\{\(event\) => \{\s*if \(event\.target\.matches\(":focus-visible"\) \|\| !window\.matchMedia\?\.\("\(hover: hover\)"\)\.matches\) onPauseChange\?\.\(notice\.id\)/);
  assert.match(source, /onBlur=\{\(event\) => \{\s*if \(!event\.currentTarget\.matches\(":hover"\)\) letGo\(\)/);
  assert.match(source, /onMouseLeave=\{\(event\) => \{\s*if \(!event\.currentTarget\.querySelector\(":focus-visible"\)\) letGo\(\)/);
  // The text's padding is interpolated, so the pattern skips the style's braces
  assert.match(source, /<span\s+tabIndex=\{0\}\s+style=\{\{[\s\S]*?overflowY: "auto"/);
});

test("offers an Ask AI button on error and warning notices only", () => {
  assert.match(source, /onAskAi\?: \(message: string\) => void/);
  assert.match(source, /\{\(notice\.type === "error" \|\| notice\.type === "warning"\) && onAskAi && \(/);
  assert.match(source, /onClick=\{\(\) => onAskAi\(notice\.message\)\}/);
});

test("a notice can be dismissed manually instead of waiting out its timer", () => {
  // The hook exposes a dismiss that exits exactly the touched notice
  assert.match(queueLibSource, /\| \{ type: "dismiss"; id: string \}/);
  assert.match(queueSource, /const dismissNotice = useCallback\(\(id: string\) => \{\s*dispatchNotice\(\{ type: "dismiss", id \}\);\s*\}, \[\]\);/);
  assert.match(hookSource, /dismissNotice,\s*setNoticePaused,/);
  // The card wires tap-to-dismiss, the ✕ button and the swipe-up gesture
  assert.match(source, /function NoticeToastCard\(\{ notice, floating = false, onPauseChange, onAskAi, onDismiss \}/);
  assert.match(source, /onDismiss=\{dismissNotice\}/);
  assert.match(source, /onClick=\{onDismiss \? handleClick : undefined\}/);
  assert.match(source, /if \(currentSelectionText\(\)\) return;/);
  assert.match(source, /el\.addEventListener\("touchmove", onTouchMove, \{ passive: false \}\)/);
  assert.match(source, /if \(-current >= NOTICE_SWIPE_DISMISS_PX\) onDismiss\?\.\(notice\.id\);/);
  assert.match(source, /aria-label=\{t\("common\.close"\)\}/);
  // Flicks only start outside the scrollable text area, which keeps reading long notices scrollable
  assert.match(source, /data-notice-scroll="1"/);
  assert.match(source, /gesture\.insideText = !\!\(event\.target instanceof Element && event\.target\.closest\("\[data-notice-scroll\]"\)\)/);
});

test("Ask AI prefills the composer without sending, quoting the notice verbatim", async () => {
  // UI-only notices (extension_ui_request notify) never reach the model, so the
  // prompt must quote the notice text; the click only fills the composer.
  assert.match(source, /const prefill = t\("chat\.noticeAskAiPrompt", \{ message \}\)/);
  assert.match(source, /if \(input\.hasInput\(\)\) \{\s*input\.appendText\(prefill\);\s*\} else \{\s*input\.setText\(prefill\);\s*\}/);
  assert.match(source, /input\.focus\(\)/);
  // The prompt template interpolates the notice text in every locale.
  for (const lang of ["en", "zh-CN", "zh-TW"]) {
    const locale = await readFile(new URL(`../lib/i18n/messages/${lang}.ts`, import.meta.url), "utf8");
    assert.match(locale, /"chat\.noticeAskAiPrompt":[\s\S]*?\{message\}/);
  }
});

test("a multi-line notice opens as a floating window, not a toast", () => {
  // The hook decides: a line break means a command's list or help text.
  assert.match(extensionUiSource, /sticky: message\.includes\("\\n"\)/);
  // The window is aiti-float's: title bar as the drag handle, remembered geometry,
  // full screen on small screens, and a body that scrolls inside the panel.
  assert.match(source, /data-ext-float="1"\s+data-ext-float-pos="asis"\s+data-ext-float-full="1"\s+data-ext-float-key="pi-web-notice"/);
  assert.match(source, /data-ext-float-drag="1"/);
  assert.match(source, /const \[titleLine, \.\.\.rest\] = notice\.message\.split\("\\n"\)/);
  assert.match(source, /\? <NoticeFloatCard notice=\{notice\}/);
  // aiti-float forces a flex column on the panel: the body is the one scrolling part.
  assert.match(source, /flex: 1,\s+minHeight: 0,\s+overflowY: "auto",/);
  // No transform in its animation: aiti-float drags by transform.
  assert.match(source, /"notice-window-in 0\.18s ease-out"/);
});

test("a floating window stays until it is closed", () => {
  // Sticky notices never enter the 5s countdown, and the countdown skips past them.
  assert.match(queueLibSource, /const index = notices\.findIndex\(\(notice\) => !notice\.exiting && !notice\.sticky\);/);
  assert.match(queueSource, /const oldest = noticeState\.visible\.find\(\(notice\) => !notice\.sticky && !notice\.exiting\);/);
  // One window at a time: a new one retires the previous (visible or still queued),
  // whose remembered geometry it inherits.
  assert.match(queueLibSource, /const visible = action\.notice\.sticky\s*\?\s*state\.visible\.map\(\(notice\) => \(notice\.sticky && !notice\.exiting/);
  assert.match(queueLibSource, /const pending = action\.notice\.sticky\s*\?\s*state\.pending\.filter\(\(notice\) => !notice\.sticky\)/);
});

test("a clicked notice goes on leaving once the pointer is off it; the keyboard's focus or a phone's tap holds one", () => {
  // The toast card follows the upstream pause rules, source-pinned (fork's custom toast card):
  assert.match(source, /const letGo = \(\) => onPauseChange\?\.\(\(held\) => \(held === notice\.id \? null : held\)\);/);
  assert.match(source, /onMouseLeave=\{\(event\) => \{\s*if \(!event\.currentTarget\.querySelector\(":focus-visible"\)\) letGo\(\);/);
  assert.match(source, /onFocus=\{\(event\) => \{\s*if \(event\.target\.matches\(":focus-visible"\) \|\| !window\.matchMedia\?\.\("\(hover: hover\)"\)\.matches\) onPauseChange\?\.\(notice\.id\);\s*\}\}/);
  assert.match(source, /onBlur=\{\(event\) => \{\s*if \(!event\.currentTarget\.matches\(":hover"\)\) letGo\(\);\s*\}\}/);
});

test("each notice has a close button that closes that one", () => {
  // The fork's toast card renders the close button and calls onDismiss with its own id.
  assert.match(source, /aria-label=\{t\("common\.close"\)\}/);
  assert.match(source, /onClick=\{\(event\) => \{\s*event\.stopPropagation\(\);\s*onDismiss\(notice\.id\);\s*\}\}/);
  assert.match(source, /onDismiss=\{dismissNotice\}/);
});
