/**
 * Tool-call card click path — regression guards.
 *
 * A write/read/edit card names its file in the header preview; a bash card names its
 * command there. Clicking a body line (or the header preview text) must bring that
 * file/command into the popover: the file row (Open/Reveal) otherwise only sees the
 * clicked line, which for a write's first line (`# Title`) has no path at all.
 * The header button is also the card's expand toggle, so only its preview text opens
 * the popover; the name / padding / chevron keep toggling.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const clientSrc = await readFile(new URL("../client/src/index.js", import.meta.url), "utf8");
const messageViewSrc = await readFile(new URL("../../../components/MessageView.tsx", import.meta.url), "utf8");

test("core marks a tool card root for the message extension", () => {
  assert.match(messageViewSrc, /data-tool-call=\{block\.toolName\}/);
});

test("body clicks merge the header preview into file recognition", () => {
  // Located through the marker, scoped to the message area.
  assert.match(clientSrc, /el\.closest\("\[data-tool-call\]"\)/);
  assert.match(clientSrc, /root\.closest\("\[data-chat-msg-role\]"\)/);
  // The preview (second header span) joins the clicked text for extractFilePaths only,
  // never for the quote.
  assert.match(clientSrc, /const fileText = card && card\.preview \? `\$\{text\}\\n\$\{card\.preview\}` : text;/);
  assert.match(clientSrc, /extractFilePaths\(fileText\)/);
});

test("cards resolve without the core marker (older installed builds)", () => {
  // user-tier deployment can run against a core that predates data-tool-call: fall back to
  // the header structure (7px rounded root > row div > button with >=2 spans and a chevron).
  assert.match(clientSrc, /function looksLikeToolCardRoot\(node\)/);
  assert.match(clientSrc, /st\.borderRadius !== "7px" \|\| st\.overflow !== "hidden"/);
  assert.match(clientSrc, /spans >= 2 && !!button\.querySelector\("svg"\)/);
  assert.match(clientSrc, /if \(looksLikeToolCardRoot\(node\)\) \{ root = node; break; \}/);
});

test("param rows (ToolFieldRows' table) open the popover", () => {
  // Read/Edit cards show `file_path ...` in a table row: not a pre, not a core paragraph.
  assert.match(messageViewSrc, /<table data-tool-fields=""/);
  assert.match(clientSrc, /const fieldRow = t && t\.closest \? t\.closest\("tr"\) : null;/);
  assert.match(clientSrc, /const fieldTable = fieldRow && fieldRow\.closest \? fieldRow\.closest\("table"\) : null;/);
  assert.match(clientSrc, /const tc = toolCallOf\(fieldRow\);/);
  // Only ToolFieldRows' table: the marker, or the structural holder on a core
  // without the card-root marker (new cores never fall back — plugin cards stay theirs).
  assert.match(clientSrc, /fieldTable\.hasAttribute\("data-tool-fields"\)/);
  assert.match(clientSrc, /!tc\.root\.hasAttribute\("data-tool-call"\)/);
  assert.match(clientSrc, /holder\.parentElement === tc\.root/);
  // The popover's own table rows and deeper plugin-card tables keep their behavior.
  assert.match(clientSrc, /\[contenteditable='true'\], \[data-msg-smart-card\]/);
  assert.match(clientSrc, /const text = \(fieldRow\.innerText \|\| fieldRow\.textContent \|\| ""\)/);
  // A multiline value's own <pre> keeps the line-level handler (no whole-parameter quote).
  assert.match(clientSrc, /!fieldRow\.querySelector\("pre"\)/);
  assert.match(clientSrc, /paragraphId: `field:\$\{pid\}:\$\{rowIndex\}`/);
});

test("the header preview text opens the popover without hijacking the toggle", () => {
  assert.match(clientSrc, /const toolHeader = t && t\.closest \? t\.closest\("button"\) : null;/);
  // Only the card's own header button qualifies; its sibling/body buttons keep their behavior.
  assert.match(clientSrc, /tc\.button === toolHeader/);
  // Text hit-test: name / padding / duration / chevron keep the card's own toggle.
  assert.match(clientSrc, /pointInText\(tc\.previewSpan, e\.clientX, e\.clientY\)/);
  assert.match(clientSrc, /range\.selectNodeContents\(el\)/);
  // Header text is a non-line anchor rendered as a fixed layer, like pre/diff lines.
  assert.match(clientSrc, /paragraphId: `tool:\$\{tc\.root\.__aitiToolId/);
  assert.match(clientSrc, /float: true, \/\/ 行头不是行级元素，但仍钉在预览下方浮层/);
});

test("every card click path records the card and its fold state for the popover", () => {
  // The first-row fold action exists only for tool cards: the popover resolves the host
  // from the clicked element (header preview / body line / param row / diff cell) and reads
  // the state the header renders — core's expanded-set memory stays authoritative.
  assert.match(clientSrc, /const toolHost = toolCallOf\(info\.element\);/);
  assert.match(clientSrc, /toolExpanded: toolHost \? readToolCardExpanded\(toolHost\.root\) : false/);
});
