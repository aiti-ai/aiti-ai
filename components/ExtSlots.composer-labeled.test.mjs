/**
 * composerTools `labeled` mode — the phone "+" sheet bottom action row.
 * Run: node --test components/ExtSlots.composer-labeled.test.mjs
 *
 * The sheet mixes host-owned entries (camera / files / commands) with extension items. Before
 * this mode the host drew wide text buttons for the first three and the extensions stayed bare
 * 32px icon buttons, so the row wrapped unevenly and the icon-only entries were hard to hit on a
 * phone. `labeled` makes the host wrap every extension item that declares a short meta.label in
 * the same icon+label chip frame.
 *
 * Contract pinned here:
 *  · the chip frame is shared with the host-owned buttons (one style constant, no drift);
 *  · the item's own render output is untouched (extensions keep their button / badge / state);
 *  · clicking the chip (label or padding) forwards to that button, so the whole chip is tappable;
 *  · no label → the item renders exactly as before (no empty frame);
 *  · the row waits for the composer batch to settle and then paints once (no
 *    chip-by-chip growth / re-wrap while the sheet is already open);
 *  · the desktop control row never passes the flag.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const extSlotsSrc = await readFile(new URL("./ExtSlots.tsx", import.meta.url), "utf8");
const chatInputSrc = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const en = await readFile(new URL("../lib/i18n/messages/en.ts", import.meta.url), "utf8");
const zhCN = await readFile(new URL("../lib/i18n/messages/zh-CN.ts", import.meta.url), "utf8");
const zhTW = await readFile(new URL("../lib/i18n/messages/zh-TW.ts", import.meta.url), "utf8");
const ko = await readFile(new URL("../lib/i18n/messages/ko.ts", import.meta.url), "utf8");

test("ExtSlot exposes the labeled mode and only wraps when it is set", () => {
  assert.match(extSlotsSrc, /\n  labeled,\n(?:  [a-zA-Z]+,\n)*\}: \{/, "ExtSlot accepts the labeled prop");
  assert.match(extSlotsSrc, /const renderItem = \(it: ExtUiItemRegistered\) =>\n    menu\n      \? <ExtComposerMenuRow/, "menu items go through the menu row wrapper");
  assert.match(extSlotsSrc, /: labeled\n        \? <ExtComposerChip/, "labeled items go through the chip wrapper");
  assert.match(extSlotsSrc, /: <ExtComposerIconButton item=\{it\} \/>;/, "unlabeled items keep the bare icon button");
  assert.match(extSlotsSrc, /gridColumn: "1 \/ -1"/, "unlabeled controls sit on a full-width row, not squeezed into a cell");
});

test("the chip frame is the same constant the host-owned buttons use", () => {
  assert.match(extSlotsSrc, /export const SHEET_ACTION_CHIP_STYLE: CSSProperties = \{/);
  const style = extSlotsSrc.slice(extSlotsSrc.indexOf("export const SHEET_ACTION_CHIP_STYLE"));
  const body = style.slice(0, style.indexOf("\n};"));
  assert.match(body, /height: 44/, "one compressed grid-cell height for every chip");
  assert.match(body, /gap: 3/, "compact icon-to-label gap");
  assert.match(body, /borderRadius: 9/, "same corners as the extension buttons it wraps");
  assert.match(body, /fontSize: 11, fontWeight: 600/, "one label weight/size");
  assert.match(body, /flexDirection: "column"/, "icon over label, WeChat-style cell");
  assert.match(chatInputSrc, /gridTemplateColumns: "repeat\(4, minmax\(0, 1fr\)\)"/, "the sheet row is a 4-column equal-width grid");
  // The sheet buttons consume the constant instead of re-declaring the frame (drift guard).
  assert.match(chatInputSrc, /import \{[^}]*SHEET_ACTION_CHIP_STYLE[^}]*\} from "@\/components\/ExtSlots"/);
  const sheetButtons = chatInputSrc.split("style={SHEET_ACTION_CHIP_STYLE}").length - 1;
  assert.equal(sheetButtons, 3, "camera / files / commands all use the shared frame");
});

test("chip keeps the item's own render and forwards label clicks to it", () => {
  const chip = extSlotsSrc.slice(extSlotsSrc.indexOf("function ExtComposerChip"));
  const body = chip.slice(0, chip.indexOf("\n}\n"));
  assert.match(body, /className="sheet-chip-icon"/, "extension output sits in the uniform 24px icon box");
  assert.match(body, /hasExtRender\(item\)\n\s+\? <item\.render currentSession=\{currentSession\} \{\.\.\.extra\} \/>/, "extension output is untouched inside the chip");
  assert.match(body, /closest\?\.\("button, a, input, select, textarea, \[role='button'\]"\)/, "clicks on the item's own control are not intercepted");
  assert.match(body, /querySelector<HTMLElement>\("button, a, \[role='button'\]"\)\?\.click\(\)/, "label / padding clicks hit the button");
  // No label (e.g. a badge-only item) → previous rendering, not an empty frame.
  assert.match(body, /if \(!label\) return hasExtRender\(item\)/);
});

test("the labeled row waits for the composer batch and paints once (no chip-by-chip growth)", () => {
  assert.match(extSlotsSrc, /function useLabeledRowSettled\(slot: ExtSlotName, labeled: boolean \| undefined\): boolean \{/);
  const hook = extSlotsSrc.slice(extSlotsSrc.indexOf("function useLabeledRowSettled"));
  const body = hook.slice(0, hook.indexOf("\n}\n"));
  // Layout stability: the row only paints after the manifest landed, the boot
  // batch settled and every immediate declarer of the slot registered (or failed)
  // — otherwise each arriving chip re-wraps the row under the user's thumb.
  // The boot batch is the gate, not just the slot's declarers: runtime
  // registration without a manifest declaration (aiti-ui-env) would slip
  // through a slot-only check.
  assert.match(body, /hasBootGraphLanded\(\) && bootSettled && pendingForSlotAuto\(slot\)\.length === 0/);
  assert.match(body, /!labeled \|\|/, "non-labeled rows are never gated");
  assert.match(body, /isExtBootSettled\(\)/, "an already-settled boot paints immediately");
  assert.match(body, /onExtBootSettled\(\(\) => setBootSettled\(true\)\)/, "a late boot settle re-renders the gate");
  assert.match(body, /setTimeout\(\(\) => setReleased\(true\), 20000\)/, "a hung bundle releases the gate");
  assert.match(extSlotsSrc, /const settled = useLabeledRowSettled\(name, labeled\);/, "ExtSlot reads the gate");
  assert.match(extSlotsSrc, /if \(labeled && !settled\) return null;/, "nothing extension-owned paints before the row settles");
});

test("only the phone sheet passes labeled; the desktop control row stays icon-only", () => {
  const labeled = chatInputSrc.match(/<ExtSlot labeled name="composerTools"/g) ?? [];
  assert.equal(labeled.length, 1, "exactly one labeled slot instance");
  const desktop = chatInputSrc.slice(0, chatInputSrc.indexOf('name="composerTools"'));
  const desktopSlot = chatInputSrc.slice(chatInputSrc.indexOf('name="composerTools"'), chatInputSrc.indexOf("/>", chatInputSrc.indexOf('name="composerTools"')));
  assert.ok(!desktopSlot.includes("labeled"), "the desktop composerTools slot never sets labeled");
  assert.ok(desktop.length > 0);
});

test("short chip captions exist in every locale (the long keys stay for tooltips)", () => {
  for (const [name, src] of [["en", en], ["zh-CN", zhCN], ["zh-TW", zhTW], ["ko", ko]]) {
    assert.match(src, /"chat\.attachFilesShort": "/, `${name}: files chip caption`);
    assert.match(src, /"chat\.insertCommandShort": "/, `${name}: commands chip caption`);
    // The long entries are still there — other surfaces (hints, menus) read them.
    assert.match(src, /"chat\.attachFiles": "/, `${name}: long files label kept`);
    assert.match(src, /"chat\.insertCommand": "/, `${name}: long commands label kept`);
  }
  // The sheet renders the short ones.
  assert.match(chatInputSrc, /\{t\("chat\.attachFilesShort"\)\}/);
  assert.match(chatInputSrc, /\{t\("chat\.insertCommandShort"\)\}/);
});