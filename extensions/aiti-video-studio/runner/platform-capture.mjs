/**
 * Cross-platform desktop capture command construction.
 *
 * Linux is the original x11grab path. Windows uses gdigrab inside the logged-in
 * interactive session; macOS uses avfoundation (index 1 is the screen by default).
 * Input driving / window geometry remains platform-specific in system-runner.
 */
export function captureInput(platform, opts = {}) {
  const width = Math.max(2, Math.round(Number(opts.width) || 1280));
  const height = Math.max(2, Math.round(Number(opts.height) || 720));
  const x = Math.max(0, Math.round(Number(opts.x) || 0));
  const y = Math.max(0, Math.round(Number(opts.y) || 0));
  const fps = Math.max(1, Math.round(Number(opts.fps) || 30));
  if (platform === "win32") {
    return {
      input: [
        "-f", "gdigrab", "-framerate", String(fps),
        "-offset_x", String(x), "-offset_y", String(y),
        "-video_size", `${width}x${height}`, "-i", "desktop",
      ],
      filter: null,
    };
  }
  if (platform === "darwin") {
    // `pixel_format nv12` is the screen device's native format; forcing yuv420p makes
    // avfoundation refuse the device ("selected pixel format is not supported").
    const device = String(opts.device || process.env.AITI_AVFOUNDATION_INPUT || "1:none");
    return {
      input: ["-f", "avfoundation", "-pixel_format", "nv12", "-framerate", String(fps), "-i", device],
      filter: `crop=${width}:${height}:${x}:${y}`,
    };
  }
  return {
    input: ["-f", "x11grab", "-framerate", String(fps), "-video_size", `${width}x${height}`, "-i", `${opts.display || ""}+${x},${y}`],
    filter: null,
  };
}

/** System-audio capture args for Windows (DirectShow) and macOS (AVFoundation). */
export function systemAudioArgs(platform, device, outFile = "system-audio.wav") {
  const name = String(device || "").trim();
  if (platform === "win32") {
    if (!name) throw new Error("Windows system audio needs a DirectShow device name (system.audio.device)");
    return ["-y", "-loglevel", "error", "-f", "dshow", "-i", `audio=${name}`, "-ac", "2", "-ar", "48000", outFile];
  }
  if (platform === "darwin") {
    if (!name) throw new Error("macOS system audio needs an AVFoundation audio device index/name (system.audio.device)");
    return ["-y", "-loglevel", "error", "-f", "avfoundation", "-i", `:${name}`, "-ac", "2", "-ar", "48000", outFile];
  }
  return null;
}

export function screenshotArgs(platform, opts = {}) {
  const cap = captureInput(platform, opts);
  return ["-y", "-loglevel", "error", ...cap.input, ...(cap.filter ? ["-vf", cap.filter] : []), "-frames:v", "1", opts.outFile || "shot.png"];
}

export function supportedNativeActions(platform) {
  if (platform === "linux") return ["os-wait", "os-screenshot", "os-launch", "os-focus", "os-waitFor", "os-click", "os-dblclick", "os-rightclick", "os-drag", "os-scroll", "os-type", "os-key", "os-window"];
  if (platform === "win32") return ["os-wait", "os-screenshot", "os-launch", "os-click", "os-dblclick", "os-rightclick", "os-drag", "os-scroll", "os-type", "os-key", "os-focus", "os-window"];
  if (platform === "darwin") return ["os-wait", "os-screenshot", "os-launch", "os-click", "os-type", "os-key", "os-focus", "os-window"];
  return ["os-wait", "os-screenshot", "os-launch"];
}

/** Parse ffmpeg's DirectShow device listing (Windows). */
export function parseWindowsAudioDevices(text) {
  const out = [];
  const re = /\[dshow[^\]]*\]\s+"([^"]+)"\s+\(audio\)/g;
  let m;
  while ((m = re.exec(String(text || "")))) {
    if (!out.some((d) => d.name === m[1])) out.push({ id: m[1], name: m[1] });
  }
  return out;
}

/** Parse ffmpeg's AVFoundation device listing (macOS), audio section only. */
/**
 * Screen index from `ffmpeg -f avfoundation -list_devices` output ("[1] Capture screen 0").
 * Returns null when the screen device is absent (permission denied / no GUI session).
 */
export function parseAvfoundationScreenIndex(text) {
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    const m = /\[(\d+)\]\s+Capture screen\b/i.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

export function parseMacAudioDevices(text) {
  const out = [];
  let audio = false;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (/AVFoundation audio devices:/i.test(line)) { audio = true; continue; }
    if (/AVFoundation video devices:/i.test(line)) { audio = false; continue; }
    if (!audio) continue;
    const clean = line.replace(/^\[[^\]]*\]\s*/, "");
    const m = /^\s*\[(\d+)\]\s+(.+?)\s*$/.exec(clean);
    if (m) out.push({ id: m[1], name: m[2] });
  }
  return out;
}

/** Parse `pactl list short sources` (Linux PulseAudio/PipeWire). */
export function parsePulseAudioDevices(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const cols = line.split(/\t+/);
    if (cols.length < 2) continue;
    const name = cols[1];
    if (!name) continue;
    out.push({ id: name, name, monitor: /\.monitor$/.test(name) });
  }
  return out;
}

/** Discover audio capture devices without opening a recorder. */
export async function listAudioDevices(platform = process.platform, opts = {}) {
  const { execFile } = await import("node:child_process");
  const run = (bin, args) => new Promise((resolve) => {
    execFile(bin, args, { timeout: 12_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
  });
  if (platform === "linux") {
    const r = await run("pactl", ["list", "short", "sources"]);
    if (r.err && !r.stdout) return { devices: [], error: r.err.message };
    return { devices: parsePulseAudioDevices(r.stdout) };
  }
  const ffmpeg = String(opts.ffmpeg || "ffmpeg");
  if (platform === "win32") {
    const r = await run(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"]);
    return { devices: parseWindowsAudioDevices(r.stderr + r.stdout) };
  }
  if (platform === "darwin") {
    const r = await run(ffmpeg, ["-f", "avfoundation", "-list_devices", "true", "-i", ""]);
    return { devices: parseMacAudioDevices(r.stderr + r.stdout) };
  }
  return { devices: [], error: `audio discovery is not implemented on ${platform}` };
}

/** Pick a loopback/monitor device from a discovered list, or "" when none exists. */
export function resolveLoopbackDevice(platform, devices) {
  const list = Array.isArray(devices) ? devices : [];
  if (platform === "linux") return list.find((d) => d.monitor)?.id || "";
  if (platform === "win32") {
    return list.find((d) => /stereo\s*mix|立体声混音|what\s*u\s*hear|wave\s*out|loopback|voicemeeter\s*out|cable\s*output/i.test(d.name || d.id || ""))?.id || "";
  }
  if (platform === "darwin") {
    return list.find((d) => /blackhole|loopback|soundflower|virtual/i.test(d.name || d.id || ""))?.id || "";
  }
  return "";
}
