import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECK_MARKER_PREFIX, deckMarkerLine, hasDeckMarker, indexDeckFile, withDeckMarker } from "./deck-index.ts";

test("deck marker: byte-0 comment, idempotent, BOM stripped", () => {
  const marked = withDeckMarker("<!DOCTYPE html>\n<html></html>");
  assert.equal(marked, "<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>\n<html></html>");
  assert.ok(marked.startsWith(DECK_MARKER_PREFIX));
  assert.equal(withDeckMarker(marked), marked, "already marked stays unchanged");
  const withBom = withDeckMarker("\uFEFF<!DOCTYPE html>");
  assert.ok(withBom.startsWith("<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>"));
  assert.equal(hasDeckMarker(withBom), true);
  assert.equal(hasDeckMarker("\uFEFF" + deckMarkerLine()), true);
  assert.equal(hasDeckMarker("<!DOCTYPE html>"), false);
  assert.equal(deckMarkerLine(2), "<!-- aiti-ppt-deck:2 -->");
});

test("deck marker does not disturb the streaming slide index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-deck-marker-"));
  try {
    const file = join(dir, "deck.ppt.html");
    const html = withDeckMarker(`<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"></head><body>
<section class="slide"><h1>One</h1></section>
<section class="slide"><h1>Two</h1></section>
</body></html>`);
    writeFileSync(file, html);
    assert.ok(readFileSync(file, "utf8").startsWith(DECK_MARKER_PREFIX));
    const manifest = await indexDeckFile(file, join(dir, "cache"));
    assert.equal(manifest.slideCount, 2);
    assert.ok(manifest.prefixEnd > DECK_MARKER_PREFIX.length, "leading marker lives in the prefix span");
    assert.equal(manifest.slides.length, 2);
    assert.match(manifest.slides[0].text, /One/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
