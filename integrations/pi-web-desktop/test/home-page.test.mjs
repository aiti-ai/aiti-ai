import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOME_PAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "home.html");
const html = readFileSync(HOME_PAGE, "utf8");

function dictOf(name) {
  const match = html.match(new RegExp(`var L = ${name} \\? \\{([\\s\\S]*?)\\n  \\} : \\{`));
  assert.ok(match, `the ${name} dictionary block was found`);
  return match[1];
}

const zhBlock = dictOf("zh");
const enBlock = html.match(/\} : \{([\s\S]*?)\n  \};/)[1];

test("every referenced i18n key exists in both dictionaries", () => {
  const keys = new Set();
  for (const [, key] of html.matchAll(/data-i18n(?:-ph)?="([^"]+)"/g)) keys.add(key);
  for (const [, key] of html.matchAll(/\bL\.([A-Za-z_][A-Za-z0-9_]*)/g)) keys.add(key);
  for (const hint of ["desktop", "dev", "prod"]) keys.add(`hint_${hint}`);
  for (const key of keys) {
    const pattern = new RegExp(`\\b${key}\\s*:`, "m");
    assert.match(zhBlock, pattern, `zh dictionary misses "${key}"`);
    assert.match(enBlock, pattern, `en dictionary misses "${key}"`);
  }
});

test("static text carries an i18n key, so no untranslated copy is left behind", () => {
  // Only static markup (the script block builds its own strings from the dict).
  const markup = html.replace(/<script>[\s\S]*?<\/script>/, "");
  const bare = [...markup.matchAll(/<(?:button|h2|span)(?:\s[^>]*)?>([^<>]+)<\/(?:button|h2|span)>/g)]
    .map((match) => match[1].trim())
    .filter((text) => text && text !== "…");
  assert.ok(bare.length >= 10, `found static texts to check (got ${bare.length})`);
  for (const text of bare) {
    const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(markup, new RegExp(`data-i18n="[^"]*">${escaped}<`), `"${text}" has no data-i18n key`);
  }
});
