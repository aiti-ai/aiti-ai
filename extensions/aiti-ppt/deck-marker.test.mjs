import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECK_AI_HINT_PREFIX, DECK_MARKER_PREFIX, deckAiHintBlock, deckMarkerLine, hasDeckMarker, indexDeckFile, withDeckHeader, withDeckMarker } from "./deck-index.ts";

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

test("deck header: byte-0 marker + AI hint after doctype, idempotent", () => {
  const marked = withDeckHeader("<!DOCTYPE html>\n<html></html>");
  assert.equal(marked, `<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>\n${deckAiHintBlock()}\n<html></html>`);
  assert.ok(marked.startsWith(DECK_MARKER_PREFIX));
  assert.ok(marked.includes("https://aiti.pw/guide/ppt-html-spec.html"));
  assert.ok(marked.indexOf("<!DOCTYPE html>") < marked.indexOf(DECK_AI_HINT_PREFIX), "hint follows the doctype");
  assert.equal(withDeckHeader(marked), marked, "already normalized stays unchanged");
  const withBom = withDeckHeader("\uFEFF<!DOCTYPE html>\n<html></html>");
  assert.ok(withBom.startsWith("<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>\n"));
  assert.equal(withBom, marked);
  const noDoctype = withDeckHeader("<html><body></body></html>");
  assert.equal(noDoctype, `<!-- aiti-ppt-deck:1 -->\n${deckAiHintBlock()}\n<html><body></body></html>`);
  const stale = "<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>\n<!-- aiti-ppt-deck-ai:0 old -->\n<!-- aiti-ppt-deck-ai:1 dup -->\n<html></html>";
  const replaced = withDeckHeader(stale);
  assert.equal(replaced, marked);
  assert.equal((replaced.match(/<!-- aiti-ppt-deck-ai:/g) || []).length, 1);
});

test("deck header: extension helper matches the ppt-deck toolkit helper", async () => {
  const skill = await import("../../skills/ppt-deck/scripts/deck-header.mjs");
  assert.equal(skill.deckAiHintBlock(), deckAiHintBlock());
  assert.equal(skill.withDeckHeader("<!DOCTYPE html>\n<html/>"), withDeckHeader("<!DOCTYPE html>\n<html/>"));
});

test("deck marker + AI hint do not disturb the streaming slide index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-deck-marker-"));
  try {
    const file = join(dir, "deck.ppt.html");
    const html = withDeckHeader(`<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"></head><body>
<section class="slide"><h1>One</h1></section>
<section class="slide"><h1>Two</h1></section>
</body></html>`);
    writeFileSync(file, html);
    assert.ok(readFileSync(file, "utf8").startsWith(DECK_MARKER_PREFIX));
    const manifest = await indexDeckFile(file, join(dir, "cache"));
    assert.equal(manifest.slideCount, 2);
    assert.ok(manifest.prefixEnd > html.indexOf(deckAiHintBlock()), "leading marker + AI hint live in the prefix span");
    assert.equal(manifest.slides.length, 2);
    assert.match(manifest.slides[0].text, /One/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
