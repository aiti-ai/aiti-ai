import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// 2026-12-03 · top-bar ⋯ → app-center plan (docs/pi-web-topbar-app-center-launcher-plan.md)
// Source-level anti-resurrection pins for the pinned + default-order dual track:
//   1) the row = pinned segment (pinned order) + default-order segment (minus already-rendered
//      ids) — no separate custom ordering is added;
//   2) ⋯ opens the app-center panel (service absent → clipped-tail menu);
//   3) the customize/order machinery stays retired (an upstream merge must not ride it back in).
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("dual track: pinned segment first, then the default-order segment minus pinned ids", () => {
  // Pinned ids are read from the app-center store (single source of truth) and resolved
  // to host bar ids through the app-center service.
  assert.match(source, /const \[pinnedIds, setPinnedIds\] = useState<string\[\] \| null>\(null\);/);
  assert.match(source, /setPinnedIds\(readList\("pi:app-center:pinned:v1"\)\);/);
  assert.match(source, /appCenterApi\.resolveBarItems\(pinnedIds\.filter\(\(id\) => !hiddenSet\.has\(id\)\)\)/);
  // Pinned ∩ hidden: hidden cards never reach the bar.
  assert.match(source, /const hiddenSet = new Set\(hiddenIds\);/);
  // The row composes pinned first, then the default order, skipping already-rendered ids.
  assert.match(source, /for \(const id of pinnedBarIds\) \{/);
  assert.match(source, /for \(const id of topbarDefaultOrder\) \{/);
  assert.match(source, /if \(seen\.has\(id\) \|\| !availableIds\.has\(id\)\) continue;/);
});

test("no pinned entries = exactly the pre-existing default row (no forced pinning)", () => {
  // Empty pinned store short-circuits to [] → the row is the default order untouched.
  assert.match(source, /if \(!pinnedIds \|\| !appCenterApi\?\.resolveBarItems\) return \[\];/);
  // Default order keeps the pre-2026-12 sequence (theme/language → widgets → toolbar → session actions → debug).
  assert.match(source, /"theme", "language",/);
  assert.match(source, /"history", "export", "title", "branch", "system", "tools", "debug",/);
});

test("⋯ opens the app-center panel; service absent falls back to the clipped-tail menu", () => {
  assert.match(source, /getExtClientService<\{[\s\S]{0,400}?resolveBarItems: \(pinnedIds: string\[\]\) => Array<string \| null>;/);
  assert.match(source, /appCenterApi\.renderAppCenter\(\{/);
  assert.match(source, /emptyFallback: appCenterFallbackMenu,/);
  assert.match(source, /onItemRun: \(\) => setMoreOpen\(false\),/);
  // Lazy extension contract: opening ⋯ materializes the service-delivered app center.
  assert.match(source, /void ensureExtMaterialized\("aiti-app-center"\)/);
  // Fallback menu still renders the clipped tail in menu form (entries never become unreachable).
  assert.match(source, /const appCenterFallbackMenu = overflowItems\.length > 0 \? \(/);
  assert.match(source, /\{renderTopbarItem\(item, false\)\}/);
});

test("builtin buttons are app-center cards through the pi-web.builtinApps service", () => {
  assert.match(source, /registerExtClientService\("pi-web", "pi-web\.builtinApps", \{/);
  assert.match(source, /const builtinAppsBridge: \{ getItems: \(\(\) => BuiltinAppItem\[\]\) \| null \} = \{ getItems: null \};/);
  // All nine built-ins carry a pinnable bar id (their own builtin id) — the app-center
  // side maps them to cards with barId = b.id.
  for (const id of ["theme", "language", "history", "export", "title", "branch", "system", "tools", "debug"]) {
    assert.match(source, new RegExp(`id: "${id}", label: translate\\(`), `missing builtin card: ${id}`);
  }
  assert.match(source, /kind: "(action|panel)", run: \(\) =>/);
});

test("customize/order machinery stays retired (drag reorder, separators, hide, persistence)", () => {
  // No customize panel, no order persistence, no separator tokens in the top bar.
  assert.doesNotMatch(source, /customizeOpen/);
  assert.doesNotMatch(source, /customizeReorder/);
  assert.doesNotMatch(source, /customizePanelRef/);
  assert.doesNotMatch(source, /persistOrder|writeTopbarOrder|readTopbarOrder/);
  assert.doesNotMatch(source, /addSeparator|removeSeparator|applyCustomizeMove/);
  assert.doesNotMatch(source, /SEPARATOR/);
  assert.doesNotMatch(source, /from "@\/lib\/topbar-order"/);
  // The retired library must not come back either (its tests went with it).
  assert.doesNotMatch(source, /resolveTopbarLayout|normalizeTopbarOrder/);
});

test("clipped entries are clipped, not overflowed into a second mechanism", () => {
  // The cutoff still measures real widths (same mechanism as before)…
  assert.match(source, /const cutoff = row\.clientWidth - 4; \/\/ 4px tolerance/);
  assert.match(source, /const rowEntryNodes = rowItems\.slice\(0, cutoffIndex \+ 1\)\.map\(entryNode\);/);
  // …but its only consumer is the fallback menu (the app center is the primary surface).
  assert.match(source, /const overflowItems = rowItems\.slice\(cutoffIndex \+ 1\);/);
  // Every reader of the clipped tail lives in the fallback menu builder (one consumer).
  const tailReaders = (source.match(/overflowItems/g) ?? []).length;
  assert.equal(tailReaders, 3, "overflowItems: declaration + two fallback-menu reads");
});
