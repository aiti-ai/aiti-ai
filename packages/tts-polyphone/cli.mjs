#!/usr/bin/env node
// tts-polyphone CLI — rewrite Chinese text for TTS synthesis (polyphone disambiguation).
//
//   echo "一行代码快速演示" | npx @aiti-ai/tts-polyphone  // cjk-ok
//   npx @aiti-ai/tts-polyphone input.txt -o spoken.txt
//   npx @aiti-ai/tts-polyphone --no-defaults --rules my-rules.json input.txt
//   npx @aiti-ai/tts-polyphone --validate my-rules.json
//   npx @aiti-ai/tts-polyphone --list-defaults
//
// Exit codes: 0 ok · 1 usage/IO error · 2 rule validation failed.
import { readFileSync, statSync, existsSync } from "node:fs";
import { applyRules, mergeRules, validateRules, applyPolyphone, DEFAULT_RULES } from "./index.mjs";

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0.2.0";
  }
})();

function usage(code = 0) {
  const out = `tts-polyphone v${VERSION} — Chinese TTS polyphone disambiguation (same-pronunciation rewriting)

Usage:
  echo "一行代码快速演示" | npx @aiti-ai/tts-polyphone          # stdin -> stdout
  npx @aiti-ai/tts-polyphone input.txt                          # file -> stdout
  npx @aiti-ai/tts-polyphone input.txt -o spoken.txt            # file -> file
  npx @aiti-ai/tts-polyphone --no-defaults --rules rules.json in.txt
  npx @aiti-ai/tts-polyphone --validate rules.json              # validate a rules file
  npx @aiti-ai/tts-polyphone --list-defaults                    # print built-in rules (JSON)

Options:
  --rules <file>     extra rules (JSON array of {from,to,regex?,note?}); applied after defaults
  --no-defaults      disable the built-in default table (use only --rules)
  -o, --out <file>   write result to a file instead of stdout
  --json             output JSON { input, output, applied } instead of plain text
  --validate <file>  validate a rules file; warnings printed to stderr; exit 2 on errors
  --list-defaults    print the built-in default rules as JSON
  -h, --help         this help
  -V, --version      version

Rules shape: { "from": "老本行", "to": "老本航" }  (same-sound, same-tone stand-ins;
audio-only rewriting — never apply the result to text you display).`;
  (code === 0 ? console.log : console.error)(out);
  process.exit(code);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", reject);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  let rulesFile = null;
  let outFile = null;
  let noDefaults = false;
  let asJson = false;
  let validateFile = null;
  let listDefaults = false;
  const inputs = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") usage(0);
    else if (a === "-V" || a === "--version") { console.log(VERSION); return; }
    else if (a === "--no-defaults") noDefaults = true;
    else if (a === "--json") asJson = true;
    else if (a === "--list-defaults" || a === "--list") { listDefaults = true; }
    else if (a === "--rules") { rulesFile = argv[++i]; if (!rulesFile) usage(1); }
    else if (a === "-o" || a === "--out") { outFile = argv[++i]; if (!outFile) usage(1); }
    else if (a === "--validate") { validateFile = argv[++i]; if (!validateFile) usage(1); }
    else if (a === "--") inputs.push(...argv.slice(i + 1)), (i = argv.length);
    else if (a.startsWith("-")) { console.error(`unknown option: ${a}`); usage(1); }
    else inputs.push(a);
  }

  const { writeFile } = await import("node:fs/promises");
  const emit = async (text) => (outFile ? writeFile(outFile, text, "utf8") : process.stdout.write(text));

  if (listDefaults) {
    await emit(JSON.stringify(DEFAULT_RULES, null, 2) + "\n");
    return;
  }

  if (validateFile) {
    if (!existsSync(validateFile)) { console.error(`file not found: ${validateFile}`); process.exit(1); }
    let rules;
    try { rules = JSON.parse(readFileSync(validateFile, "utf8")); } catch (e) { console.error(`invalid JSON: ${e.message}`); process.exit(1); }
    if (rules && !Array.isArray(rules) && Array.isArray(rules.rules)) rules = rules.rules;
    const v = validateRules(rules);
    for (const w of v.warnings) console.error(`warning: ${w}`);
    if (v.errors.length) {
      for (const e of v.errors) console.error(`error: ${e}`);
      process.exit(2);
    }
    console.error(`ok: ${Array.isArray(rules) ? rules.length : 0} rule(s) valid`);
    return;
  }

  let userRules = [];
  if (rulesFile) {
    if (!existsSync(rulesFile)) { console.error(`file not found: ${rulesFile}`); process.exit(1); }
    let parsed;
    try { parsed = JSON.parse(readFileSync(rulesFile, "utf8")); } catch (e) { console.error(`invalid JSON in ${rulesFile}: ${e.message}`); process.exit(1); }
    if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.rules)) parsed = parsed.rules;
    if (!Array.isArray(parsed)) { console.error(`${rulesFile}: expected a JSON array of rules (or {rules:[...]})`); process.exit(1); }
    const v = validateRules(parsed);
    if (v.errors.length) { for (const e of v.errors) console.error(`error: ${e}`); process.exit(2); }
    for (const w of v.warnings) console.error(`warning: ${w}`);
    userRules = parsed;
  }

  const rules = mergeRules(noDefaults ? [] : DEFAULT_RULES, userRules);
  const rewrite = (t) => applyRules(t, rules);

  // positional inputs: files (read whole), else stdin; bare string arg counts as inline text
  let text = "";
  let inputLabel = "stdin";
  if (inputs.length) {
    const chunks = [];
    for (const inp of inputs) {
      if (existsSync(inp) && statSync(inp).isFile()) {
        chunks.push(readFileSync(inp, "utf8"));
        inputLabel = inp;
      } else {
        chunks.push(inp); // treat as inline text (single-quoted phrase)
        inputLabel = "arg";
      }
    }
    text = chunks.join("\n");
  } else if (!process.stdin.isTTY) {
    text = await readStdin();
  } else {
    usage(1);
  }

  const output = rewrite(text);
  if (asJson) {
    await emit(JSON.stringify({ input: text, output, applied: rules.length, defaults: !noDefaults, rulesFile: rulesFile || null, inputLabel }, null, 2) + "\n");
  } else {
    await emit(output);
    if (!outFile && !text.endsWith("\n")) process.stdout.write("\n");
  }
}

main().catch((e) => { console.error(e && e.message || e); process.exit(1); });
