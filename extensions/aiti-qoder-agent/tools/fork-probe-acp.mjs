#!/usr/bin/env node
/**
 * fork-probe-acp — evidence probe for the Qoder backend's whole-session fork
 * (`capabilities.forkSession`), i.e. ACP `session/fork` (unstable).
 *
 * Why a probe: `session/fork` is an unstable ACP method. A CLI that accepts it
 * must (a) advertise `agentCapabilities.sessionCapabilities.fork` at initialize,
 * (b) return a child sessionId whose transcript is a copy of the source, and
 * (c) — after `session/close` on the child — let a *different* CLI process
 * `session/load` that child. Whether this binary really does all three is a
 * runtime fact, not something to infer from the docs.
 *
 * Flow (one tiny model turn; everything else is local ACP traffic):
 *   1. initialize → print `sessionCapabilities.fork` (F0); a CLI that does not
 *      advertise it stops here (the composer keeps its Fork button hidden);
 *   2. session/new + one tiny turn ("Reply with exactly: OK") so the source
 *      transcript has content;
 *   3. session/fork { sessionId, cwd, mcpServers } → childSid (F1);
 *   4. session/close { childSid } flushes the child transcript (F2), then
 *      resolveNativeSessionFile(childSid) must show the copied JSONL with
 *      `forkedFrom` markers (F3);
 *   5. a second CLI process in the same cwd runs session/load on childSid (F4):
 *      this is what pi-web does when the child's placeholder row is opened.
 *
 * Verdict:
 *   F0 initialize advertises sessionCapabilities.fork
 *   F1 session/fork answered with a new sessionId
 *   F2 session/close(child) accepted
 *   F3 the child's transcript exists on disk and carries forkedFrom entries
 *   F4 another CLI process session/loads the child
 *   pass = all of F0..F4; anything else = fail (keep `forkSession` off).
 *
 * Costs: one tiny model turn in the source session.
 *
 * Usage:
 *   node tools/fork-probe-acp.mjs                 # probe + report, clean up
 *   node tools/fork-probe-acp.mjs --variant intl
 *   node tools/fork-probe-acp.mjs --keep          # keep temp cwd + both transcripts
 *   node tools/fork-probe-acp.mjs --timeout 600000
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt;
};

const variant = opt("variant", "cn") === "intl" ? "intl" : "cn";
const deadlineMs = Number(opt("timeout", "600000"));
const keep = argv.includes("--keep");

// Windows-safe dynamic imports: bare `D:\...` paths are invalid ESM specifiers.
const { AcpRpc } = await import(pathToFileURL(join(here, "..", "qoder-acp.ts")).href);
const { resolveQoderCli, qoderLoginBin } = await import(pathToFileURL(join(here, "..", "login-driver.ts")).href);
const transcripts = await import(pathToFileURL(join(here, "..", "native-transcript.ts")).href);

const cli = opt("cli", "") || resolveQoderCli(variant) || qoderLoginBin(variant);
const warmupText = "Reply with exactly: OK";

const t0 = Date.now();
const at = () => `[${String(Date.now() - t0).padStart(6, " ")}ms]`;
const log = (m) => console.log(m);

const workDir = mkdtempSync(join(tmpdir(), "aiti-fork-probe-"));
log(`${at()} cli=${cli}`);
log(`${at()} cwd=${workDir} variant=${variant} deadline=${deadlineMs}ms`);

const children = [];

/** One CLI process in `cwd`, its RPC transport, and its update frames. */
function spawnCli(cwd, label) {
  // npm installs from 1.1.108 ship a Node bundle (bundle/qodercli.js) instead of a
  // native executable; spawn it through node like the npm shim does.
  const child = /\.[cm]?js$/i.test(cli)
    ? spawn(process.execPath, [cli, "--acp"], { cwd, stdio: ["pipe", "pipe", "pipe"] })
    : spawn(cli, ["--acp"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stderrText = "";
  child.stdin?.on("error", (e) => log(`${at()} [${label}] stdin error: ${e.message}`));
  child.stderr?.on("data", (c) => { stderrText += String(c); });
  child.stderr?.on("error", () => { /* ignore */ });
  const updates = [];
  const rpc = new AcpRpc(child, {
    onRequest(method, params) {
      if (method === "session/request_permission") {
        const options = Array.isArray(params?.options) ? params.options : [];
        const kindOf = (o) => String(o?.kind ?? o?.optionKind ?? "");
        const allow = options.find((o) => kindOf(o).startsWith("allow")) ?? options[0];
        return allow?.optionId
          ? { outcome: { outcome: "allow_selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      throw new Error(`unsupported agent request: ${method}`);
    },
    onNotification(method, params) {
      if (method !== "session/update") return;
      const u = params?.update;
      if (u && typeof u === "object") updates.push({ sessionId: params?.sessionId, update: u });
    },
  }, (m) => log(`${at()} [${label}] [acp] ${m}`));
  const entry = { child, rpc, updates, label, stderr: () => stderrText };
  children.push(entry);
  return entry;
}

/** Bootstrap one process and run `session/load` on an existing native id. */
async function loadInNewProcess(nativeSid) {
  const B = spawnCli(workDir, "load");
  await B.rpc.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }, 60_000);
  B.rpc.notify("initialized", {});
  log(`${at()} [load] session/load ${nativeSid}`);
  const loaded = await B.rpc.request("session/load", { sessionId: nativeSid, cwd: workDir, mcpServers: [] }, 150_000);
  const replayed = B.updates.filter((u) => u.sessionId === nativeSid).length;
  log(`${at()} [load] 成功：modes=${Boolean(loaded?.modes)} models=${Boolean(loaded?.models)}，回放帧 ${replayed} 条`);
  return { ok: true, replayed };
}

/** native transcript facts: existence, line count, forkedFrom markers. */
function transcriptFacts(nativeSid) {
  const file = transcripts.resolveNativeSessionFile(nativeSid);
  if (!file) return { file: "", lines: 0, forkedFrom: 0, bytes: 0 };
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { /* raced */ }
  const lines = text.split("\n").filter((l) => l.trim());
  return {
    file,
    lines: lines.length,
    forkedFrom: lines.filter((l) => l.includes('"forkedFrom"')).length,
    bytes: Buffer.byteLength(text),
  };
}

const facts = {
  cliVersion: "",
  advertised: false,
  sid: "",
  childSid: "",
  source: { file: "", lines: 0, forkedFrom: 0, bytes: 0 },
  child: { file: "", lines: 0, forkedFrom: 0, bytes: 0 },
  forkOk: false,
  closeOk: false,
  loadOk: false,
  loadReplayed: 0,
  error: "",
};

function killAll() {
  for (const { child } of children) {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  }
}

async function main() {
  const A = spawnCli(workDir, "src");
  const init = await A.rpc.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }, 60_000);
  facts.cliVersion = String(init?.agentInfo?.version ?? "");
  // ACP capability markers are empty objects (`fork: {}`), not `true`.
  const forkMarker = (init?.agentCapabilities?.sessionCapabilities ?? {})?.fork;
  facts.advertised = forkMarker !== undefined && forkMarker !== false && forkMarker !== null;
  log(`${at()} initialize version=${facts.cliVersion || "?"} sessionCapabilities.fork=${facts.advertised}`);
  A.rpc.notify("initialized", {});
  if (!facts.advertised) {
    facts.error = "the CLI does not advertise sessionCapabilities.fork";
    return;
  }

  const created = await A.rpc.request("session/new", { cwd: workDir, mcpServers: [] }, 60_000);
  facts.sid = String(created?.sessionId ?? "");
  if (!facts.sid) throw new Error("session/new returned no sessionId");
  log(`${at()} session/new sid=${facts.sid}`);
  try {
    await A.rpc.request("session/set_mode", { sessionId: facts.sid, modeId: "yolo" }, 15_000);
    log(`${at()} set_mode yolo`);
  } catch (e) {
    log(`${at()} set_mode yolo 失败（继续）：${e instanceof Error ? e.message : String(e)}`);
  }

  log(`${at()} 预热回合：prompt ${JSON.stringify(warmupText)}`);
  const turn = await A.rpc.request("session/prompt", { sessionId: facts.sid, prompt: [{ type: "text", text: warmupText }] }, 240_000);
  const turnText = A.updates
    .filter((u) => u.sessionId === facts.sid && u.update?.sessionUpdate === "agent_message_chunk")
    .map((u) => String(u.update?.content?.text ?? ""))
    .join("");
  log(`${at()} 预热收口 stopReason=${String(turn?.stopReason ?? "?")} 文本=${JSON.stringify(turnText.trim().slice(0, 120))}`);
  facts.source = transcriptFacts(facts.sid);
  log(`${at()} 源 transcript：${facts.source.file || "（未找到）"} lines=${facts.source.lines}`);

  const forked = await A.rpc.request("session/fork", { sessionId: facts.sid, cwd: workDir, mcpServers: [] }, 150_000);
  facts.childSid = String(forked?.sessionId ?? "");
  facts.forkOk = Boolean(facts.childSid);
  log(`${at()} session/fork → ${facts.childSid || "（无 sessionId）"}`);
  if (!facts.childSid) return;

  try {
    await A.rpc.request("session/close", { sessionId: facts.childSid }, 30_000);
    facts.closeOk = true;
    log(`${at()} session/close ${facts.childSid}`);
  } catch (e) {
    log(`${at()} session/close 失败：${e instanceof Error ? e.message : String(e)}`);
  }

  // Flush may land a beat after the close response: bounded event-free retry.
  for (let i = 0; i < 10 && !facts.child.file; i++) {
    facts.child = transcriptFacts(facts.childSid);
    if (!facts.child.file) await new Promise((r) => setTimeout(r, 500));
  }
  log(`${at()} 子 transcript：${facts.child.file || "（未找到）"} lines=${facts.child.lines} forkedFrom=${facts.child.forkedFrom}`);

  try {
    const loaded = await loadInNewProcess(facts.childSid);
    facts.loadOk = loaded.ok;
    facts.loadReplayed = loaded.replayed;
  } catch (e) {
    log(`${at()} [load] 失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

const timeout = new Promise((r) => { const t = setTimeout(r, deadlineMs); t.unref?.(); });
try {
  await Promise.race([main(), timeout.then(() => { throw new Error(`probe deadline ${deadlineMs}ms`); })]);
} catch (e) {
  facts.error = e instanceof Error ? e.message : String(e);
  log(`${at()} 失败：${facts.error}`);
}
killAll();
await new Promise((r) => setTimeout(r, 300));

// ---- verdict ----
const F0 = facts.advertised;
const F1 = facts.forkOk;
const F2 = facts.closeOk;
const F3 = Boolean(facts.child.file) && facts.child.forkedFrom > 0;
const F4 = facts.loadOk;
const pass = F0 && F1 && F2 && F3 && F4;

log("");
log(`F0  initialize 自报 sessionCapabilities.fork : ${F0 ? "✔" : "✘"}（version=${facts.cliVersion || "?"}）`);
log(`F1  session/fork 返回新 sessionId           : ${F1 ? "✔" : "✘"}${facts.childSid ? `（${facts.childSid}）` : ""}`);
log(`F2  session/close 子会话                   : ${F2 ? "✔" : "✘"}`);
log(`F3  子 transcript 落盘且含 forkedFrom       : ${F3 ? "✔" : "✘"}（${facts.child.file || "未找到"}，lines=${facts.child.lines}，forkedFrom=${facts.child.forkedFrom}）`);
log(`F4  新进程 session/load 子会话             : ${F4 ? "✔" : "✘"}（回放帧 ${facts.loadReplayed}）`);
if (facts.error) log(`错误：${facts.error}`);
log(`结论：${pass ? "PASS" : "FAIL"}`);

const stderrLines = children.flatMap((c) => c.stderr().trim().split("\n").filter((l) => l.trim())).slice(-20);
if (stderrLines.length) {
  log("--- CLI stderr tail ---");
  for (const l of stderrLines) log(`  ${l}`);
}

// ---- cleanup ----
if (keep) {
  log(`保留现场：cwd=${workDir}`);
  for (const f of [facts.source.file, facts.child.file]) if (f) log(`  transcript=${f}`);
} else {
  for (const f of [facts.source.file, facts.child.file]) {
    if (!f) continue;
    try { rmSync(f, { force: true }); } catch { /* best effort */ }
    try { rmdirSync(dirname(f)); } catch { /* shard not empty */ }
  }
  try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(pass ? 0 : 2);
