#!/usr/bin/env node
/**
 * markdown-docx 本地补丁（幂等，可重复执行）：给 MarkdownDocxOptions 增加
 * `tableColumnWidths` 回调，让 Word 导出可以按内容分配表格列宽。
 *
 * 背景：markdown-docx 1.7.x 的 renderTable 对所有列写死等宽
 * （`columnWidths: header.map(() => 100/n*100)`）。当一列是长标题、另一列是
 * 超长列表/代码时，等宽会把行高撑大数倍。补丁后由 export-docx.ts 按
 * "每列自然宽度 + 不可断词下限 + 估算总高度最小" 给出列宽比例。
 *
 * 由 tools/build-client.mjs 在 vite 构建前自动调用：
 *   node tools/patch-markdown-docx.mjs
 *
 * 约束：只匹配 markdown-docx 1.7.x 的 dist 文本；版本不符时跳过并警告
 * （导出功能仍可用，表格退回等宽列），绝不静默改坏不认识的文件。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// renderTable 里接入回调：默认行为与原实现完全一致。
const RENDER_OLD = [
  "\tconst defaultColumnWidth = 100 / block.header.length * 100;",
].join("\n");
const RENDER_NEW = [
  "\tconst defaultColumnWidth = 100 / block.header.length * 100;",
  "\tconst customWidths = typeof render.options.tableColumnWidths === \"function\" ? render.options.tableColumnWidths(block) : null;",
  "\tconst columnWidths = Array.isArray(customWidths) && customWidths.length === block.header.length && customWidths.every((w) => Number.isFinite(w) && w > 0) ? customWidths : block.header.map(() => defaultColumnWidth);",
].join("\n");
const GRID_OLD = "\t\tcolumnWidths: block.header.map(() => defaultColumnWidth),";
const GRID_NEW = "\t\tcolumnWidths,";

const DTS_ANCHOR = "  imageAdapter?: MarkdownImageAdapter;";
const DTS_NEW = [
  "  imageAdapter?: MarkdownImageAdapter;",
  "  /**",
  "   * Optional per-table grid column widths, in any consistent unit (the table",
  "   * is rendered at 100% width, so only the proportions matter). Return one",
  "   * positive finite number per header cell, or null/undefined for the",
  "   * default equal split.",
  "   */",
  "  tableColumnWidths?: (block: Tokens.Table) => number[] | null;",
].join("\n");

function patchDistFile(name) {
  const path = resolve(root, "node_modules", "markdown-docx", "dist", name);
  if (!existsSync(path)) return "missing";
  const src = readFileSync(path, "utf8");
  if (src.includes("tableColumnWidths")) return "already";
  if (!src.includes("defaultColumnWidth")) return "skip"; // 薄封装文件，无 renderTable
  let next = src;
  for (const [oldText, newText] of [[RENDER_OLD, RENDER_NEW], [GRID_OLD, GRID_NEW]]) {
    const first = next.indexOf(oldText);
    if (first < 0 || next.indexOf(oldText, first + 1) >= 0) return "drift";
    next = next.slice(0, first) + newText + next.slice(first + oldText.length);
  }
  writeFileSync(path, next);
  return "patched";
}

function patchDts() {
  const path = resolve(root, "node_modules", "markdown-docx", "dist", "index.d.ts");
  if (!existsSync(path)) return "missing";
  const src = readFileSync(path, "utf8");
  if (src.includes("tableColumnWidths")) return "already";
  const first = src.indexOf(DTS_ANCHOR);
  if (first < 0 || src.indexOf(DTS_ANCHOR, first + 1) >= 0) return "drift";
  writeFileSync(path, src.replace(DTS_ANCHOR, DTS_NEW));
  return "patched";
}

export function applyMarkdownDocxPatch({ warn = console.warn, log = console.log } = {}) {
  const pkg = resolve(root, "node_modules", "markdown-docx", "package.json");
  if (!existsSync(pkg)) {
    log("[aiti-editor] markdown-docx 未安装，跳过补丁");
    return true;
  }
  const version = JSON.parse(readFileSync(pkg, "utf8")).version || "";
  if (!/^1\.7\.\d+/.test(version)) {
    warn("[aiti-editor] markdown-docx@" + version + " 与补丁目标 (1.7.x) 不一致，跳过；Word 导出表格将保持等宽列");
    return true;
  }
  const results = {};
  for (const name of ["index.mjs", "index.cjs", "index.node.mjs", "index.node.cjs"]) {
    results[name] = patchDistFile(name);
    if (results[name] === "drift") {
      warn("[aiti-editor] markdown-docx/dist/" + name + " 内容与补丁不匹配，放弃补丁；Word 导出表格将保持等宽列");
      return false;
    }
  }
  results["index.d.ts"] = patchDts();
  if (results["index.d.ts"] === "drift") {
    warn("[aiti-editor] markdown-docx/dist/index.d.ts 内容与补丁不匹配，放弃补丁");
    return false;
  }
  const summary = Object.entries(results).filter(([, v]) => v === "patched").map(([k]) => k);
  log(summary.length ? "[aiti-editor] markdown-docx 补丁已应用: " + summary.join(", ") : "[aiti-editor] markdown-docx 补丁已就位");
  return true;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ok = applyMarkdownDocxPatch();
  process.exit(ok ? 0 : 1);
}
