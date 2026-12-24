// generate-rules — offline converter from community pronunciation-correction tables to
// candidate entries JSON for manual curation into defaults.mjs.
//
// Sources (committed snapshots under data/, see README for attribution):
//   data/azure-lexicon.xml      — community Azure/Edge TTS lexicon (MIT)
//   data/paddle-polyphonic.yaml — PaddleSpeech TTS frontend correction dictionary (Apache-2.0)
//
// Pipeline per entry:
//   1. word + per-char pinyin (tone digits) from the source table
//   2. contrast detection: a char whose in-word reading differs from pinyin-pro's default
//      isolated reading is the polyphone-contrast position (that is what TTS misreads)
//   3. entries without contrast are reported as skipped (engines already read them right)
//
// Same-sound stand-in characters are deliberately NOT auto-generated (pinyin-pro does not
// expose a stable pinyin->chars API; reverse-engineering its bundle is brittle). Pick stand-ins
// by hand when curating defaults.mjs; test/polyphone.test.mjs locks each stand-in's reading via
// pinyin-pro's public API.
//
// Output: JSON to stdout, e.g. `node tools/generate-rules.mjs > candidates.json`.
// Review candidates by hand, then curate defaults.mjs. Never auto-commit the output.
//
// Requires: pinyin-pro (devDependency). Run from the package root.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { pinyin } = require("pinyin-pro");

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");

// ---- parse sources ---------------------------------------------------------

function parseAzure(file) {
  const raw = readFileSync(file, "utf8");
  const out = [];
  const re = /<grapheme>([\s\S]*?)<\/grapheme>\s*<phoneme>([\s\S]*?)<\/phoneme>/g;
  let m;
  while ((m = re.exec(raw))) {
    const word = m[1].trim();
    const parts = m[2].trim().split(/\s+/); // ["zhu","1","chong","2","ba","1"]
    const py = [];
    for (let i = 0; i + 1 < parts.length; i += 2) py.push(parts[i] + parts[i + 1]);
    if (word && py.length) out.push({ word, py, source: "azure" });
  }
  return out;
}

function parsePaddle(file) {
  const raw = readFileSync(file, "utf8").replace(/^#[^\n]*\n/gm, "");
  const body = raw.slice(raw.indexOf("polyphonic:"));
  const out = [];
  const re = /^\s{2,}([^\s:]+):\s*\[([^\]]+)\]/gm;
  let m;
  while ((m = re.exec(body))) {
    const word = m[1].trim();
    const py = m[2].split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
    if (word && py.length) out.push({ word, py, source: "paddle" });
  }
  return out;
}

// ---- pinyin helpers ---------------------------------------------------------

const TONE_DIGITS = { "ā": "a1", "á": "a2", "ǎ": "a3", "à": "a4", "ē": "e1", "é": "e2", "ě": "e3", "è": "e4", "ī": "i1", "í": "i2", "ǐ": "i3", "ì": "i4", "ō": "o1", "ó": "o2", "ǒ": "o3", "ò": "o4", "ū": "u1", "ú": "u2", "ǔ": "u3", "ù": "u4", "ǖ": "v1", "ǘ": "v2", "ǚ": "v3", "ǜ": "v4" };

function toNum(syl) {
  // "shuo1" stays; tone-marked "shuō" -> "shuo1"; also normalize ü -> v
  let out = "";
  for (const ch of syl) out += TONE_DIGITS[ch] ? TONE_DIGITS[ch] : ch;
  return out.replace("ü", "v").toLowerCase();
}

function defaultReading(char) {
  // pinyin-pro isolated default, tone-number form
  try {
    return toNum(pinyin(char, { toneType: "num", type: "array", nonZh: "consecutive" })[0] || "");
  } catch {
    return "";
  }
}

// ---- main ------------------------------------------------------------------

const entries = [...parseAzure(join(dataDir, "azure-lexicon.xml")), ...parsePaddle(join(dataDir, "paddle-polyphonic.yaml"))];
const seen = new Set();
const candidates = [];
const skipped = [];

for (const { word, py, source } of entries) {
  if (seen.has(word)) continue;
  seen.add(word);
  if (py.length !== [...word].length) {
    skipped.push({ word, source, reason: "char/pinyin count mismatch" });
    continue;
  }
  const chars = [...word];
  const contrast = [];
  chars.forEach((ch, i) => {
    const def = defaultReading(ch);
    if (def && toNum(py[i]) !== def) contrast.push(i);
  });
  if (!contrast.length) {
    skipped.push({ word, source, reason: "no contrast (word reading matches default readings)" });
    continue;
  }
  candidates.push({ word, pinyin: py, contrast, source });
}

console.log(JSON.stringify({ candidates, skipped }, null, 2));
