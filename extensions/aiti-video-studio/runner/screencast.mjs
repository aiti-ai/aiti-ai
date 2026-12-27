/**
 * screencast.mjs — per-browser-step CDP capture for hybrid desktop runs.
 *
 * Desktop x11grab records the whole session; when a browser-* step runs, this
 * module captures the Playwright page directly (crisp, occlusion-free) and
 * stitches the frames into a short H.264 segment. The server later replaces the
 * matching desktop interval with that segment, giving real step-level capture
 * switching without a second compositor.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";

function run(cmd, args, cwd, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr?.on("data", (d) => { err = (err + d.toString()).slice(-2000); });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } reject(new Error(`${cmd} timed out`)); }, timeoutMs);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}${err ? `: ${err.trim()}` : ""}`));
    });
  });
}

/** Start a CDP screencast for one browser step. */
export async function startBrowserScreencast(page, opts) {
  const { dir, size, quality = 82, fps = 30 } = opts;
  mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  let running = false;
  const handler = ({ data, metadata, sessionId }) => {
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => { /* stop race */ });
    let buf;
    try { buf = Buffer.from(data, "base64"); } catch { return; }
    const file = `frame-${String(frames.length).padStart(7, "0")}.jpg`;
    try { writeFileSync(join(dir, file), buf); } catch { return; }
    const ts = typeof metadata?.timestamp === "number" ? metadata.timestamp : Date.now() / 1000;
    frames.push({ file, tsSec: ts, arrivalMs: Date.now(), bytes: buf.length });
  };
  cdp.on("Page.screencastFrame", handler);
  await cdp.send("Page.startScreencast", {
    format: "jpeg", quality: Math.max(40, Math.min(100, Number(quality) || 82)),
    maxWidth: Math.max(320, Math.round(size.width)), maxHeight: Math.max(240, Math.round(size.height)), everyNthFrame: 1,
  });
  running = true;
  return {
    frameCount: () => frames.length,
    async stop() {
      cdp.off("Page.screencastFrame", handler);
      if (running) { try { await cdp.send("Page.stopScreencast"); } catch { /* page closed */ } running = false; }
      try { await cdp.detach(); } catch { /* best-effort */ }
      return frames;
    },
  };
}

/**
 * Stitch one screencast into an exact-length H.264 segment. The first frame is
 * held for the pre-paint lead so the segment starts at step time 0; the last is
 * held to cover the rest of the step (static page, narration hold).
 */
export async function stitchBrowserSegment(opts) {
  const { frameDir, outFile, frames, targetDurationMs, wallStartMs, fps = 30, size, ffmpeg = "ffmpeg" } = opts;
  const list = (frames || []).filter((f) => f.file && Number.isFinite(f.tsSec));
  if (!list.length) { try { rmSync(frameDir, { recursive: true, force: true }); } catch { /* gone */ } return null; }
  const first = list[0];
  const leadMs = Math.max(0, Math.min(5000, Number(first.arrivalMs) - Number(wallStartMs) || 0));
  const spanMs = Math.max(0, Math.round((list[list.length - 1].tsSec - first.tsSec) * 1000));
  const tailMs = Math.max(0, Number(targetDurationMs) - leadMs - spanMs);
  const lines = [];
  if (leadMs > 20) { lines.push(`file '${first.file}'`); lines.push(`duration ${(leadMs / 1000).toFixed(6)}`); }
  for (let i = 0; i < list.length; i++) {
    lines.push(`file '${list[i].file}'`);
    const next = list[i + 1];
    const dur = next ? Math.max(0.001, next.tsSec - list[i].tsSec) : Math.max(0.001, tailMs / 1000 || 1 / Math.max(1, fps));
    lines.push(`duration ${Math.min(120, dur).toFixed(6)}`);
  }
  lines.push(`file '${list[list.length - 1].file}'`);
  writeFileSync(join(frameDir, "concat.txt"), lines.join("\n") + "\n", "utf8");
  const w = Math.max(320, Math.round(Number(size?.width) || 1280));
  const h = Math.max(240, Math.round(Number(size?.height) || 720));
  await run(ffmpeg, [
    "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "concat.txt",
    "-vf", `fps=${Math.max(10, Math.min(60, fps))},scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p`,
    "-fps_mode", "cfr", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", outFile,
  ], frameDir, 180000);
  try { rmSync(frameDir, { recursive: true, force: true }); } catch { /* leftover */ }
  return { file: outFile, durationMs: Math.round(leadMs + spanMs + tailMs), frames: list.length, leadMs };
}

export { existsSync };
