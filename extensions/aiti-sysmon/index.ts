/**
 * aiti-sysmon · server status viewer for the pi-web host machine.
 *
 * One-shot snapshot API (GET /api/extensions/aiti-sysmon/snapshot) built on the
 * `systeminformation` package (pure JS, cross-platform). Design notes:
 *   - No persistent background timers: rates (cpu load %, net rx/tx per second)
 *     are deltas computed by si internally between consecutive calls. The top-bar
 *     brief is pushed over the event bus (topic `sysmon:brief`) by a subscriber-
 *     driven sampler: 0→1 subscribers starts it, 1→0 stops it (zero idle cost).
 *   - Slow sections (disks 30s, OS info 10min, temperature 5s) are cached so the
 *     per-poll subprocess overhead stays near zero; cpu/mem/net are cheap reads.
 *   - Temperature degrades to null (no lm-sensors / unsupported platform) and the
 *     client renders an N/A hint linking to the docs page for setup instructions:
 *     https://aiti.pw/extensions/aiti-sysmon.html
 *   - Read-only: no config/state writes at all (ctx.configDir untouched).
 */
import os from "node:os";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const core = require("./core.cjs");

// systeminformation is lazy-loaded on first use so a missing install (extman
// reconcile not run yet) surfaces as a clean 503 API error instead of a broken
// extension load.
let si: any = null;
let siError: string | null = null;
function loadSi(): any {
  if (si) return si;
  try {
    si = require("systeminformation");
    siError = null;
  } catch (e: any) {
    siError = String(e?.message || e);
  }
  return si;
}

// TTL caches for slow-changing sections (see header note).
const osCache = new core.TTLCache(600_000);
const diskCache = new core.TTLCache(30_000);
const tempCache = new core.TTLCache(5_000);
const hwmonCache = new core.TTLCache(5_000);
const briefCache = new core.TTLCache(2_000);
let tempMissStreak = 0;

// Subscriber-driven brief push (event-bus topic `sysmon:brief`). No persistent timer:
// starts on 0→1 SSE subscribers, stops on 1→0, unref'd timeout chain while active.
const BRIEF_TOPIC = "sysmon:brief";
const BRIEF_DEFAULT_SEC = 10;
let sysmonCtx: any = null;
let briefSseAvailable = false;
let briefSubscribed = false;
let briefTimer: ReturnType<typeof setTimeout> | null = null;
let briefUnwatch: (() => void) | null = null;

function getService(name: string): any {
  try { return sysmonCtx?.services?.get?.(name) ?? null; } catch { return null; }
}
function briefIntervalMs(): number {
  let n = BRIEF_DEFAULT_SEC;
  try {
    const raw = sysmonCtx?.features?.get?.("briefInterval");
    const parsed = parseInt(String(raw ?? ""), 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 600) n = parsed;
  } catch { /* default */ }
  return n * 1000;
}
function stopBriefTimer(): void {
  if (briefTimer) { clearTimeout(briefTimer); briefTimer = null; }
}
async function publishBriefOnce(): Promise<void> {
  try {
    const brief = await buildBrief();
    const svc = getService("aiti-event-bus.publish-local") ?? getService("aiti-event-bus.publish");
    svc?.publish?.(BRIEF_TOPIC, brief);
  } catch { /* missing si / transient sampling error: skip this tick */ }
}
function scheduleBriefNext(): void {
  if (!briefSubscribed || briefTimer) return;
  briefTimer = setTimeout(async () => {
    briefTimer = null;
    if (!briefSubscribed) return;
    await publishBriefOnce();
    if (briefSubscribed) scheduleBriefNext();
  }, briefIntervalMs());
  (briefTimer as unknown as { unref?: () => void }).unref?.();
}
function onBriefPresence(has: boolean): void {
  briefSubscribed = has === true;
  if (briefSubscribed) {
    void publishBriefOnce();
    scheduleBriefNext();
  } else {
    stopBriefTimer();
  }
}

interface HwmonSensor { chip: string; label: string; temp: number }

/** Generic sensors scan (lm-sensors style): read /sys/class/hwmon/hwmonN/name plus
 *  tempN_input (+ optional tempN_label). Kernel-side sysfs — no userspace tools required. Returns
 *  [] on non-Linux platforms; millidegree values filtered to a sane (0, 150)°C range;
 *  capped at 16 entries. 5s TTL cache (same cadence as the CPU temperature read). */
function readHwmonSensors(): HwmonSensor[] {
  const cached = hwmonCache.get("hwmon");
  if (cached !== undefined) return cached as HwmonSensor[];
  const out: HwmonSensor[] = [];
  if (process.platform === "linux") {
    try {
      const base = "/sys/class/hwmon";
      for (const dir of readdirSync(base).sort()) {
        const d = join(base, dir);
        let chip = "";
        try { chip = readFileSync(join(d, "name"), "utf8").trim(); } catch { continue; }
        if (!chip) continue;
        for (const f of readdirSync(d)) {
          const m = /^temp(\d+)_input$/.exec(f);
          if (!m) continue;
          let label = `temp${m[1]}`;
          try { label = readFileSync(join(d, `temp${m[1]}_label`), "utf8").trim() || label; } catch { /* unlabeled */ }
          const raw = Number(readFileSync(join(d, f), "utf8").trim()) / 1000;
          if (Number.isFinite(raw) && raw > 0 && raw < 150) {
            out.push({ chip, label, temp: Math.round(raw * 10) / 10 });
          }
        }
      }
    } catch { /* hwmon unavailable */ }
  }
  if (out.length > 16) out.length = 16;
  hwmonCache.set("hwmon", out);
  return out;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

async function buildSnapshot() {
  const s = loadSi();
  if (!s) {
    const err: any = new Error("systeminformation is not installed yet (extman reconcile pending): " + siError);
    err.code = "SI_MISSING";
    throw err;
  }
  const out: any = { ts: Date.now() };

  // OS identity — slow changing, 10min TTL.
  let osInfo: any = osCache.get("os");
  if (osInfo === undefined) {
    try { osInfo = await s.osInfo(); } catch { osInfo = {}; }
    osCache.set("os", osInfo);
  }
  out.os = {
    hostname: os.hostname(),
    platform: osInfo.platform || process.platform,
    distro: osInfo.distro || "",
    release: osInfo.release || "",
    kernel: osInfo.kernel || os.release(),
    arch: osInfo.arch || process.arch,
    uptime: os.uptime(),
  };

  // CPU — load is a delta si computes since the previous currentLoad() call.
  let load: any = null;
  try { load = await s.currentLoad(); } catch { load = null; }
  const cpus = os.cpus();
  out.cpu = {
    model: (cpus[0] && cpus[0].model) || "",
    cores: cpus.length,
    load: core.pct(load?.currentLoad),
    perCore: Array.isArray(load?.cpus) ? load.cpus.map((c: any) => core.pct(c.load)) : [],
    loadavg: os.loadavg(),
    temp: undefined as number | null | undefined,
  };

  // Temperature — cached 5s; null when the platform cannot provide it. A
  // consecutive-miss streak flags the client to render the setup hint.
  let temp = tempCache.get("temp");
  if (temp === undefined) {
    try {
      const t = await s.cpuTemperature();
      temp = core.pickTemp(t?.main);
    } catch { temp = null; }
    tempCache.set("temp", temp);
    if (temp == null) tempMissStreak++; else tempMissStreak = 0;
  }
  out.cpu.temp = temp == null ? null : temp;
  if (temp == null) out.tempHint = true;

  // Sensors — full chip list (lm-sensors style). When the platform-specific CPU
  // temperature is unavailable but a known CPU sensor exists in the list, derive
  // cpu.temp from it (k10temp / zenpower / coretemp / cpu_thermal).
  const sensors = readHwmonSensors();
  out.sensors = sensors;
  if (out.cpu.temp == null && sensors.length) {
    const cpuSensor = sensors.find((s: HwmonSensor) => /k10temp|zenpower|coretemp|cpu_thermal/i.test(s.chip));
    if (cpuSensor) out.cpu.temp = cpuSensor.temp;
  }

  // Memory.
  try {
    const m = await s.mem();
    out.mem = {
      total: m.total, used: m.used, free: m.free,
      swapTotal: m.swaptotal, swapUsed: m.swapused,
    };
  } catch { out.mem = null; }

  // Disks — 30s TTL (fsSize shells out to df on some platforms).
  let disks: any = diskCache.get("disks");
  if (disks === undefined) {
    try {
      disks = (await s.fsSize()).map((d: any) => ({
        fs: d.fs, mount: d.mount, type: d.type || "",
        used: d.used, total: d.size, use: core.pct(d.use),
      }));
    } catch { disks = []; }
    diskCache.set("disks", disks);
  }
  out.disks = disks;

  // Network — "*" = all interfaces ("**" collapses to an empty row on some hosts);
  // rx_sec/tx_sec are si deltas between consecutive calls (null on the very first).
  // Filter loopback/virtual noise (docker bridges, veth pairs); keep real NICs and
  // VPN/tunnel ifaces, plus anything that actually carried traffic.
  try {
    const nets = await s.networkStats("*");
    out.net = (nets || [])
      .filter((n: any) => n.iface
        && !/^(lo$|veth|br-|docker0|virbr)/.test(n.iface)
        && (n.operstate === "up" || n.rx_bytes > 0 || n.tx_bytes > 0))
      .map((n: any) => ({
        iface: n.iface,
        rxSec: n.rx_sec, txSec: n.tx_sec,
        rxTotal: n.rx_bytes, txTotal: n.tx_bytes,
        operState: n.operstate || "",
      }));
  } catch { out.net = []; }

  return out;
}

async function buildBrief() {
  const cached = briefCache.get("brief");
  if (cached) return cached;
  const s = loadSi();
  if (!s) {
    const err: any = new Error("systeminformation is not installed yet (extman reconcile pending): " + siError);
    err.code = "SI_MISSING";
    throw err;
  }
  // Two cheap reads only (cpu load delta + memory) — the top-bar chips need no
  // disks/sensors/net. The 2s TTL merges concurrent consumers (chips + dock
  // panel polling independently) into at most one real sample per window.
  let load: any = null;
  try { load = await s.currentLoad(); } catch { load = null; }
  let mem: any = null;
  try { mem = await s.mem(); } catch { mem = null; }
  const brief = {
    ts: Date.now(),
    cpu: { load: core.pct(load?.currentLoad) },
    mem: mem
      ? {
        pct: mem.total ? Math.round(core.pct((mem.used / mem.total) * 100) * 10) / 10 : 0,
        used: mem.used,
        total: mem.total,
        swapPct: mem.swaptotal ? Math.round(core.pct((mem.swapused / mem.swaptotal) * 100) * 10) / 10 : null,
        swapUsed: mem.swapused,
        swapTotal: mem.swaptotal,
      }
      : null,
  };
  briefCache.set("brief", brief);
  return brief;
}

export default {
  id: "aiti-sysmon",
  name: "系统状态（服务器 CPU/内存/磁盘/网络/温度）",
  icon: "icon.svg",
  client: "dist/aiti-sysmon-client.mjs",
  // Client load-order hint: the auto-dock in register() talks to the aiti-float state machine.
  clientDependsOn: ["aiti-float"],

  // AI self-management (aiti-helper): intro only — no skills in v1.
  ai: {
    manage: true,
    intro: "AI 能帮我查看 pi-web 所在服务器的实时状态（CPU/内存/磁盘/网络/温度，含顶部会话信息里的 CPU/内存占用指示），并在温度显示 N/A 时指导安装 lm-sensors 启用温度监控（aiti-sysmon）",
  },

  ui: {
    // Eager bundle: the auto-dock restore-default-presence in register() needs the
    // client to run at page start (a lazy dock-only extension has no entry point).
    clientImmediately: true,
    // Left sidebar dock static slot (registered item takes over on load).
    sidebarExplorerDock: [{ id: "panel", label: "i18n:sy.panel.label", icon: "icons/gauge.svg" }],
    // Toolbar gauge button: re-open entry after a user ⋮-close (dismissed blocks
    // skip the restorative auto-dock; registered item takes over on load).
    toolbar: [{ id: "aiti-sysmon-open", label: "i18n:sy.toolbar.label", title: "i18n:sy.toolbar.title", icon: "icons/gauge.svg" }],
    // Session-info stats-button trailing chips (registered item takes over on load).
    sessionStatsInline: [{ id: "chips", label: "i18n:sy.chips.label" }],
    i18n: {
      // Bilingual tables (zh-CN identity + en) per the model-check convention:
      // client copy keys are the raw Chinese strings; en table hand-translated.
      "zh-CN": {
        "sy.panel.label": "系统状态",
        "sy.toolbar.label": "系统状态",
        "sy.toolbar.title": "打开系统状态面板",
        "sy.chips.label": "顶栏 CPU/内存",
        "系统状态": "系统状态",
        "ext.displayName": "服务器状态查看器",
        "暂停": "暂停",
        "恢复": "恢复",
        "刷新": "刷新",
        "已运行": "已运行",
        "负载": "负载",
        "每核占用": "每核占用",
        "核": "核",
        "温度": "温度",
        "温度不可用": "温度不可用",
        "内存占用": "内存占用",
        "已暂停": "已暂停",
        "快照错误": "快照错误",
        "传感器": "传感器",
        "加载中": "加载中",
        "如何启用？": "如何启用？",
        "打开配置指南": "打开配置指南",
      },
      en: {
        "feat.interval": "Snapshot polling interval (seconds)",
        "feat.interval.desc": "Snapshot polling interval in seconds while the panel is expanded (default 5; invalid values fall back to the default). Nothing is sampled while the panel is collapsed or the page is hidden — zero idle server cost.",
        "feat.briefInterval": "Top-bar brief push interval (seconds)",
        "feat.briefInterval.desc": "Push interval for the top-bar CPU/memory chips over the event-bus SSE topic sysmon:brief (default 10; only while at least one page is subscribed; invalid values fall back to default).",
        "feat.showSensors": "Show CPU temperature",
        "feat.showSensors.desc": "Shows CPU temperature (Linux needs lm-sensors; when unreadable it shows N/A with a link to the setup guide).",
        "feat.topbarChips": "Show CPU/memory in the top-bar session info",
        "feat.topbarChips.desc": "Keeps the server CPU load and memory percentage at the end of the top-bar session info (on by default; off means zero rendering and zero sampling, switchable from the extension manager). Wide layouts only — hidden automatically on narrow screens; pushed over the event bus at the 'Top-bar brief push interval' (10s default).", 
        "sy.panel.label": "System Status",
        "sy.toolbar.label": "System Status",
        "sy.toolbar.title": "Open the system status panel",
        "sy.chips.label": "Top-bar CPU/MEM",
        "系统状态": "System Status",
        "ext.displayName": "Server Status Viewer",
        "暂停": "Pause",
        "恢复": "Resume",
        "刷新": "Refresh",
        "已运行": "up",
        "负载": "load",
        "每核占用": "per-core load",
        "核": "cores",
        "温度": "TEMP",
        "温度不可用": "Temp N/A",
        "内存占用": "MEM",
        "已暂停": "paused",
        "快照错误": "snapshot error",
        "传感器": "Sensors",
        "加载中": "Loading",
        "如何启用？": "How to enable?",
        "打开配置指南": "Open setup guide",
      },
    },
  },

  features: [
    {
      id: "interval",
      type: "string",
      label: "轮询间隔（秒）",
      group: "采样",
      description: "面板展开时的快照轮询间隔秒数（默认 5；非法值回退默认）。面板折叠或页面隐藏时不采样，服务端零常驻开销。",
      value: "5",
      placeholder: "5",
    },
    {
      id: "briefInterval",
      type: "string",
      label: "顶栏摘要推送间隔（秒）",
      group: "采样",
      description: "顶栏 CPU/内存摘要经 event-bus SSE 主题 sysmon:brief 推送的间隔秒数（默认 10；仅在有页面订阅时采样，非法值回退默认）。",
      value: "10",
      placeholder: "10",
    },
    {
      id: "showSensors",
      type: "boolean",
      label: "显示 CPU 温度",
      group: "采样",
      description: "显示 CPU 温度（Linux 需安装 lm-sensors；读不到时显示 N/A 并给出配置指引链接）。",
      default: true,
    },
    {
      id: "topbarChips",
      type: "boolean",
      label: "顶栏会话信息显示 CPU/内存",
      group: "采样",
      description: "在顶部会话信息尾部常驻显示服务器 CPU 负载与内存占用百分比（默认开；关闭即零渲染零采样，可在扩展管理里切换）。仅宽屏档显示，窄屏自动隐藏；经 event-bus SSE 按「顶栏摘要推送间隔」（默认 10s）推送。",
      default: true,
    },
  ],

  server: {
    startup(ctx: any) {
      sysmonCtx = ctx || null;
      // Fail fast into a logged warning (never throw — a missing dep must not
      // break extension load; the API responds 503 with an install hint).
      if (!loadSi()) {
        console.warn("[aiti-sysmon] systeminformation not resolvable yet — extman reconcile will install it; API returns 503 until then (" + siError + ")");
      }
      // Subscriber-driven SSE brief: register presence watcher if the event-bus service is up.
      try {
        const presence = getService("aiti-event-bus.presence");
        if (presence && typeof presence.watch === "function" && typeof presence.hasSubscriber === "function") {
          briefSseAvailable = true;
          briefUnwatch = presence.watch(BRIEF_TOPIC, (has: unknown) => onBriefPresence(has === true));
        }
      } catch { /* event-bus absent: HTTP polling fallback */ }
    },

    async shutdown() {
      try { briefUnwatch?.(); } catch { /* ignore */ }
      briefUnwatch = null;
      briefSubscribed = false;
      stopBriefTimer();
      briefSseAvailable = false;
      sysmonCtx = null;
    },

    async api(req: Request, ctx: any) {
      if (ctx.method !== "GET") return json({ error: "method not allowed" }, 405);
      const [action] = ctx.path;
      if (action === "snapshot") {
        try {
          return json(await buildSnapshot());
        } catch (e: any) {
          if (e?.code === "SI_MISSING") return json({ error: "systeminformation is not installed yet (extman reconcile pending)" }, 503);
          console.error("[aiti-sysmon] snapshot failed:", e);
          return json({ error: "snapshot failed (see server log)" }, 500);
        }
      }
      if (action === "brief") {
        try {
          return json({ ...(await buildBrief()), sse: briefSseAvailable });
        } catch (e: any) {
          if (e?.code === "SI_MISSING") return json({ error: "systeminformation is not installed yet (extman reconcile pending)" }, 503);
          console.error("[aiti-sysmon] brief failed:", e);
          return json({ error: "brief failed (see server log)" }, 500);
        }
      }
      return null;
    },
  },
};
