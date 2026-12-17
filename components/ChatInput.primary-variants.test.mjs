import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Source pin for the composer primary-button variant menu
// (aiti-dev docs/aiti-input-primary-variant-menu-plan.md).
// The host owns the gesture; extensions only register menu entries.

const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const menu = await readFile(new URL("./ComposerPrimaryVariants.tsx", import.meta.url), "utf8");

test("primary variants: the registration-only slot is read through the ext slot store", () => {
  assert.match(source, /useExtSlotItems\("composerPrimaryVariants"\)/);
});

test("primary variants: preset text goes through the draft-preserving extension send path", () => {
  assert.match(source, /handleExtensionSend\(variant\.text, "followUp"\)/);
  // onSelect wins over text; both are isolated from the menu.
  assert.match(source, /if \(variant\.onSelect\) variant\.onSelect\(\);/);
});

test("primary variants: a long press swallows exactly the following click", () => {
  assert.match(menu, /const LONG_PRESS_MS = 500;/);
  assert.match(menu, /el\.addEventListener\("click", swallow, true\)/);
  assert.match(menu, /el\.removeEventListener\("click", swallow, true\)/);
});

test("primary variants: hover opens after a dwell and closes on leave", () => {
  assert.match(menu, /const HOVER_OPEN_MS = 600;/);
  assert.match(menu, /hoverTimerRef\.current = setTimeout\(\(\) => openMenu\(el, "hover"\), HOVER_OPEN_MS\)/);
});

test("primary variants: the variant menu replaces the continue tooltip", () => {
  assert.match(source, /suppressHint=\{primaryVariants\.length > 0\}/);
  assert.match(source, /\{open && !suppressHint && \(/);
});

test("primary variants: a plain click still runs the send handler", () => {
  assert.match(source, /onClick=\{\(\) => \{ void handleSend\(\); refocusInput\(\); \}\}\n\s+\{\.\.\.primaryVariantTriggerProps\}/);
});
