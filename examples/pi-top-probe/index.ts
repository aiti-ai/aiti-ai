// pi-top-probe — an htop-shaped custom UI: box drawing, block bars, per-core rows,
// right-aligned numbers, wide CJK labels, sparklines, and live repaints.
//
// Run: /top-probe   (q / Esc closes, r refreshes now)
//
// This exists to stress the ANSI panel: a dashboard is exactly where a renderer that is
// one character off, or that rounds a colour, shows it.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import { readFileSync, readdirSync } from "node:fs";

const BLOCKS = ["█", "▓", "▒", "░"];
const SPARK = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

function readCpu(): { total: number; idle: number } {
  const line = readFileSync("/proc/stat", "utf8").split("\n")[0] ?? "";
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  const total = n.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const idle = (n[3] ?? 0) + (n[4] ?? 0);
  return { total, idle };
}

function readPerCore(): string[] {
  const lines = readFileSync("/proc/stat", "utf8").split("\n").filter((l) => /^cpu\d+ /.test(l));
  return lines.map((l) => l.trim().split(/\s+/)[0].replace("cpu", ""));
}

function readMem(): { used: number; total: number; swapUsed: number; swapTotal: number } {
  const text = readFileSync("/proc/meminfo", "utf8");
  const kb = (key: string): number => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
  const totalKb = kb("MemTotal");
  const availKb = kb("MemAvailable");
  return { used: totalKb - availKb, total: totalKb, swapUsed: kb("SwapTotal") - kb("SwapFree"), swapTotal: kb("SwapTotal") };
}

/** Top processes by resident memory: real data, and some names carry CJK. */
function readProcs(limit: number): Array<{ pid: string; name: string; rss: number; cpu: number }> {
  const out: Array<{ pid: string; name: string; rss: number; cpu: number }> = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = readFileSync(`/proc/${entry}/status`, "utf8");
      const name = /^Name:\s+(.*)$/m.exec(status)?.[1] ?? "?";
      const rss = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0);
      out.push({ pid: entry, name, rss, cpu: 0 });
    } catch { /* process vanished */ }
  }
  return out.sort((a, b) => b.rss - a.rss).slice(0, limit);
}

/** Visible cells in a rendered line: SGR escapes take none. */
function strokeWidth(text: string): number {
  return text.replace(/\x1b\[[0-9;]*m/g, "").length;
}

const gb = (kb: number): string => (kb / 1024 / 1024).toFixed(1);

/** A bar of `width` cells filled to `ratio`, with a threshold colour. */
function bar(ratio: number, width: number, paint: (color: string, text: string) => string): string {
  const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
  const color = ratio >= 0.9 ? "error" : ratio >= 0.7 ? "warning" : "success";
  return paint(color, BLOCKS[0].repeat(filled)) + paint("dim", BLOCKS[3].repeat(width - filled));
}

class TopPanel implements Component {
  private cpuHist: number[] = [];
  private cpu = 0;
  private perCore: Array<{ id: string; pct: number }> = [];
  private mem = { used: 0, total: 1, swapUsed: 0, swapTotal: 0 };
  private procs: Array<{ pid: string; name: string; rss: number; cpu: number }> = [];
  private previous = new Map<string, { total: number; idle: number }>();
  private tick: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(
    private readonly theme: any,
    private readonly requestRender: () => void,
    private readonly done: (value: unknown) => void,
    private readonly live: boolean,
  ) {
    this.sample();
    if (live) this.tick = setInterval(() => { this.sample(); this.requestRender(); }, 1000);
  }

  private paint(color: string, text: string): string {
    const fg = this.theme?.fg;
    return typeof fg === "function" ? fg.call(this.theme, color, text) : text;
  }

  private sample(): void {
    const cores = readPerCore();
    let sum = 0;
    for (const id of cores) {
      const now = readCpuOf(id);
      const before = this.previous.get(id) ?? now;
      const totalDelta = now.total - before.total;
      const idleDelta = now.idle - before.idle;
      const pct = totalDelta > 0 ? 1 - idleDelta / totalDelta : 0;
      this.previous.set(id, now);
      this.perCore.push({ id, pct: Math.max(0, Math.min(1, pct)) });
      sum += pct;
    }
    this.perCore = this.perCore.filter((c, index) => !cores[index] || c.id === cores[index])
      .slice(-cores.length);
    this.cpu = cores.length > 0 ? sum / cores.length : 0;
    this.cpuHist = [...this.cpuHist, this.cpu].slice(-28);
    this.mem = readMem();
    this.procs = readProcs(5);
  }

  render(width: number): string[] {
    const w = Math.max(60, Math.min(width, 100));
    const line = (s: string): string => `│${s}`;
    const rule = (left: string, mid: string, right: string, fill = "─"): string =>
      left + fill.repeat(Math.max(0, w - 2)) + right;
    const memRatio = this.mem.total > 0 ? this.mem.used / this.mem.total : 0;
    const swapRatio = this.mem.swapTotal > 0 ? this.mem.swapUsed / this.mem.swapTotal : 0;
    const spark = this.cpuHist.map((v) => SPARK[Math.max(0, Math.min(7, Math.round(v * 7)))]).join("");

    const out: string[] = [];
    // Every row is exactly `w` cells: the rules are fixed width, so a short row would leave
    // its right border hanging in a different column.
    const row = (text: string): string => {
      const visible = strokeWidth(text);
      return text + " ".repeat(Math.max(0, w - 2 - visible)) + "│";
    };
    out.push(rule("┌", "┬", "┐"));
    out.push(line(row(` ${this.paint("accent", "pi-top")}  load ${readLoad().join(" ")}`)));
    out.push(rule("├", "┼", "┤"));
    out.push(line(row(` CPU  ${bar(this.cpu, 24, (c, t) => this.paint(c, t))} ${(this.cpu * 100).toFixed(1).padStart(5)}%  ${this.paint("dim", spark)}`)));
    out.push(line(row(` MEM  ${bar(memRatio, 24, (c, t) => this.paint(c, t))} ${gb(this.mem.used).padStart(5)}/${gb(this.mem.total)}G`)));
    out.push(line(row(` SWAP ${bar(swapRatio, 24, (c, t) => this.paint(c, t))} ${gb(this.mem.swapUsed).padStart(5)}/${gb(this.mem.swapTotal)}G`)));
    out.push(rule("├", "┼", "┤"));
    for (const core of this.perCore.slice(0, 4)) {
      out.push(line(row(` cpu${core.id.padStart(2)} ${bar(core.pct, 18, (c, t) => this.paint(c, t))} ${(core.pct * 100).toFixed(0).padStart(3)}%`)));
    }
    out.push(rule("├", "┼", "┤"));
    out.push(line(row(` ${this.paint("muted", "PID".padEnd(8) + "RSS(MB)".padStart(8) + "  NAME")}`)));
    for (const p of this.procs) {
      const name = p.name.length > 24 ? `${p.name.slice(0, 23)}…` : p.name;
      out.push(line(row(` ${p.pid.padEnd(8)}${gb(p.rss).padStart(8)}  ${name}`)));
    }
    out.push(rule("└", "┴", "┘"));
    out.push(this.paint("dim", "q close · r refresh" + (this.live ? " · live 1s" : "")));
    return out;
  }

  invalidate(): void { this.requestRender(); }

  handleInput(data: string): void {
    if (data === "q" || data === "\x03" || matchesKey(data, Key.escape)) {
      this.dispose();
      this.done({ closed: true });
      return;
    }
    if (data === "r") {
      this.sample();
      this.requestRender();
    }
  }

  dispose(): void {
    this.closed = true;
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
  }
}

function readCpuOf(id: string): { total: number; idle: number } {
  const line = readFileSync("/proc/stat", "utf8").split("\n").find((l) => l.startsWith(`cpu${id} `)) ?? "";
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  return { total: n.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0), idle: (n[3] ?? 0) + (n[4] ?? 0) };
}

function readLoad(): string[] {
  return readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/).slice(0, 3);
}

export default function topProbe(pi: ExtensionAPI) {
  pi.registerCommand("top-probe", {
    description: "An htop-shaped dashboard in the ANSI panel (q close, r refresh)",
    handler: async (args: string, ctx: any) => {
      const live = String(args ?? "").trim() !== "static";
      await ctx.ui.custom((tui: any, theme: any, _kb: unknown, done: (v: unknown) => void) =>
        new TopPanel(theme, () => tui.requestRender(), done, live));
    },
  });
}
