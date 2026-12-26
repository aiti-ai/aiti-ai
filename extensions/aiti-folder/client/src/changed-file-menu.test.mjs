/**
 * aiti-folder changed-file rows: same menu rules as the host file explorer.
 *
 * Source pins cover wiring that needs a DOM; the path behavior is exercised through the
 * shared normSlash helper consumed by the changed-row target.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normSlash } from "./lib.ts";

const source = await readFile(new URL("./folder-browser.tsx", import.meta.url), "utf8");

test("changed rows normalize Git's Windows paths before opening or deleting", () => {
  assert.equal(normSlash("C:\\repo\\src\\a.ts"), "C:/repo/src/a.ts");
  assert.match(source, /const normalizedPath = normSlash\(st\.filePath\) \|\| st\.filePath;/);
  assert.match(source, /const missing = st\.status === "deleted";/);
  assert.match(source, /const openRow = \(\) => \{[^\n]*onOpenFile\(targetPath\)/);
  assert.match(source, /<FileOpsMenu[^>]*filePath=\{targetPath\}[^>]*changed missing=\{missing\}/);
});

test("changed-file menu omits Rename/Download; a deleted file keeps path and Git actions", () => {
  assert.match(source, /const gone = !!changed && !!missing;/);
  assert.match(source, /const showDownload = !changed && !isDir && !missing;/);
  assert.match(source, /const showOrganize = !gone && \(!changed \|\| \(!!onTrash && !missing\)\);/);
  assert.match(source, /\.\.\.\(!changed \? \[\{ key:"rn", title: tt\("files\.rename"\)/);
  assert.match(source, /gone \? null : menuActionRow\("row-browse"/);
  assert.match(source, /gone \? null : menuActionRow\("row-window"/);
  assert.match(source, /showDownload \? menuSep\("s-exp"\) : null/);
  assert.match(source, /!gone \? menuItem\(<MiMove\/>/);
});

test("menus keep the browser context menu for text fields and stop row reopening", () => {
  assert.doesNotMatch(source, /copyTextToClipboard/);
  assert.match(source, /import \{ copyText \} from "@aiti-ai\/ext-shared\/clipboard";/);
  assert.match(source, /function stopMenuContextMenu\(e: any\) \{[\s\S]*?if \(!field\) e\.preventDefault\(\);/);
  assert.equal((source.match(/onContextMenu=\{stopMenuContextMenu\}/g) || []).length, 2);
});
