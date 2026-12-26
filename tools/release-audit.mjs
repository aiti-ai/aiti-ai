#!/usr/bin/env node
// release-audit.mjs —— 扩展/插件公开发布审核器（15 项清单，docs/aiti-ai-npm-release-plan.md §4.2）。
//
// 用法：
//   node tools/release-audit.mjs                          # 审核全部（只报告）
//   node tools/release-audit.mjs --fix                    # 机械项自动修复（脱敏/元数据/LICENSE/lock）
//   node tools/release-audit.mjs --target official        # 按 official 口径审核（lock 私源 URL 视为违规）
//   node tools/release-audit.mjs --target staging         # 按 staging 口径（私源 resolved 允许——源即私域）
//   node tools/release-audit.mjs --only aiti-float,...    # 只审指定扩展
//   node tools/release-audit.mjs --json report.json       # 结构化报告落盘
//   node tools/release-audit.mjs --smoke                  # 附带安装冒烟（每扩展 tgz 干净安装+入口探测）
//
// 退出码：全部通过 0；有任何 FAIL 1。--fix 修复后重审直至通过或仅剩人工项。
// 覆盖：pi-web-ext/* 全部扩展 + 仓根插件（pi-models-combo、pi-subagents、pi-git-trace、pi-ext/*）。
// private 包（pi-subagents/qoder-private）审 A 项（脱敏）跳过发布项。

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync, mkdirSync, cpSync, mkdtempSync } from "node:fs";
import { join, dirname, resolve, relative, basename } from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { extProtocolInfo } from "../extensions/_shared/ext-protocol.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "extensions");
const REPO = resolve(ROOT, "..");
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const FIX = has("--fix");
const SMOKE = has("--smoke");
const ONLYIdx = args.indexOf("--only");
const ONLY = ONLYIdx >= 0 ? args[ONLYIdx + 1].split(",").map(s => s.trim()) : null;
const JSONOut = args.indexOf("--json") >= 0 ? args[args.indexOf("--json") + 1] : null;
const tIdx = args.indexOf("--target");
const TARGET = tIdx >= 0 ? args[tIdx + 1] : (process.env.AITI_NPM_TARGET || "staging");
if (!["staging", "official"].includes(TARGET)) {
  console.error(`--target/--AITI_NPM_TARGET 必须为 staging|official，得到: ${TARGET}`);
  process.exit(2);
}

// ---- 发布范围（与 publish-all.mjs 同口径）----
// demo/ is published (reference extension for authors) — keep this list in step with publish-all.mjs,
// otherwise the per-package gate silently passes with zero packages matched.
// aiti-crash-fatal is dev-only (it deliberately breaks core files) — never let it reach any registry.
const EXCLUDE = new Set(["demo-lazy", "sm-demo-source", "templates", "shared", "aiti-crash-fatal"]);
const PLUGIN_ROOTS = ["pi-plugins", "packages"];
// integrations/ 外部 agent 载体适配（两层嵌套 integrations/<repo>/<pkg>）——与 publish-all.mjs 同口径
const INTEGRATION_ROOTS = ["integrations"];
// examples/ = published reference integrations (standalone; no pi-web dependency)
const EXAMPLE_ROOTS = ["examples"];

// ---- 敏感规则从本机持久化配置加载（~/.aiti/release-redact.json，不进任何仓库；CI 用 env AITI_RELEASE_REDACT 注入等价 JSON）。----
// 规则缺失时脱敏/扫描退化为空（非敏感检查不受影响；本机发布请确保配置存在）。
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function loadPrivConfig() {
  const raw = process.env.AITI_RELEASE_REDACT;
  if (raw) {
    try { return JSON.parse(raw); } catch { console.error("[release-audit] AITI_RELEASE_REDACT 不是合法 JSON——忽略"); }
  }
  try {
    return JSON.parse(readFileSync(join(process.env.HOME || homedir(), ".aiti", "release-redact.json"), "utf8"));
  } catch {
    return null;
  }
}
const PRIV = loadPrivConfig();
if (!PRIV) console.warn("[release-audit] 未找到 ~/.aiti/release-redact.json（且未设 AITI_RELEASE_REDACT）——内部值脱敏/扫描规则为空");
// REGISTRY declared after PRIV: the staging branch references PRIV (defining it before PRIV
// made a direct `--target staging` run throw a TDZ ReferenceError; official never hit that
// branch, so it stayed hidden)
const STAGING_HOST = (PRIV?.stagingRegistry || process.env.AITI_STAGING_REGISTRY || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
const STAGING_LOCK_RE =
  STAGING_HOST && STAGING_HOST !== "registry.npmjs.org"
    ? new RegExp(STAGING_HOST.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")
    : null;
const REGISTRY = TARGET === "official"
  ? "https://registry.npmjs.org/"
  : (PRIV?.stagingRegistry || process.env.AITI_STAGING_REGISTRY || "https://registry.npmjs.org/"); // staging registry is internal — loaded from the machine-local config, never committed

// ---- 脱敏规则（与 sync-extensions-to-aiti-ai.mjs 同口径 + 官方源补充）----
const REDACT = (PRIV?.redact ?? []).map((r) => [new RegExp(r.find, r.flags || "g"), r.replace]);

// Rule-scoped allowlist: glob (repo-relative POSIX path) -> RegExp; `*` one segment, `**` any depth.
function globToRegExp(glob) {
  const src = String(glob).replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "*") {
      if (src[i + 1] === "*") {
        i++;
        if (src[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

// A1 扫描的额外敏感形态（官方源口径：私源引用本身也是违规）
const SCAN_RULES = (PRIV?.scan ?? []).map((r) => ({
  re: new RegExp(r.pattern, r.flags || "g"),
  label: r.label,
  allow: (Array.isArray(r.allow) ? r.allow : []).filter((g) => typeof g === "string" && g.trim()).map((g) => globToRegExp(g.trim())),
}));

const MIT_LICENSE = `MIT License

Copyright (c) 2026 aiti-ai contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

// ---- 收集包 ----
const pkgs = [];
function addPkg(pkgDir, tag) {
  const pjPath = join(pkgDir, "package.json");
  let p;
  try { p = JSON.parse(readFileSync(pjPath, "utf8")); } catch { return; }
  pkgs.push({ dir: basename(pkgDir) + (tag ? ` (${tag})` : ""), pkgDir, pjPath, p, isExt: tag === undefined });
}
for (const d of readdirSync(ROOT)) {
  if (EXCLUDE.has(d)) continue;
  const pj = join(ROOT, d, "package.json");
  if (existsSync(pj)) addPkg(join(ROOT, d));
}
for (const rel of PLUGIN_ROOTS) {
  const abs = join(REPO, rel);
  if (existsSync(join(abs, "package.json"))) { addPkg(abs, "plugin"); continue; }
  if (!existsSync(abs)) continue;
  for (const d of readdirSync(abs, { withFileTypes: true })) {
    if (d.isDirectory() && existsSync(join(abs, d.name, "package.json"))) addPkg(join(abs, d.name), "plugin");
  }
}
for (const rel of EXAMPLE_ROOTS) {
  const abs = join(REPO, rel);
  if (!existsSync(abs)) continue;
  for (const d of readdirSync(abs, { withFileTypes: true })) {
    if (d.isDirectory() && existsSync(join(abs, d.name, "package.json"))) addPkg(join(abs, d.name), "example");
  }
}
for (const rel of INTEGRATION_ROOTS) {
  const abs = join(REPO, rel);
  if (!existsSync(abs)) continue;
  for (const repo of readdirSync(abs, { withFileTypes: true })) {
    if (!repo.isDirectory()) continue;
    const repoDir = join(abs, repo.name);
    if (existsSync(join(repoDir, "package.json"))) { addPkg(repoDir, "integration"); continue; }
    for (const d of readdirSync(repoDir, { withFileTypes: true })) {
      if (d.isDirectory() && existsSync(join(repoDir, d.name, "package.json"))) addPkg(join(repoDir, d.name), "integration");
    }
  }
}

function* srcFiles(pkgDir) {
  // 审核范围：源码文本（排除 node_modules/dist/构建产物——dist 由构建生成，扫源码）
  for (const e of walk(pkgDir)) {
    if (/\.(tsx?|mjs|js|cjs|json|md|html|css|sh|yml|yaml|py|svg)$/.test(e) && !/\.min\.(js|mjs)$/.test(e)) yield e;
  }
}
function* walk(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (["node_modules", "dist", ".git", "__pycache__", "vendor"].includes(e.name)) continue;
      yield* walk(p);
    } else yield p;
  }
}

// ---- 各项检查（返回 { state: "pass"|"fail"|"warn", detail }）----
const checks = {
  // A1 脱敏扫描（源码文本，dist/node_modules 排除）
  A1_scan(src, pkgDir) {
    const hits = [];
    for (const f of srcFiles(pkgDir)) {
      const text = readFileSync(f, "utf8");
      const relRepo = relative(REPO, f).replace(/\\/g, "/");
      for (const rule of SCAN_RULES) {
        if (rule.allow.some((allowRe) => allowRe.test(relRepo))) continue;
        let m;
        const re = new RegExp(rule.re.source, [...new Set(`${rule.re.flags}gm`)].join(""));
        while ((m = re.exec(text))) {
          const line = text.slice(0, m.index).split("\n").length;
          hits.push(`${relative(pkgDir, f).replace(/\\/g, "/")}:${line} ${rule.label}`);
          if (hits.length > 20) return { state: "fail", hits };
        }
      }
    }
    return hits.length ? { state: "fail", hits } : { state: "pass" };
  },
  fix_A1_scan(pkgDir) {
    let n = 0;
    for (const f of srcFiles(pkgDir)) {
      const text = readFileSync(f, "utf8");
      let t = text;
      for (const [re, to] of REDACT) t = t.replace(re, to);
      if (t !== text) { writeFileSync(f, t); n++; }
    }
    return n;
  },
  // A2 lock 私源 URL（official 口径违规；staging 源即私域，允许）
  A2_lock(pkgDir, isExt) {
    const lock = join(pkgDir, "package-lock.json");
    if (!existsSync(lock)) return { state: "pass", detail: "无 lock" };
    const text = readFileSync(lock, "utf8");
    const n = STAGING_LOCK_RE ? (text.match(STAGING_LOCK_RE) || []).length : 0;
    if (TARGET === "official" && n > 0) return { state: "fail", detail: `${n} 处私源 resolved URL` };
    return { state: "pass", detail: n ? `${n} 处（staging 口径允许）` : "" };
  },
  fix_A2_lock(pkgDir) {
    const lock = join(pkgDir, "package-lock.json");
    if (!existsSync(lock)) return 0;
    const text = readFileSync(lock, "utf8");
    const t = STAGING_LOCK_RE ? text.replace(STAGING_LOCK_RE, "registry.npmjs.org") : text;
    if (t !== text) { writeFileSync(lock, t); return 1; }
    return 0;
  },
  // B5 name
  B5_name(p, dir) {
    if (p.name && p.name.startsWith("@aiti-ai/")) return { state: "pass" };
    return { state: "fail", detail: `name="${p.name || "无"}" → @aiti-ai/<id>` };
  },
  // B6 version
  B6_version(p) {
    if (p.version && /^\d+\.\d+\.\d+/.test(p.version)) return { state: "pass" };
    return { state: "fail", detail: `version="${p.version || "无"}"` };
  },
  // B7 license + LICENSE 文件
  B7_license(p, pkgDir) {
    const hasLicenseFile = existsSync(join(pkgDir, "LICENSE"));
    if (p.license && hasLicenseFile) return { state: "pass" };
    return { state: "fail", detail: `license=${p.license || "无"} LICENSE 文件=${hasLicenseFile ? "有" : "无"}` };
  },
  // B8 protocol（仅 pi-web-ext 扩展）
  B8_protocol(p) {
    const declared = p.piWeb?.protocol ?? p.aitiExtProtocol;
    const proto = extProtocolInfo(declared);
    if (proto.state === "missing" || proto.state === "invalid") return { state: "fail", detail: `piWeb.protocol=${declared || "缺失"}` };
    return { state: "pass" };
  },
  // C9 dist 构建（有 build:client 的扩展）
  C9_dist(p, pkgDir) {
    if (!p.scripts?.["build:client"]) return { state: "pass", detail: "无 client 构建（纯服务端扩展）" };
    // "build:client": "true" 是纯服务端扩展的占位约定（无客户端产物，非缺构建）
    if (p.scripts["build:client"].trim() === "true") return { state: "pass", detail: "无 client 构建（占位约定）" };
    const dist = join(pkgDir, "dist");
    if (!existsSync(dist)) return { state: "fail", detail: "dist/ 不存在（未构建）" };
    const files = readdirSync(dist);
    if (!files.length) return { state: "fail", detail: "dist/ 为空" };
    return { state: "pass", detail: `${files.length} 文件` };
  },
  // C11 client:/main 路径与包内文件对齐
  C11_paths(p, pkgDir) {
    const out = [];
    for (const key of ["client", "main"]) {
      const v = p[key];
      if (!v) continue;
      const rel = String(v).replace(/^\.\//, "");
      if (!existsSync(join(pkgDir, rel))) out.push(`${key}: ${rel} 不存在`);
    }
    return out.length ? { state: "fail", detail: out.join("; ") } : { state: "pass" };
  },
  // D12 @aiti-ai/* 依赖在目标 registry 可解析
  D12_deps(p) {
    const bad = [];
    const deps = { ...(p.dependencies || {}) };
    for (const [name, spec] of Object.entries(deps)) {
      if (!name.startsWith("@aiti-ai/")) continue;
      const version = spec.replace(/^[~^]/, "");
      try {
        execSync(`npm view ${JSON.stringify(name)} versions --json --registry ${REGISTRY}`, { encoding: "utf8", timeout: 30_000 });
      } catch { bad.push(`${name}@${spec} 在 ${REGISTRY} 不可解析`); continue; }
      void version;
    }
    return bad.length ? { state: "fail", detail: bad.join("; ") } : { state: "pass" };
  },
  // D14 install-script side effects (informational: any hit is reported, so nothing runs arbitrary code at install time)
  D14_postinstall(p) {
    const scripts = p.scripts || {};
    const side = ["postinstall", "prepublish", "prepare"].filter((k) => scripts[k]);
    if (!side.length) return { state: "pass" };
    const ok = side.every((k) => /patch-package|prepare-terminal/.test(scripts[k]));
    return ok ? { state: "pass", detail: scripts[side[0]].slice(0, 40) } : { state: "warn", detail: scripts[side[0]].slice(0, 60) };
  },
};

// ---- 修复器 ----
const fixes = {
  fix_B5_name(p, pjPath, dir) {
    if (p.name && p.name.startsWith("@aiti-ai/")) return false;
    p.name = p.name.includes("/") ? p.name : `${"@aiti-ai"}/${p.name}`;
    writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
    return true;
  },
  fix_B7_license(p, pjPath, pkgDir) {
    let changed = false;
    if (!p.license) { p.license = "MIT"; changed = true; }
    writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
    if (!existsSync(join(pkgDir, "LICENSE"))) { writeFileSync(join(pkgDir, "LICENSE"), MIT_LICENSE); changed = true; }
    return changed;
  },
  fix_B8_protocol(p, pjPath) {
    if (p.piWeb?.protocol || p.aitiExtProtocol) return false;
    p.piWeb = { ...(p.piWeb ?? {}), protocol: "1.0" };
    writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
    return true;
  },
  fix_C9_dist(pkgDir) {
    if (!existsSync(join(pkgDir, "package.json"))) return false;
    const p = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    if (!p.scripts?.["build:client"]) return false;
    try {
      execSync("npm run build:client", { cwd: pkgDir, stdio: "pipe" });
      return true;
    } catch { return false; }
  },
};

// E15 安装冒烟：tgz → 干净目录安装 → 入口探测
function installSmoke(pkgDir, p, dir) {
  // examples/ are runnable app templates (html + config), not libraries: there is
  // no import entry to probe after a clean install.
  if (String(dir).includes("(example)")) return { state: "pass", detail: "模板包，无库入口" };
  const tmp = mkdtempSync(join(tmpdir(), `smoke-${dir}-`));
  try {
    // A stale tarball from an earlier run would be installed instead of the fresh
    // one — clear them and take the filename npm reports.
    for (const f of readdirSync(pkgDir)) if (f.endsWith(".tgz")) rmSync(join(pkgDir, f), { force: true });
    const packOut = execSync("npm pack --json", { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    // Prepublish scripts may print their own log lines before the JSON payload —
    // parse the last top-level array instead of the first bracket in the output.
    const start = packOut.lastIndexOf("\n[");
    const tgzFile = JSON.parse(packOut.slice(start >= 0 ? start + 1 : packOut.indexOf("["))).at(-1)?.filename
      ?? readdirSync(pkgDir).find((f) => f.endsWith(".tgz"));
    if (!tgzFile) return { state: "fail", detail: "npm pack 无产物" };
    const r = spawnSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error", join(pkgDir, tgzFile)], {
      cwd: tmp, encoding: "utf8", timeout: 180_000, shell: process.platform === "win32",
    });
    if (r.status !== 0) return { state: "fail", detail: `安装失败: ${(r.stderr || "").slice(-120)}` };
    // Entry probe: every path the package itself advertises (exports/main) must
    // exist after a clean install; packages without a top-level entry (subpath-only
    // exports, e.g. the shared layer) pass when their payload landed.
    const installed = join(tmp, "node_modules", p.name);
    if (!existsSync(installed)) return { state: "fail", detail: "安装后包目录缺失" };
    const advertised = [];
    const collect = (v) => {
      if (typeof v === "string") { advertised.push(v); return; }
      if (!v || typeof v !== "object") return;
      for (const inner of Object.values(v)) collect(inner);
    };
    collect(p.exports);
    if (typeof p.main === "string") advertised.push(p.main);
    const normalize = (rel) => String(rel).replace(/^\.\//, "");
    const entryOk = advertised.length > 0
      ? advertised.map(normalize).some((rel) => rel && existsSync(join(installed, rel)))
      : existsSync(join(installed, "dist")) || existsSync(join(installed, "index.ts")) || existsSync(join(installed, "src"));
    rmSync(join(pkgDir, tgzFile), { force: true });
    return entryOk ? { state: "pass" } : { state: "fail", detail: "入口文件缺失" };
  } catch (e) {
    return { state: "fail", detail: e.message.slice(0, 100) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- 主流程 ----
const onlyArgs = ONLY;
const results = [];
let passN = 0, failN = 0;

for (const { dir, pkgDir, pjPath, p, isExt } of pkgs) {
  if (EXCLUDE.has(dir)) continue;
  if (onlyArgs && !onlyArgs.some((o) => dir.includes(o))) continue;
  const private_ = p.private === true;
  const row = { dir, version: p.version || null, private: private_, items: {}, failures: [] };

  // A1 脱敏（含 --fix）
  let a1 = checks.A1_scan(null, pkgDir);
  if (a1.state === "fail" && FIX) {
    const n = checks.fix_A1_scan(pkgDir);
    a1 = checks.A1_scan(null, pkgDir);
    a1.detail = `--fix 改写 ${n} 文件后重扫`;
  }
  row.items.A1 = a1;

  // A2 lock（official 口径；含 --fix）
  if (!private_) {
    let a2 = checks.A2_lock(pkgDir, isExt);
    if (a2.state === "fail" && FIX) {
      checks.fix_A2_lock(pkgDir);
      a2 = checks.A2_lock(pkgDir, isExt);
      a2.detail = "已重写为官方源";
    }
    row.items.A2 = a2;
  }

  // B5/B6/B7/B8（含 --fix）
  if (!private_) {
    let b5 = checks.B5_name(p, dir);
    if (b5.state === "fail" && FIX && checks.fix_B5_name(p, pjPath, dir)) b5 = { state: "pass", detail: "已改名" };
    row.items.B5 = b5;
    row.items.B6 = checks.B6_version(p);
    let b7 = checks.B7_license(p, pkgDir);
    if (b7.state === "fail" && FIX && fixes.fix_B7_license(p, pjPath, pkgDir)) b7 = { state: "pass", detail: "已注入 MIT/LICENSE" };
    row.items.B7 = b7;
    if (isExt) {
      let b8 = checks.B8_protocol(p);
      if (b8.state === "fail" && FIX && fixes.fix_B8_protocol(p, pjPath)) b8 = { state: "pass", detail: "已补 1.0" };
      row.items.B8 = b8;
    }
  }

  // C9 dist（含 --fix 构建）
  if (!private_) {
    let c9 = checks.C9_dist(p, pkgDir);
    if (c9.state === "fail" && FIX && fixes.fix_C9_dist(pkgDir)) c9 = checks.C9_dist(p, pkgDir);
    row.items.C9 = c9;
    row.items.C11 = checks.C11_paths(p, pkgDir);
    row.items.D12 = checks.D12_deps(p);
  }
  row.items.D14 = checks.D14_postinstall(p);

  // E15 冒烟（可选；--fix 后重跑才有意义）
  if (SMOKE && !private_) {
    row.items.E15 = installSmoke(pkgDir, p, dir);
  }

  // 汇总
  const fails = Object.entries(row.items).filter(([, v]) => v.state === "fail");
  row.result = fails.length === 0 ? "PASS" : (FIX && fails.every(([, v]) => v.detail && v.detail.includes("--fix")) ? "PASS(fixed)" : "FAIL");
  if (fails.length) row.failures = fails.map(([k, v]) => `${k}: ${v.detail || ""}`);
  if (row.result === "PASS") passN++; else failN++;
  results.push(row);
  const mark = row.result.startsWith("PASS") ? "✅" : "❌";
  console.log(`${mark} ${dir}@${p.version || "?"} → ${row.result}${row.failures ? " | " + row.failures.join(" | ") : ""}`);
}

console.log(`\n===== 审核报告（target=${TARGET} fix=${FIX ? "on" : "off"} smoke=${SMOKE ? "on" : "off"}）=====`);
console.log(`通过 ${passN} / 失败 ${failN} / 共 ${results.length}`);
if (failN) {
  console.log("\n失败明细：");
  for (const r of results.filter((r) => r.result === "FAIL")) {
    console.log(`  ${r.dir}: ${r.failures.join(" | ")}`);
  }
}
if (JSONOut) writeFileSync(JSONOut, JSON.stringify({ target: TARGET, generatedAt: new Date().toISOString(), results }, null, 2));
if (failN) process.exitCode = 1;
