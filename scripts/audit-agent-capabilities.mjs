#!/usr/bin/env node
/**
 * Manual agent-capability audit (no gate, no CI, no startup hook).
 *
 *   node scripts/audit-agent-capabilities.mjs --root . --snapshot
 *   node scripts/audit-agent-capabilities.mjs --root . --report
 *   node scripts/audit-agent-capabilities.mjs --root . --compare
 *   node scripts/audit-agent-capabilities.mjs --root . --json > /tmp/caps.json
 *
 * Reads every aiti-*-agent extension under <root>/extensions with a package.json and
 * extracts capability object literals via the TypeScript AST:
 *   - `const *_CAPABILITIES(_BASE)? = {...}`
 *   - `capabilities: {...}`
 *   - `maxCapabilities: {...} | <expression>`
 *   - `capabilityGates: [...]`
 *
 * Skips node_modules, dist, tools, client and test/fixture files, matching the
 * existing _shared contract test's scan scope.
 */

import { createRequire } from "node:module";
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const BASELINE_FILE = "scripts/agent-capability-baseline.json";
const SKIP_DIRS = new Set(["node_modules", "dist", "tools", "client", "__fixtures__", "fixtures"]);
const CAP_VAR = /CAPABILITIES(_BASE)?$/;
const CAP_PROPS = new Set(["capabilities", "maxCapabilities", "capabilityGates"]);

function parseArgs(argv) {
  const args = { root: process.cwd(), snapshot: false, report: false, compare: false, json: false, matrix: false, out: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") args.root = resolve(argv[++i]);
    else if (a === "--snapshot") args.snapshot = true;
    else if (a === "--report") args.report = true;
    else if (a === "--compare") args.compare = true;
    else if (a === "--json") args.json = true;
    else if (a === "--matrix") args.matrix = true;
    else if (a === "--out") args.out = resolve(argv[++i]);
    else if (a === "--baseline") args.baseline = resolve(argv[++i]);
    else if (a === "--help" || a === "-h") {
      console.log("usage: audit-agent-capabilities.mjs [--root <aiti-ai>] [--snapshot|--report|--compare|--json] [--baseline <file>]");
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return args;
}

function listTsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) out.push(...listTsFiles(path));
    else if ((name.endsWith(".ts") || name.endsWith(".tsx")) && !/\.test\./.test(name)) out.push(path);
  }
  return out;
}

function listAgentExtensions(root) {
  const extRoot = join(root, "extensions");
  return readdirSync(extRoot)
    .filter((name) => name.startsWith("aiti-") && name.endsWith("-agent"))
    .filter((name) => statSync(join(extRoot, name)).isDirectory())
    .filter((name) => existsSync(join(extRoot, name, "package.json")))
    .sort();
}

function oneLine(text) {
  return text.replace(/\s+/g, " ").trim();
}

function valueOf(node, sf) {
  if (node.kind === ts.SyntaxKind.TrueKeyword) return "true";
  if (node.kind === ts.SyntaxKind.FalseKeyword) return "false";
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return JSON.stringify(node.text);
  if (ts.isNumericLiteral(node)) return node.text;
  return oneLine(node.getText(sf));
}

/** Property name of a declaration, or null. */
function propName(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  return null;
}

function readObject(node, sf) {
  if (!ts.isObjectLiteralExpression(node)) return null;
  const entries = {};
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = propName(prop.name);
      if (name !== null) entries[name] = valueOf(prop.initializer, sf);
    } else if (ts.isSpreadAssignment(prop)) {
      const spread = `...${oneLine(prop.expression.getText(sf))}`;
      entries["..."] = entries["..."] ? `${entries["..."].replace(/^\.\.\./, "")} | ${spread}` : spread;
    }
  }
  return entries;
}

function readCapabilityExpression(node, sf) {
  const object = readObject(node, sf);
  if (object) return { kind: "object", entries: object };
  return { kind: "expression", expression: oneLine(node.getText(sf)) };
}

function extractFromFile(file, root) {
  const source = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found = [];
  const rel = relative(root, file);

  function record(label, node) {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    // `[...] as const` / `satisfies` hides the array literal one level down.
    const unwrapped = ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? node.expression : node;
    if (label === "capabilityGates" && ts.isArrayLiteralExpression(unwrapped)) {
      const gates = unwrapped.elements.flatMap((element) => {
        const entry = readObject(element, sf);
        if (!entry || typeof entry.key !== "string") return [];
        return [{
          key: entry.key.replace(/^"|"$/g, ""),
          ...(entry.reason ? { reason: entry.reason.replace(/^"|"$/g, "") } : {}),
          ...(entry.probe ? { probe: entry.probe.replace(/^"|"$/g, "") } : {}),
        }];
      });
      found.push({ label, file: rel, line, kind: "gates", gates });
      return;
    }
    found.push({ label, file: rel, line, ...readCapabilityExpression(node, sf) });
  }

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && CAP_VAR.test(node.name.text) && node.initializer) {
      record(node.name.text, node.initializer);
    }
    if (ts.isPropertyAssignment(node)) {
      const name = propName(node.name);
      if (name !== null && CAP_PROPS.has(name)) record(name, node.initializer);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

function unionOf(objects) {
  const union = {};
  for (const object of objects) {
    if (object.kind !== "object") continue;
    for (const [key, value] of Object.entries(object.entries)) {
      if (key === "...") continue;
      (union[key] ??= new Set()).add(value);
    }
  }
  const out = {};
  for (const key of Object.keys(union).sort()) out[key] = [...union[key]].sort();
  return out;
}

function snapshot(root) {
  const extensions = {};
  for (const ext of listAgentExtensions(root)) {
    const dir = join(root, "extensions", ext);
    const objects = listTsFiles(dir).flatMap((file) => extractFromFile(file, root));
    const gates = objects.flatMap((object) => object.kind === "gates" ? object.gates : []);
    extensions[ext] = { objects, union: unionOf(objects), ...(gates.length ? { gates } : {}) };
  }
  return { version: 1, baselineOf: "aiti-ai/extensions/*-agent capability declarations", extensions };
}

function printReport(data) {
  for (const [ext, entry] of Object.entries(data.extensions)) {
    const trueKeys = Object.entries(entry.union).filter(([, values]) => values.some((v) => v === "true")).map(([k]) => k);
    const nonLiteral = Object.entries(entry.union).filter(([, values]) => values.some((v) => v !== "true" && v !== "false"));
    console.log(`\n## ${ext}`);
    console.log(`  objects: ${entry.objects.length}`);
    console.log(`  true:    ${trueKeys.join(", ") || "(none)"}`);
    if (nonLiteral.length) {
      console.log(`  dynamic:`);
      for (const [key, values] of nonLiteral) console.log(`    ${key} = ${values.join(" | ")}`);
    }
    const spreadOnly = entry.objects.filter((o) => o.kind === "expression").map((o) => `${o.label} @ ${o.file}:${o.line} (${o.expression})`);
    if (spreadOnly.length) console.log(`  expression sites: ${spreadOnly.join("; ")}`);
  }
}

function diffUnion(before, after) {
  const changes = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of [...keys].sort()) {
    const a = before[key] ?? [];
    const b = after[key] ?? [];
    if (a.join("|") !== b.join("|")) changes.push({ key, before: a, after: b });
  }
  return changes;
}

function printCompare(baseline, current) {
  let total = 0;
  for (const ext of Object.keys({ ...baseline.extensions, ...current.extensions }).sort()) {
    const before = baseline.extensions[ext]?.union ?? {};
    const after = current.extensions[ext]?.union ?? {};
    const changes = diffUnion(before, after);
    if (!changes.length) continue;
    console.log(`\n## ${ext}`);
    for (const c of changes) {
      total += 1;
      console.log(`  ${c.key}: ${c.before.join(" | ") || "(absent)"}  ->  ${c.after.join(" | ") || "(absent)"}`);
    }
  }
  if (!total) console.log("no capability drift against the baseline");
  else console.log(`\n${total} drifted key(s) — review each one before accepting`);
}

function renderMatrix(data) {
  const lines = [];
  lines.push("# Agent 能力矩阵（自动生成）", "", "> 由 `node scripts/audit-agent-capabilities.mjs --matrix` 生成，勿手改。", "");
  lines.push("## 汇总", "", "| 扩展 | 能力对象 | 声明为 true 的能力 | 运行时门控 | 动态表达式 |", "|---|---|---|---|---|");
  for (const [ext, entry] of Object.entries(data.extensions)) {
    const trueKeys = Object.entries(entry.union).filter(([, v]) => v.includes("true")).map(([k]) => `\`${k}\``).join(" ");
    const gates = (entry.gates ?? []).map((g) => `\`${g.key}\`${g.probe ? ` (${g.probe})` : ""}`).join(" ");
    const dynamic = Object.entries(entry.union).filter(([, v]) => v.some((x) => x !== "true" && x !== "false")).map(([k, v]) => `\`${k}\` = ${v.join(" / ")}`).join("; ");
    lines.push(`| ${ext} | ${entry.objects.filter((o) => o.kind !== "gates").length} | ${trueKeys || "—"} | ${gates || "—"} | ${dynamic || "—"} |`);
  }
  lines.push("", "## 明细", "");
  for (const [ext, entry] of Object.entries(data.extensions)) {
    lines.push(`### ${ext}`, "");
    for (const object of entry.objects) {
      if (object.kind === "gates") {
        lines.push(`- \`${object.file}:${object.line}\` capabilityGates: ${object.gates.map((g) => `${g.key}${g.probe ? ` [${g.probe}]` : ""}`).join(", ")}`);
      } else if (object.kind === "object") {
        const entries = Object.entries(object.entries).map(([k, v]) => `${k}=${v}`).join(", ");
        lines.push(`- \`${object.file}:${object.line}\` ${object.label}: ${entries}`);
      } else {
        lines.push(`- \`${object.file}:${object.line}\` ${object.label}: ${object.expression}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const current = snapshot(args.root);
  const baselinePath = args.baseline ?? join(args.root, BASELINE_FILE);

  if (args.json) {
    console.log(JSON.stringify(current, null, 2));
    return;
  }
  if (args.matrix) {
    const text = renderMatrix(current);
    if (args.out) {
      writeFileSync(args.out, text);
      console.log(`matrix written: ${args.out}`);
    } else {
      process.stdout.write(text);
    }
    return;
  }
  if (args.snapshot) {
    writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`snapshot written: ${baselinePath}`);
    return;
  }
  if (args.compare) {
    if (!existsSync(baselinePath)) {
      console.error(`no baseline at ${baselinePath}; run --snapshot first`);
      process.exit(1);
    }
    printCompare(JSON.parse(readFileSync(baselinePath, "utf8")), current);
    return;
  }
  printReport(current);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
