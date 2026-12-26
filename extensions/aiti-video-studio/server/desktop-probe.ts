/**
 * desktop probe — inspect X11 windows and preview a capture region.
 *
 * The preview uses the same ffmpeg x11grab input as recording, so the UI can
 * prove "this is what will be recorded" before a run. Window lookup mirrors the
 * runner (xdotool getwindowgeometry) to keep coordinates consistent.
 */
import { execFile, spawn } from "node:child_process";
import { resolveHostDisplay } from "./host-display.ts";
import { resolveBin } from "./tools.ts";
import { ensureVirtualDisplay, type DisplayMode } from "./ui-env.ts";

export interface DesktopWindow {
  id: string;
  title: string;
  desktop: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopMonitor {
  index: number;
  name: string;
  output: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

export interface CaptureBox { x: number; y: number; width: number; height: number }

export type DesktopEnv = Record<string, string>;

function run(cmd: string, args: string[], env: DesktopEnv, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: { ...process.env, ...env }, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${String(stderr || err.message).trim().slice(-400)}`));
      else resolve(String(stdout));
    });
  });
}

/** Parse `wmctrl -lG` output (id desktop x y w h host title). */
export function parseWmctrlList(text: string): DesktopWindow[] {
  const rows: DesktopWindow[] = [];
  for (const line of String(text || "").split("\n")) {
    const m = /^(\S+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const width = Number(m[5]); const height = Number(m[6]);
    if (!(width > 0 && height > 0)) continue;
    rows.push({
      id: m[1], desktop: m[2], x: Number(m[3]), y: Number(m[4]),
      width, height, title: m[7] || "(untitled)",
    });
  }
  rows.sort((a, b) => a.title.localeCompare(b.title, "en"));
  return rows;
}

export async function resolveDesktopEnv(display: DisplayMode = "host"): Promise<DesktopEnv> {
  if (display !== "host") {
    const virtual = await ensureVirtualDisplay(display);
    return virtual.env;
  }
  const resolved = await resolveHostDisplay();
  if (!resolved) throw new Error("no interactive desktop display found (set AITI_HOST_DISPLAY)");
  return resolved.env;
}

/** Parse `xdpyinfo` dimensions (e.g. "dimensions: 1920x1080 pixels"). */
export function parseXdpyinfoScreen(text: string): { width: number; height: number } | null {
  const m = /dimensions:\s+(\d+)x(\d+)/.exec(String(text || ""));
  if (!m) return null;
  const width = Number(m[1]), height = Number(m[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

export async function desktopScreen(env: DesktopEnv): Promise<{ width: number; height: number }> {
  const screen = parseXdpyinfoScreen(await run("xdpyinfo", [], env));
  if (!screen) throw new Error("cannot read desktop dimensions from xdpyinfo");
  return screen;
}

/** Parse `xrandr --listmonitors` (XRandR monitor objects, not raw outputs). */
export function parseXrandrMonitors(text: string): DesktopMonitor[] {
  const rows: DesktopMonitor[] = [];
  for (const line of String(text || "").split("\n")) {
    const m = /^\s*(\d+):\s+([+*]*)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const width = Number(m[4]), height = Number(m[5]);
    if (!(width > 0 && height > 0)) continue;
    rows.push({
      index: Number(m[1]), name: m[3], output: (m[8] || m[3]).trim(),
      x: Number(m[6]), y: Number(m[7]), width, height,
      primary: m[2].includes("*"),
    });
  }
  return rows.sort((a, b) => a.index - b.index);
}

export async function listDesktopMonitors(env: DesktopEnv): Promise<DesktopMonitor[]> {
  return parseXrandrMonitors(await run("xrandr", ["--listmonitors"], env));
}

/** Resolve a monitor by name/output/index/primary. Null = entire desktop. */
export async function monitorBox(env: DesktopEnv, spec: string): Promise<CaptureBox | null> {
  const raw = String(spec || "").trim();
  if (!raw || raw === "auto") return null;
  const monitors = await listDesktopMonitors(env);
  if (!monitors.length) throw new Error("xrandr reports no monitors");
  const found = raw === "primary"
    ? monitors.find((m) => m.primary) || monitors[0]
    : monitors.find((m) => m.name === raw || m.output === raw || String(m.index) === raw);
  if (!found) throw new Error(`monitor not found: ${raw} (available: ${monitors.map((m) => m.name).join(", ")})`);
  return { x: found.x, y: found.y, width: found.width, height: found.height };
}

export async function listDesktopWindows(env: DesktopEnv): Promise<DesktopWindow[]> {
  const out = await run("wmctrl", ["-lG"], env);
  return parseWmctrlList(out);
}

/** Resolve a window title (regex accepted by xdotool) to its current geometry. */
export async function windowBox(env: DesktopEnv, title: string): Promise<CaptureBox> {
  // xdotool/wmctrl coordinates can include the reparenting frame twice; ask
  // xwininfo for the absolute client position while still using wmctrl to pick
  // the client id that matches the requested title.
  const xwininfo = async (id: string): Promise<CaptureBox | null> => {
    const out = await run("xwininfo", ["-id", id], env);
    const num = (re: RegExp) => { const m = re.exec(out); return m ? Number(m[1]) : NaN; };
    const box = {
      x: num(/Absolute upper-left X:\s*(-?\d+)/), y: num(/Absolute upper-left Y:\s*(-?\d+)/),
      width: num(/Width:\s*(\d+)/), height: num(/Height:\s*(\d+)/),
    };
    return [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0 ? box : null;
  };
  try {
    const re = new RegExp(String(title));
    for (const w of parseWmctrlList(await run("wmctrl", ["-lG"], env))) {
      if (!re.test(w.title)) continue;
      const box = await xwininfo(w.id);
      if (box) return box;
    }
  } catch { /* fall back to xdotool */ }
  const ids = (await run("xdotool", ["search", "--name", String(title)], env)).trim().split("\n").filter(Boolean);
  if (!ids.length) throw new Error(`window not found: ${title}`);
  for (const id of ids.reverse()) {
    const box = await xwininfo(id);
    if (box) return box;
  }
  throw new Error(`invalid window geometry: ${title}`);
}

export function clampBox(box: Partial<CaptureBox>): CaptureBox {
  const x = Math.max(0, Math.round(Number(box.x) || 0));
  const y = Math.max(0, Math.round(Number(box.y) || 0));
  const width = Math.max(16, Math.min(7680, Math.round(Number(box.width) || 1280)));
  const height = Math.max(16, Math.min(4320, Math.round(Number(box.height) || 720)));
  return { x, y, width, height };
}

/** Capture one PNG frame using the same x11grab input as the recorder. */
export async function captureDesktopPng(env: DesktopEnv, box: CaptureBox, timeoutMs = 15000): Promise<Buffer> {
  const b = clampBox(box);
  const display = String(env.DISPLAY || ":0");
  const args = [
    "-y", "-loglevel", "error", "-f", "x11grab", "-draw_mouse", "0",
    "-video_size", `${b.width}x${b.height}`, "-i", `${display}+${b.x},${b.y}`,
    "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1",
  ];
  return resolveBin("ffmpeg").then((ffmpeg) => new Promise<Buffer>((resolve, reject) => {
    if (!ffmpeg) { reject(new Error("ffmpeg not found — install it or allow the portable cache download")); return; }
    const child = spawn(ffmpeg, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } reject(new Error("capture preview timed out")); }, timeoutMs);
    child.stdout?.on("data", (d) => chunks.push(Buffer.from(d)));
    child.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-1000); });
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (code === 0 && buf.length > 8) resolve(buf);
      else reject(new Error(`capture preview failed (${code})${err ? `: ${err.trim()}` : ""}`));
    });
  }));
}
