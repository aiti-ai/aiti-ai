/**
 * aiti-proc-tree · child-process tree manager for pi-web.
 *
 * Lists the processes the pi-web ecosystem spawns (terminals, tunnels,
 * subagents, external agents, host descendants) as a tree with CPU/memory,
 * and stops a single process or a whole subtree. Sampling happens only while
 * the panel is open: the server holds no timers, the client poll is the only
 * driver (same discipline as aiti-sysmon).
 *
 * Data sources (all read-only):
 *   - Linux /proc (two-phase: stat graph + details for the visible set only)
 *   - aiti-cmd-host registry, agent-starter registry, bridge-registry
 *   - service-tunnels registered-pids files, pi-subagents async status files
 *   - Phase 2: ctx.services from aiti-cmd / service-tunnels / aiti-subagents /
 *     aiti-acp-agent (precise session metadata; registries remain the fallback)
 *
 * Unrelated processes are never collected or returned (default view).
 */
import { resolveSelf } from "./server/discovery/instances.ts";
import { readRegistries } from "./server/discovery/registries.ts";
import { executeKill } from "./server/kill.ts";
import * as sampler from "./server/sampler/index.ts";
import * as linuxSampler from "./server/sampler/linux.ts";

// ESM import (not require): bare require() hits Node's process-level CJS cache
// and would keep serving the pre-reload core after POST /reload — new core
// functions (e.g. listen-port parsing) would silently stay missing.
import * as core from "./core.ts";

const ID = "aiti-proc-tree";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function truncate(s: unknown, max: number): string {
  const v = String(s == null ? "" : s);
  return v.length > max ? v.slice(0, max) + "…" : v;
}

/** bun:jsc heap stats when the host runs on Bun; null on Node (or a Bun without bun:jsc). */
function jscHeapStats(): any {
  try {
    const getBuiltin = (process as any).getBuiltinModule;
    const jsc = typeof getBuiltin === "function" ? getBuiltin("bun:jsc") : require("bun:jsc");
    return jsc && typeof jsc.heapStats === "function" ? jsc.heapStats() : null;
  } catch {
    return null;
  }
}

/** Service rows exposed by Phase 2 providers (all optional). */
function serviceRows(ctx: any): any[] {
  const keys: Array<[string, string]> = [
    ["aiti-cmd.procs", "aiti-cmd"],
    ["service-tunnels.procs", "service-tunnels"],
    ["aiti-subagents.procs", "aiti-subagents"],
    ["aiti-acp-agent.procs", "aiti-acp-agent"],
  ];
  const rows: any[] = [];
  for (const [key, owner] of keys) {
    try {
      const svc = ctx?.services?.get?.(key);
      if (!svc || typeof svc.list !== "function") continue;
      const list = svc.list();
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        if (!row || typeof row !== "object") continue;
        rows.push({ ...row, owner: row.owner || owner });
      }
    } catch {
      /* a broken provider must not break the panel */
    }
  }
  return rows;
}

async function buildSnapshot(ctx: any) {
  const instance = await resolveSelf();
  const registries = await readRegistries();
  const rows = core.normalizeRegistryRows({
    cmdHost: registries.cmdHost,
    agentStarter: registries.agentStarter,
    bridge: registries.bridge,
    tunnels: registries.tunnels,
    subagents: registries.subagents,
    services: serviceRows(ctx),
  });
  const sampled = await sampler.sample({
    selfPid: instance.selfPid,
    cliPid: instance.cliPid,
    rows,
  });
  const tree = core.buildTree({
    raw: sampled.raw,
    details: sampled.details,
    rows,
    selfPid: instance.selfPid,
    cliPid: instance.cliPid,
    mode: instance.mode,
  });
  return { instance, rows, sampled, tree };
}

/** Whitelisted env keys for the detail drawer (full environ never leaves the server). */
const ENV_EXACT = new Set(["PATH", "HOME", "SHELL", "TERM", "USER", "LOGNAME", "PI_CODING_AGENT_DIR"]);
const ENV_PREFIX = ["AITI_PROC_TREE_", "PI_SUBAGENT_", "SERVICE_TUNNELS_"];

function envWhitelist(text: string | undefined): Record<string, string> {
  const all = core.parseEnviron(text || "");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(all)) {
    if (ENV_EXACT.has(k) || ENV_PREFIX.some((p) => k.startsWith(p))) {
      out[k] = truncate(v, 400);
    }
  }
  return out;
}

export default {
  id: ID,
  name: "子进程管理",
  icon: "icon.svg",
  client: "dist/aiti-proc-tree-client.mjs",
  // The dock face talks to the aiti-float state machine.
  clientDependsOn: ["aiti-float"],

  ai: {
    manage: true,
    intro: "AI 能帮我查看 pi-web 生态的子进程树（终端/隧道/子代理/外部 Agent/宿主后代），显示 PID、CPU、内存、运行时长、TCP 监听端口与命令行，并可结束单个进程或整棵子树（aiti-proc-tree）",
  },

  ui: {
    // Eager bundle: the dock restore-default-presence needs the client at page start.
    clientImmediately: true,
    sidebarExplorerDock: [{ id: "panel", label: "i18n:pt.panel.label", icon: "icons/process-tree.svg" }],
    toolbar: [{ id: "aiti-proc-tree-open", label: "i18n:pt.toolbar.label", title: "i18n:pt.toolbar.title", icon: "icons/process-tree.svg" }],
    i18n: {
      "zh-CN": {
        "pt.panel.label": "子进程",
        "pt.toolbar.label": "子进程",
        "pt.toolbar.title": "打开子进程管理",
        "子进程管理": "子进程管理",
        "进程": "进程",
        "名称": "名称",
        "内存": "内存",
        "子树内存": "子树内存",
        "子树内存提示": "该进程及其全部子进程的内存合计（RSS 累加）；共享内存页会按进程重复计算，数值可能偏高",
        "时长": "时长",
        "刷新": "刷新",
        "暂停": "暂停",
        "恢复": "恢复",
        "刷新间隔": "刷新间隔",
        "搜索 PID / 命令 / 名称": "搜索 PID / 命令 / 名称",
        "结束进程": "结束进程",
        "结束子树": "结束子树",
        "查看详情": "查看详情",
        "打开终端": "打开终端",
        "打开会话": "打开会话",
        "会话": "会话",
        "打开对应会话": "打开该进程对应的外部 Agent 会话",
        "TERM→KILL": "TERM→KILL",
        "清理内存": "清理内存",
        "清理中": "清理中…",
        "已清理": "已清理",
        "清理内存提示": "对 pi-web 宿主进程执行一次垃圾回收（Node 用 V8，Bun 用 JavaScriptCore；约 0.1~0.5s 暂停），回收缓存垃圾。宿主进程不可结束，但可以清理。",
        "运行时内存": "运行时内存",
        "已用": "已用",
        "已运行": "已运行",
        "打开服务面板": "打开服务面板",
        "复制 PID": "复制 PID",
        "复制命令": "复制命令",
        "加载中": "加载中",
        "空": "当前没有可见的子进程",
        "错误": "采样失败",
        "已暂停": "已暂停",
        "首轮采样中，CPU 将在下一轮显示": "首轮采样中，CPU 将在下一轮显示",
        "已结束": "已结束",
        "部分失败": "部分失败",
        "详情": "详情",
        "打开完整面板": "打开完整面板",
        "环境变量": "环境变量",
        "白名单": "白名单",
        "按名称排序": "按名称排序",
        "点击排序": "点击排序",
        "点击排序（再次点击切换升/降序）": "点击排序（再次点击切换升/降序）",
        "父进程": "父进程",
        "子进程": "子进程",
        "命令行": "命令行",
        "工作目录": "工作目录",
        "状态": "状态",
        "用户": "用户",
        "来源": "来源",
        "套接字 / Unit": "套接字 / Unit",
        "监听端口": "监听端口",
        "端口扫描不可用": "端口扫描不可用",
        "关闭": "关闭",
        "返回": "返回",
        "不可结束": "不可结束",
        "宿主进程默认禁止结束": "宿主进程默认禁止结束",
        "将结束 {n} 个进程（含 {m} 个子进程）": "将结束 {n} 个进程（含 {m} 个子进程）",
        "确认结束": "确认结束",
        "取消": "取消",
        "合计": "合计",
        "个进程": "个进程",
        "已截断": "已截断（按 CPU 前 {n}）",
      },
      en: {
        "pt.panel.label": "Processes",
        "pt.toolbar.label": "Processes",
        "pt.toolbar.title": "Open the process tree",
        "子进程管理": "Process Tree",
        "进程": "Processes",
        "名称": "Name",
        "内存": "Memory",
        "子树内存": "Subtree",
        "子树内存提示": "Memory of this process plus every descendant (summed RSS); shared pages are counted once per process, so the total can overstate",
        "时长": "Age",
        "刷新": "Refresh",
        "暂停": "Pause",
        "恢复": "Resume",
        "刷新间隔": "Interval",
        "搜索 PID / 命令 / 名称": "Search PID / command / name",
        "结束进程": "End process",
        "结束子树": "End subtree",
        "查看详情": "Details",
        "打开终端": "Open terminal",
        "打开会话": "Open session",
        "会话": "Session",
        "打开对应会话": "Open the agent session behind this process",
        "TERM→KILL": "TERM→KILL",
        "清理内存": "Clean memory",
        "清理中": "Cleaning…",
        "已清理": "Freed",
        "清理内存提示": "Runs one garbage-collection pass on the hosting pi-web process (V8 on Node, JavaScriptCore on Bun; ~0.1–0.5s pause) to reclaim cache garbage. The host process cannot be killed — but it can be tidied.",
        "运行时内存": "Runtime memory",
        "已用": "used",
        "已运行": "up",
        "打开服务面板": "Open services panel",
        "复制 PID": "Copy PID",
        "复制命令": "Copy command",
        "加载中": "Loading",
        "空": "No visible child processes",
        "错误": "Sampling failed",
        "已暂停": "Paused",
        "首轮采样中，CPU 将在下一轮显示": "First sample in progress — CPU appears on the next tick",
        "已结束": "Ended",
        "部分失败": "Partially failed",
        "详情": "Details",
        "打开完整面板": "Open full panel",
        "环境变量": "Environment",
        "白名单": "whitelist",
        "按名称排序": "Sort by name",
        "点击排序": "Click to sort",
        "点击排序（再次点击切换升/降序）": "Click to sort (click again to flip)",
        "父进程": "Parent",
        "子进程": "Children",
        "命令行": "Command line",
        "工作目录": "Working directory",
        "状态": "State",
        "用户": "User",
        "来源": "Source",
        "套接字 / Unit": "Socket / Unit",
        "监听端口": "Listening",
        "端口扫描不可用": "Port scan unavailable",
        "关闭": "Close",
        "返回": "Back",
        "不可结束": "Not killable",
        "宿主进程默认禁止结束": "Host process is protected by default",
        "将结束 {n} 个进程（含 {m} 个子进程）": "End {n} process(es) ({m} children included)?",
        "确认结束": "End",
        "取消": "Cancel",
        "合计": "Total",
        "个进程": "processes",
        "宿主": "Host",
        "终端": "Terminals",
        "外部 Agent": "External agents",
        "子代理": "Subagents",
        "隧道": "Tunnels",
        "其它": "Other",
        "已截断": "Truncated (top {n} by CPU)",
      },
    },
  },

  features: [
    {
      id: "interval",
      type: "string",
      label: "刷新间隔（秒）",
      group: "采样",
      description: "面板展开时的采样间隔秒数（默认 2；1~30）。面板折叠或页面隐藏时不采样，服务端零常驻开销。",
      value: "2",
      placeholder: "2",
    },
    {
      id: "limit",
      type: "string",
      label: "单次返回上限（条）",
      group: "采样",
      description: "按 CPU 排序截断的节点数上限（默认 200；0 = 不截断）。只影响面板显示体积，不影响 kill 的完整子树计算。",
      value: "200",
      placeholder: "200",
    },
  ],

  server: {
    async startup(ctx: any) {
      try { sampler.restoreTicks(ctx.stateDir); } catch { /* best effort */ }
      const instance = await resolveSelf();
      console.log(
        "[aiti-proc-tree] ready · platform=" + sampler.platform +
        " · self=" + instance.selfPid +
        " · cli=" + instance.cliPid +
        " · mode=" + instance.mode,
      );
      // Warm the service map so the first poll can consume providers that are
      // already up (order-independent; missing providers are fine).
      try { void serviceRows(ctx); } catch { /* ignore */ }
    },

    async shutdown(ctx: any) {
      // Persist the tick table across extension reloads so the first tick after
      // a reload still shows CPU values (instead of one interval of em dashes).
      try { sampler.persistTicks(ctx.stateDir); } catch { /* best effort */ }
      sampler.reset();
    },

    async api(req: Request, ctx: any) {
      const method = ctx.method;
      const path: string[] = Array.isArray(ctx.path) ? ctx.path : [];
      const action = path[0] || "";

      if (action === "tree" && method === "GET") {
        const params = ctx.searchParams || new URLSearchParams();
        const withCmd = params.get("withCmd") === "1";
        const limitRaw = params.get("limit");
        const limit = limitRaw == null ? 200 : Math.max(0, Math.min(2000, Number(limitRaw) || 0));

        try {
          const snap = await buildSnapshot(ctx);
          let nodes = snap.tree.nodes;
          // Sort: CPU desc (null last), then pid asc. Client builds the tree from
          // parentPid, so list order is purely for truncation/totals.
          nodes = nodes.slice().sort((a: any, b: any) => {
            const ca = a.cpu == null ? -1 : a.cpu;
            const cb = b.cpu == null ? -1 : b.cpu;
            if (cb !== ca) return cb - ca;
            return a.pid - b.pid;
          });
          const truncated = limit > 0 && nodes.length > limit;
          if (truncated) nodes = nodes.slice(0, limit);

          const out = nodes.map((n: any) => {
            const base: any = {
              pid: n.pid,
              ppid: n.ppid,
              parentPid: n.parentPid,
              kind: n.kind,
              owner: n.owner,
              label: truncate(n.label, 120),
              sessionId: n.sessionId || undefined,
              cwd: n.cwd,
              user: n.user,
              state: n.state,
              cpu: n.cpu,
              mem: n.mem,
              subtreeMem: n.subtreeMem,
              etimeMs: n.etimeMs,
              canKill: n.canKill,
              protectedReason: n.protectedReason,
              instance: n.instance,
              source: n.source,
              transport: n.transport,
              url: n.url,
              socket: n.socket,
              attached: n.attached,
              hasChildren: n.hasChildren,
            };
            if (withCmd) base.cmd = truncate(n.cmd, 200);
            return base;
          });

          return json({
            ts: Date.now(),
            instance: snap.instance,
            sampling: {
              firstTick: snap.sampled.firstTick,
              scanned: snap.sampled.scanned,
              visible: snap.sampled.visible,
              approxCpu: snap.sampled.approxCpu,
              truncated,
              limit,
            },
            stats: snap.tree.stats,
            nodes: out,
          });
        } catch (e: any) {
          console.error("[aiti-proc-tree] snapshot failed:", e);
          return json({ error: "snapshot failed (see server log)" }, 500);
        }
      }

      // On-demand TCP LISTEN lookup for the detail drawer (never in the
      // sampling loop). Never throws; tool failures come back as a note.
      // When service-tunnels is available, each port gains an identity tag:
      // tunnel alignment (name/type/protocol/url) + a loopback protocol probe
      // (http/https/tcp + page title) — see service-tunnels.procs.portInfo.
      if (action === "listen" && path[1] && method === "GET") {
        const pid = Number(path[1]);
        if (!Number.isFinite(pid) || pid <= 0) return json({ error: "bad pid" }, 400);
        try {
          const r = await sampler.listenFor(pid);
          let enrich: ((port: number) => Promise<any>) | null = null;
          try {
            const svc = ctx?.services?.get?.("service-tunnels.procs");
            if (svc && typeof svc.portInfo === "function") enrich = svc.portInfo.bind(svc);
          } catch { /* service not materialized — plain port list */ }
          const ports = await Promise.all(
            (r.ports || []).map(async (entry: string) => {
              const port = Number(core.portOf(entry)) || 0;
              const item: any = { addr: entry, port };
              if (enrich) {
                try {
                  const tag = await enrich(port);
                  if (tag?.tunnel) {
                    item.tunnel = tag.tunnel.name || undefined;
                    item.tunnelType = tag.tunnel.type || undefined;
                    item.tunnelProtocol = tag.tunnel.protocol || undefined;
                    item.tunnelUrl = tag.tunnel.url || undefined;
                  }
                  if (tag?.probe) {
                    item.protocol = tag.probe.protocol || undefined;
                    item.title = tag.probe.title || undefined;
                    item.server = tag.probe.server || undefined;
                  }
                } catch { /* tagging is best-effort */ }
              }
              return item;
            }),
          );
          return json({ pid, ports, note: r.note });
        } catch (e: any) {
          console.error("[aiti-proc-tree] listen lookup failed:", e);
          return json({ pid, ports: [], note: "listen lookup failed (see server log)" });
        }
      }

      if (action === "kill" && method === "POST") {
        let body: any = null;
        try {
          body = await req.json();
        } catch {
          return json({ error: "invalid json" }, 400);
        }
        if (!body || body.confirm !== true) return json({ error: "confirm required" }, 400);
        const pids = Array.isArray(body.pids) ? body.pids.map(Number).filter((n: number) => Number.isFinite(n) && n > 0) : [];
        if (!pids.length) return json({ error: "pids required" }, 400);
        if (pids.length > 64) return json({ error: "too many pids (max 64)" }, 400);
        const mode = body.mode === "subtree" ? "subtree" : "single";
        const allowHost = body.allowHost === true;

        try {
          const snap = await buildSnapshot(ctx);
          const owned = new Set<number>(snap.tree.nodes.map((n: any) => n.pid));
          const uid = typeof process.getuid === "function" ? process.getuid() : null;
          // Pre-resolve owner uids for the target roots plus their descendants
          // (killPlan compares synchronously; sampler.uidOf is async now).
          const uidMap = new Map<number, number | null>();
          if (process.platform === "linux") {
            const candidates = new Set<number>(pids);
            if (mode === "subtree") {
              for (const pid of pids) for (const child of core.descendantsOf(snap.sampled.raw, [pid])) candidates.add(child);
            }
            for (const pid of candidates) uidMap.set(pid, await sampler.uidOf(pid));
          }
          const plan = core.killPlan({
            raw: snap.sampled.raw,
            targets: pids,
            mode,
            uid,
            selfPid: snap.instance.selfPid,
            cliPid: snap.instance.cliPid,
            allowHost,
            owned,
            uidOf: (pid: number) => (uidMap.has(pid) ? (uidMap.get(pid) as number | null) : null),
          });
          const result = await executeKill({
            allowed: plan.allowed,
            denied: plan.denied,
            mode: plan.mode,
            stateDir: ctx.stateDir,
            allowHost,
            selfPid: snap.instance.selfPid,
          });
          return json({
            ok: result.results.every((r: any) => r.ok),
            mode: plan.mode,
            results: result.results,
            denied: result.denied,
          });
        } catch (e: any) {
          console.error("[aiti-proc-tree] kill failed:", e);
          return json({ error: "kill failed (see server log)" }, 500);
        }
      }

      // Self memory cleanup: run V8 GC on the hosting pi-web process. The host
      // itself is un-killable (protectedReason: self) — this is the safe way to
      // act on a bloated host row. GC is synchronous V8 work (~100-500ms on a
      // large heap); the response is sent first and the collection runs on the
      // next tick so the UI never hangs on the request.
      if (action === "clean" && method === "POST") {
        let body: any = {};
        try { body = await req.json(); } catch { /* empty body ok */ }
        if (body.confirm !== true) return json({ error: "confirm required" }, 400);
        const heapBefore = process.memoryUsage();
        const rssBefore = heapBefore.rss;
        const result = await new Promise<any>((resolve) => {
          setImmediate(() => {
            try {
              // Runtime GC. Bun runs JavaScriptCore and exposes Bun.gc(force); Node only
              // has globalThis.gc when launched with --expose-gc. The old
              // `v8.setFlagsFromString + vm.runInNewContext("gc")` trick no longer works
              // (the flag cannot be applied to a live isolate on current Node, and Bun's
              // vm realm has no `gc` either), so a runtime without a GC entry point now
              // reports why instead of failing halfway through.
              const g = globalThis as any;
              const gc: (() => void) | null = typeof g.gc === "function"
                ? () => g.gc()
                : typeof g.Bun?.gc === "function"
                  ? () => g.Bun.gc(true)
                  : null;
              if (!gc) {
                resolve({ ok: false, error: "runtime GC unavailable (start with --expose-gc, or run the Bun runtime)" });
                return;
              }
              const t0 = Date.now();
              gc();
              const after = process.memoryUsage();
              resolve({ ok: true, gcMs: Date.now() - t0, heapUsedBefore: heapBefore.heapUsed, heapUsedAfter: after.heapUsed, rssBefore, rssAfter: after.rss });
            } catch (e: any) {
              console.error("[aiti-proc-tree] gc failed:", e);
              resolve({ ok: false, error: "gc failed (see server log)" });
            }
          });
        });
        const freed = result.ok ? Math.max(0, result.heapUsedBefore - result.heapUsedAfter) : 0;
        return json({ ...result, freedBytes: freed });
      }

      if (action === "node" && path[1] && method === "GET") {
        const pid = Number(path[1]);
        if (!Number.isFinite(pid) || pid <= 0) return json({ error: "bad pid" }, 400);
        try {
          const snap = await buildSnapshot(ctx);
          const node = snap.tree.nodes.find((n: any) => n.pid === pid);
          if (!node) return json({ error: "not a managed process" }, 404);

          // Self process: rich in-process memory breakdown (the /proc RSS row is
          // just the tip — heap/external/arrayBuffers + heap limits are what the
          // Clean memory action actually acts on).
          // External agent (agent-starter) rows carry the pi session uuid —
          // resolve a human-readable session name (first message) for the drawer.
          let sessionName: string | null = null;
          if (node && node.owner === "agent-starter" && node.sessionId) {
            try {
              const list = (await ctx.core.listSessions()) as any[];
              const hit = (list || []).find((r: any) => r && (r.id === node.sessionId || String(r.path || "").includes(String(node.sessionId))));
              if (hit && hit.firstMessage) sessionName = truncate(hit.firstMessage, 80);
            } catch { /* list unavailable — fall back to the raw id */ }
          }

          const selfMemory = pid === process.pid
            ? (() => {
                const m = process.memoryUsage();
                const bunVersion = (process.versions as any).bun || null;
                // Bun only nominally reports V8-shaped numbers (heapTotal can be
                // smaller than heapUsed, arrayBuffers is always 0, the v8 heap
                // limit is a shim) — normalizeRuntimeMemory picks the right
                // source per runtime.
                let v8HeapSizeLimit: number | null = null;
                if (!bunVersion) {
                  try { v8HeapSizeLimit = require("node:v8").getHeapStatistics().heap_size_limit; } catch { /* v8 unavailable */ }
                }
                return {
                  ...core.normalizeRuntimeMemory({
                    memoryUsage: m,
                    bunVersion,
                    nodeVersion: process.version,
                    jscHeapStats: bunVersion ? jscHeapStats() : null,
                    v8HeapSizeLimit,
                  }),
                  uptimeSec: Math.round(process.uptime()),
                  pid: process.pid,
                  nodeVersion: process.version,
                };
              })()
            : null;

          let detail: any = snap.sampled.details.get(pid) || {};
          if (process.platform === "linux") {
            try {
              const fresh = await linuxSampler.readDetail(pid, { withEnv: true });
              detail = { ...detail, ...fresh, envText: fresh.envText };
            } catch { /* keep sampled detail */ }
          }
          const children = snap.tree.nodes
            .filter((n: any) => n.parentPid === pid)
            .map((n: any) => ({ pid: n.pid, label: n.label, kind: n.kind }));
          const parent = node.parentPid ? snap.tree.nodes.find((n: any) => n.pid === node.parentPid) : null;

          return json({
            pid,
            node: {
              ...node,
              label: truncate(node.label, 200),
            },
            detail: {
              cmd: truncate(detail.cmd, 4000),
              cwd: detail.cwd || node.cwd || "",
              user: detail.user || node.user || "",
              state: detail.state || node.state || "",
              etimeMs: detail.etimeMs == null ? node.etimeMs : detail.etimeMs,
              fdCount: detail.fdCount == null ? null : detail.fdCount,
              env: envWhitelist(detail.envText),
            },
            parent: parent ? { pid: parent.pid, label: parent.label } : null,
            children,
            sessionName,
            selfMemory,
          });
        } catch (e: any) {
          console.error("[aiti-proc-tree] node detail failed:", e);
          return json({ error: "node detail failed (see server log)" }, 500);
        }
      }

      return null;
    },
  },
};
