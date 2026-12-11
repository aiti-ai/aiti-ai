// export-rules — single source of truth export: defaults.mjs -> JSON for the Java/Rust ports.
//   data/default-rules.json                          (reviewed snapshot)
//   java/src/main/resources/pw/aiti/ttspolyphone/default-rules.json
//   rust/src/defaults.json
// Run after editing defaults.mjs: `npm run export-rules`, then commit the updated JSON files.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const { DEFAULT_RULES } = await import(join(pkg, "defaults.mjs"));

const json = JSON.stringify(DEFAULT_RULES, null, 2) + "\n";
const targets = [
  join(pkg, "data", "default-rules.json"),
  join(pkg, "java", "src", "main", "resources", "pw", "aiti", "ttspolyphone", "default-rules.json"),
  join(pkg, "rust", "src", "defaults.json"),
];
for (const t of targets) {
  mkdirSync(dirname(t), { recursive: true });
  writeFileSync(t, json, "utf8");
}
console.log(`exported ${DEFAULT_RULES.length} rules -> ${targets.length} files`);
