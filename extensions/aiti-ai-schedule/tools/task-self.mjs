#!/usr/bin/env node
/**
 * task-self.mjs - self-management CLI for one running aiti-ai-schedule task.
 *
 * A scheduled run gets a short-lived token (workspace/self.json). This helper
 * wraps the narrow /self API so the run does not have to hand-craft HTTP or
 * shell quoting on every platform:
 *
 *   node task-self.mjs --state <workspace>/self.json show
 *   node task-self.mjs --state <workspace>/self.json memory --append "fact" --note "why"
 *   node task-self.mjs --state <workspace>/self.json prompt --file new-prompt.txt --note "why"
 *   node task-self.mjs --state <workspace>/self.json history --limit 20
 *   node task-self.mjs --state <workspace>/self.json workspace
 *
 * The server only accepts prompt/memory; enabling, approval, delivery, mode,
 * model and schedule are deliberately out of reach.
 */
import { readFileSync } from "node:fs";

const API_PATH = "/api/extensions/aiti-ai-schedule/self";

function usage(msg) {
  if (msg) console.error("✗ " + msg);
  console.error(`用法：node task-self.mjs --state <self.json> <命令> [选项]

命令：
  show                         显示任务摘要、记忆、最近运行、编辑历史、工作区
  history [--limit N]          最近运行历史（默认 10）
  memory                       显示当前记忆
  memory --append "文本"        追加记忆（也可 --append-file <路径>）
  memory --set "文本"           覆盖记忆（也可 --set-file <路径>）
  memory --clear               清空记忆
  prompt                       显示当前提示词
  prompt --set "文本"           覆盖提示词（也可 --file <路径>）
  update --patch-file <json>    高级：提交 {prompt?,memory?} 补丁
  workspace                    显示工作区路径与脚本/笔记清单

所有写操作必须带 --note "为什么改"；每次运行最多 10 次。
连接信息默认读 --state 文件（{base, token}），也可 --base/--token 直接给。`);
  process.exit(msg ? 2 : 0);
}

const argv = process.argv.slice(2);
const o = { state: "", base: "", token: "", note: "", limit: 10, append: undefined, appendFile: "", set: undefined, setFile: "", clear: false, file: "", patchFile: "" };
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const val = () => { const v = argv[++i]; if (v === undefined) usage("缺少参数值：" + a); return v; };
  if (a === "--state") o.state = val();
  else if (a === "--base") o.base = val();
  else if (a === "--token") o.token = val();
  else if (a === "--note") o.note = val();
  else if (a === "--limit") o.limit = Math.max(1, Number(val()) || 10);
  else if (a === "--append") o.append = val();
  else if (a === "--append-file") o.appendFile = val();
  else if (a === "--set") o.set = val();
  else if (a === "--set-file") o.setFile = val();
  else if (a === "--clear") o.clear = true;
  else if (a === "--file") o.file = val();
  else if (a === "--patch-file") o.patchFile = val();
  else if (a === "-h" || a === "--help") usage();
  else if (a.startsWith("--")) usage("未知选项：" + a);
  else positional.push(a);
}

if (o.state) {
  try {
    const st = JSON.parse(readFileSync(o.state, "utf8"));
    if (!o.base) o.base = st.base || "";
    if (!o.token) o.token = st.token || "";
  } catch (e) { usage("读取 --state 失败：" + (e instanceof Error ? e.message : e)); }
}
o.base = o.base || process.env.AITI_TASK_SELF_BASE || "";
o.token = o.token || process.env.AITI_TASK_SELF_TOKEN || "";
if (!o.base || !o.token) usage("缺少连接信息：--state <self.json> 或 --base/--token");
const base = o.base.replace(/\/+$/, "");
const cmd = positional[0] || "show";

async function api(method, body, query = "") {
  const url = base + API_PATH + (method === "GET" ? "?token=" + encodeURIComponent(o.token) + query : "");
  const r = await fetch(url, {
    method,
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || d.ok === false) throw new Error((d && d.error) || ("HTTP " + r.status));
  return d;
}

const getSelf = (query = "") => api("GET", undefined, query);

function note() {
  if (!o.note.trim()) usage("写操作必须带 --note \"为什么改\"");
  return o.note.trim().slice(0, 500);
}

async function post(patch) {
  const d = await api("POST", { token: o.token, patch, note: note() });
  console.log("✓ 已更新：" + (d.changed?.length ? d.changed.join(", ") : "无变化") + "（本次剩余 " + d.remaining + " 次）");
  return d;
}

function readText(inline, file, what) {
  if (inline !== undefined) return inline;
  if (file) return readFileSync(file, "utf8");
  usage(what + "：给 --set/--append 文本或 --*-file <路径>");
}

function fmtTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString("zh-CN", { hour12: false });
}

function fmtMs(ms) {
  if (ms === undefined || ms === null) return "";
  return ms < 1000 ? ms + "ms" : Math.round(ms / 100) / 10 + "s";
}

function printRuns(runs, limit) {
  const list = (runs || []).slice(0, limit);
  if (!list.length) { console.log("（暂无运行记录）"); return; }
  for (const r of list) {
    const detail = String(r.error || r.text || "").replace(/\s+/g, " ").slice(0, 140);
    console.log(`- ${fmtTime(r.at)}  ${r.status}${r.ms != null ? "  " + fmtMs(r.ms) : ""}${detail ? "  " + detail : ""}`);
  }
}

function printTask(t) {
  console.log(`任务：${t.name}  (id=${t.id})`);
  console.log(`状态：${t.enabled ? "启用" : "停用"} · 模式 ${t.mode} · 已跑 ${t.runCount} 次 · 自管理 ${t.selfEvolve ? "开" : "关"}`);
  console.log(`上次：${t.lastStatus || "未跑"} ${fmtTime(t.lastRunAt)}${t.lastError ? " · " + t.lastError : ""}`);
  console.log(`下次：${fmtTime(t.nextRunAt)}`);
}

function printMemory(m) {
  const mem = m || "";
  console.log(`[记忆 ${mem.length}/16384 字符]`);
  console.log(mem || "（空）");
}

async function main() {
  if (cmd === "show") {
    const d = await getSelf();
    printTask(d.task);
    printMemory(d.task.memory);
    console.log("\n[最近运行]");
    printRuns(d.runs, 5);
    console.log("\n[编辑历史]");
    if (!d.edits?.length) console.log("（暂无）");
    for (const e of d.edits || []) {
      const fields = Object.keys(e.after || {}).join(", ");
      console.log(`- ${fmtTime(e.at)}  ${e.source}  ${fields}${e.note ? "  · " + e.note : ""}`);
    }
    console.log(`\n[工作区] ${d.workspace?.dir || ""}`);
    for (const s of d.workspace?.scripts || []) console.log(`- scripts/${s.name} (${s.size}B)${s.head ? "  " + s.head : ""}`);
    for (const n of d.workspace?.notes || []) console.log(`- notes/${n.name} (${n.size}B)`);
    return;
  }

  if (cmd === "history") {
    const d = await getSelf("&runs=" + o.limit);
    printRuns(d.runs, o.limit);
    return;
  }

  if (cmd === "workspace") {
    const d = await getSelf();
    console.log(d.workspace?.dir || "");
    for (const s of d.workspace?.scripts || []) console.log(`scripts/${s.name} (${s.size}B)${s.head ? "  " + s.head : ""}`);
    for (const n of d.workspace?.notes || []) console.log(`notes/${n.name} (${n.size}B)`);
    return;
  }

  if (cmd === "memory") {
    if (o.clear) { await post({ memory: "" }); return; }
    if (o.set !== undefined || o.setFile || o.append !== undefined || o.appendFile) {
      if ((o.set !== undefined || o.setFile) && (o.append !== undefined || o.appendFile)) usage("--set 与 --append 不能同时用");
      if (o.set !== undefined || o.setFile) {
        await post({ memory: readText(o.set, o.setFile, "memory --set") });
        return;
      }
      const text = readText(o.append, o.appendFile, "memory --append");
      const d = await getSelf();
      const cur = String(d.task?.memory || "").replace(/\s+$/, "");
      await post({ memory: (cur ? cur + "\n" : "") + text });
      return;
    }
    const d = await getSelf();
    printMemory(d.task.memory);
    return;
  }

  if (cmd === "prompt") {
    if (o.set !== undefined || o.file) { await post({ prompt: readText(o.set, o.file, "prompt") }); return; }
    const d = await getSelf();
    console.log(d.task.prompt || "（空）");
    return;
  }

  if (cmd === "update") {
    if (!o.patchFile) usage("update 需要 --patch-file <json>");
    const patch = JSON.parse(readFileSync(o.patchFile, "utf8"));
    await post(patch);
    return;
  }

  usage("未知命令：" + cmd);
}

main().catch((e) => {
  console.error("✗ " + (e instanceof Error ? e.message : e));
  process.exitCode = 1;
});
