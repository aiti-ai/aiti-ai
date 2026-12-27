/**
 * aiti-editor · OCR auto-install (server side).
 *
 * The image viewer always offers text extraction; when the host has no OCR engine the
 * client asks this module to install one instead of hiding the button. Installing is a
 * long, noisy, privileged operation, so it is modelled as one background job:
 *
 *   POST /ocr/install (NDJSON stream) → subscribeOcrInstall()
 *     - first caller starts the job; later callers attach to the running one
 *       (replaying its log) instead of starting a second package-manager run
 *     - a client disconnect only unsubscribes; the package manager is never killed
 *       mid-install (that can leave dpkg/rpm in a broken state)
 *     - only the total timeout terminates the child
 *
 * The command table is fixed and derived from the platform: no request input ever
 * reaches an argv, so this endpoint cannot be used to run arbitrary commands. It runs
 * with the same privileges as the pi-web service account (which already exposes the
 * terminal/agent tools), and `sudo -n` is used only when passwordless sudo works.
 *
 * Language data falls back to a user-writable tessdata directory: when the system
 * tessdata is not writable (Windows Program Files, distro-owned paths), chi_sim is
 * downloaded there, existing languages are seeded from the system directory, and
 * `ocr.json.tessdataDir` makes tesseract read it. That path needs no privileges.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import { execFileAsync, whichBin } from "@aiti-ai/ext-shared/exec-async";
import { invalidateOcrCaches, ocrStatus, readOcrConfig, tesseractBin, tesseractLangs } from "./ocr.ts";

// ── install plan (pure: the whole platform matrix is unit-testable) ─────────

export interface OcrInstallEnv {
  platform: NodeJS.Platform;
  /** POSIX uid; null on platforms without one (Windows). */
  uid: number | null;
  /** Passwordless sudo works (Linux, non-root). */
  canSudo: boolean;
  hasBin: boolean;
  hasChiSim: boolean;
  mcpConfigured: boolean;
  /** Package managers found on PATH, in preference order. */
  packageManagers: string[];
  hasBrew: boolean;
  hasWinget: boolean;
}

export type OcrInstallStep =
  | { kind: "cmd"; id: string; label: string; cmd: string; args: string[]; fatal: boolean }
  | { kind: "lang-data"; id: string; label: string };

export interface OcrInstallPlan {
  steps: OcrInstallStep[];
  /** Nothing to do (already usable). */
  hint?: string;
  /** Hard stop before running anything (unsupported platform / no privilege). */
  error?: string;
  /** Manual command(s) to show the user (and the AI helper) when automation cannot run. */
  manual?: string[];
}

const PM_PREFERENCE = ["apt-get", "dnf", "yum", "pacman", "apk", "zypper"];

const LANG_STEP: OcrInstallStep = {
  kind: "lang-data", id: "lang-data", label: "Ensuring Chinese language data (chi_sim)",
};

/**
 * Decide what to run. `hasBin`/`hasChiSim` describe the current machine; the plan is
 * intentionally conservative: a missing language pack is handled by the privilege-free
 * `lang-data` step, so a host without passwordless sudo can still become usable.
 */
export function planOcrInstall(env: OcrInstallEnv): OcrInstallPlan {
  if (env.mcpConfigured) return { steps: [], hint: "MCP OCR is configured" };
  if (env.hasBin && env.hasChiSim) return { steps: [], hint: "OCR is already available" };

  const steps: OcrInstallStep[] = [];
  const manual: string[] = [];

  if (!env.hasBin) {
    const engine = engineSteps(env);
    if (engine.error) return { ...engine, manual: engine.manual };
    steps.push(...engine.steps);
    manual.push(...(engine.manual || []));
  }
  if (!env.hasChiSim) steps.push(LANG_STEP);

  return { steps, manual: manual.length ? manual : undefined };
}

/** Engine install step(s) for the platform; empty when no supported package manager exists. */
function engineSteps(env: OcrInstallEnv): { steps: OcrInstallStep[]; error?: string; manual?: string[] } {
  const cmdStep = (id: string, label: string, argv: string[], fatal = true): OcrInstallStep => ({
    kind: "cmd", id, label, cmd: argv[0], args: argv.slice(1), fatal,
  });

  if (env.platform === "linux") {
    const pm = PM_PREFERENCE.find((p) => env.packageManagers.includes(p));
    if (!pm) {
      return { steps: [], error: "No supported package manager found on the server", manual: ["Install tesseract-ocr manually (apt/dnf/pacman/apk/zypper)"] };
    }
    if (env.uid !== 0 && !env.canSudo) {
      return {
        steps: [],
        error: "Administrator privileges needed (sudo requires a password)",
        manual: [sudoHint(pm)],
      };
    }
    const sh = (argv: string[]) => (env.uid === 0 ? argv : ["sudo", ...argv]);
    if (pm === "apt-get") {
      return {
        steps: [
          cmdStep("apt-update", "Refreshing package lists (apt-get update)", sh(["apt-get", "update", "-y"]), false),
          cmdStep("engine", "Installing tesseract (apt)", sh(["apt-get", "install", "-y", "--no-install-recommends", "tesseract-ocr"])),
        ],
        manual: [sudoHint(pm)],
      };
    }
    if (pm === "dnf" || pm === "yum") {
      return {
        steps: [cmdStep("engine", "Installing tesseract (" + pm + ")", sh([pm, "install", "-y", "tesseract"]))],
        manual: [sudoHint(pm)],
      };
    }
    if (pm === "pacman") {
      return {
        steps: [
          cmdStep("pacman-sync", "Refreshing package lists (pacman -Sy)", sh(["pacman", "-Sy", "--noconfirm"]), false),
          cmdStep("engine", "Installing tesseract (pacman)", sh(["pacman", "-S", "--noconfirm", "--needed", "tesseract"])),
        ],
        manual: [sudoHint(pm)],
      };
    }
    if (pm === "apk") {
      return { steps: [cmdStep("engine", "Installing tesseract (apk)", sh(["apk", "add", "--no-cache", "tesseract-ocr"]))], manual: [sudoHint(pm)] };
    }
    // zypper
    return { steps: [cmdStep("engine", "Installing tesseract (zypper)", sh(["zypper", "--non-interactive", "install", "tesseract-ocr"]))], manual: [sudoHint(pm)] };
  }

  if (env.platform === "darwin") {
    if (!env.hasBrew) return { steps: [], error: "Homebrew (brew) not found", manual: ["brew install tesseract"] };
    return {
      steps: [cmdStep("engine", "Installing tesseract (brew)", ["brew", "install", "tesseract"])],
      manual: ["brew install tesseract"],
    };
  }

  if (env.platform === "win32") {
    if (!env.hasWinget) {
      return {
        steps: [],
        error: "winget not found",
        manual: ["winget install --id UB-Mannheim.TesseractOCR -e"],
      };
    }
    return {
      steps: [cmdStep("engine", "Installing tesseract (winget)",
        ["winget", "install", "--id", "UB-Mannheim.TesseractOCR", "-e", "--silent", "--accept-source-agreements", "--accept-package-agreements"])],
      manual: ["winget install --id UB-Mannheim.TesseractOCR -e"],
    };
  }

  return { steps: [], error: "Unsupported platform: " + env.platform, manual: [] };
}

function sudoHint(pm: string): string {
  const table: Record<string, string> = {
    "apt-get": "sudo apt-get install -y tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng",
    dnf: "sudo dnf install -y tesseract tesseract-langpack-chi_sim tesseract-langpack-eng",
    yum: "sudo yum install -y tesseract tesseract-langpack-chi_sim tesseract-langpack-eng",
    pacman: "sudo pacman -S --noconfirm tesseract tesseract-data-chi_sim tesseract-data-eng",
    apk: "sudo apk add --no-cache tesseract-ocr tesseract-ocr-data-chi_sim tesseract-ocr-data-eng",
    zypper: "sudo zypper install -y tesseract-ocr tesseract-ocr-traineddata-chinese-simplified tesseract-ocr-traineddata-english",
  };
  return table[pm] || "Install tesseract-ocr and the chi_sim language data manually";
}

/** Probe the machine for the plan inputs (one bounded set of cheap calls). */
export async function probeInstallEnv(configDir: string): Promise<OcrInstallEnv> {
  const bin = tesseractBin(configDir);
  const langs = bin ? await tesseractLangs(configDir, true) : [];
  const cfg = readOcrConfig(configDir);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let canSudo = false;
  if (process.platform === "linux" && uid !== 0) {
    try {
      await execFileAsync("sudo", ["-n", "true"], { timeoutMs: 5000 });
      canSudo = true;
    } catch { /* password prompt, no sudo, or policy denial */ }
  }
  return {
    platform: process.platform,
    uid,
    canSudo,
    hasBin: Boolean(bin),
    hasChiSim: langs.includes("chi_sim"),
    mcpConfigured: Boolean(cfg?.provider === "mcp" && cfg?.mcp?.url && cfg?.mcp?.tool),
    packageManagers: PM_PREFERENCE.filter((p) => whichBin(p)),
    hasBrew: Boolean(whichBin("brew")),
    hasWinget: await wingetAvailable(),
  };
}

/**
 * winget is usually an App Execution Alias under WindowsApps: a reparse point whose
 * stat() fails with EACCES, so whichBin says "missing" while `winget` runs fine.
 * Ask the alias itself (bounded, hidden window) instead of trusting the file check.
 */
async function wingetAvailable(): Promise<boolean> {
  if (whichBin("winget")) return true;
  if (process.platform !== "win32") return false;
  try {
    await execFileAsync("winget", ["--version"], { timeoutMs: 8000 });
    return true;
  } catch {
    return false;
  }
}

// ── language data (privilege-free fallback) ────────────────────────────────

const CHI_SIM_SOURCES = [
  "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/chi_sim.traineddata",
  "https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata_fast@main/chi_sim.traineddata",
  "https://ghproxy.net/https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/chi_sim.traineddata",
];

/** Tessdata directory tesseract would use without an override (parsed from --list-langs). */
async function systemTessdataDir(bin: string): Promise<string | null> {
  try {
    const out = await execFileAsync(bin, ["--list-langs"], { timeoutMs: 15_000 });
    const m = /in "([^"]+)"/i.exec(out);
    if (m && existsSync(m[1])) return m[1];
  } catch { /* fall through to the usual locations */ }
  const guesses = process.platform === "win32"
    ? [join(process.env.ProgramFiles || "C:\\Program Files", "Tesseract-OCR", "tessdata")]
    : process.platform === "darwin"
      ? ["/opt/homebrew/share/tessdata", "/usr/local/share/tessdata"]
      : ["/usr/share/tesseract-ocr/5/tessdata", "/usr/share/tesseract-ocr/4.00/tessdata", "/usr/share/tessdata"];
  return guesses.find((p) => existsSync(p)) || null;
}

/** Download one file, trying mirrors in order; atomic rename into place. */
async function downloadFile(dst: string, sources: string[], emit: Emit): Promise<boolean> {
  for (const url of sources) {
    emit({ type: "log", line: "Downloading chi_sim.traineddata ← " + url });
    try {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(90_000) });
      if (!res.ok) {
        emit({ type: "log", line: "  HTTP " + res.status });
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 100_000) {
        emit({ type: "log", line: "  response too small (" + buf.length + " bytes), trying next mirror" });
        continue;
      }
      const tmp = dst + ".tmp-" + process.pid;
      writeFileSync(tmp, buf);
      renameSync(tmp, dst);
      emit({ type: "log", line: "  saved " + buf.length + " bytes" });
      return true;
    } catch (e) {
      emit({ type: "log", line: "  " + String((e as Error)?.message || e) });
    }
  }
  return false;
}

/**
 * Make chi_sim visible to tesseract without privileges: seed a local tessdata with the
 * system language files, add chi_sim, and point ocr.json at it.
 */
export async function ensureLangData(configDir: string, emit: Emit): Promise<{ ok: boolean; error?: string }> {
  if (!configDir) return { ok: false, error: "config directory is unavailable" };
  const bin = tesseractBin(configDir);
  if (!bin) return { ok: false, error: "tesseract is not installed" };
  let langs = await tesseractLangs(configDir, true);
  if (langs.includes("chi_sim")) return { ok: true };

  const cfg = readOcrConfig(configDir) || {};
  const localDir = join(configDir, "tessdata");
  mkdirSync(localDir, { recursive: true });
  const sources = [await systemTessdataDir(bin), cfg.tessdataDir].filter(Boolean) as string[];
  for (const src of sources) {
    if (resolve(src) === resolve(localDir)) continue;
    try {
      for (const name of readdirSync(src)) {
        if (!name.endsWith(".traineddata")) continue;
        const dst = join(localDir, name);
        if (!existsSync(dst)) copyFileSync(join(src, name), dst);
      }
    } catch { /* unreadable source: skip, the needed language is downloaded below */ }
  }

  const dst = join(localDir, "chi_sim.traineddata");
  if (!existsSync(dst) || statSync(dst).size < 100_000) {
    emit({ type: "log", line: "Chinese language data missing; fetching chi_sim into " + localDir });
    if (!(await downloadFile(dst, CHI_SIM_SOURCES, emit))) {
      return { ok: false, error: "Could not download the Chinese language data (network). Install tesseract-ocr-chi-sim or copy chi_sim.traineddata manually." };
    }
  }

  writeOcrConfigAtomic(configDir, { ...cfg, tessdataDir: localDir });
  invalidateOcrCaches();
  langs = await tesseractLangs(configDir, true);
  if (!langs.includes("chi_sim")) {
    return { ok: false, error: "chi_sim.traineddata is in place but tesseract does not list it (check tessdataDir)." };
  }
  emit({ type: "log", line: "chi_sim is now available (tessdataDir=" + localDir + ")" });
  return { ok: true };
}

function writeOcrConfigAtomic(configDir: string, cfg: Record<string, unknown>): void {
  mkdirSync(configDir, { recursive: true });
  const target = join(configDir, "ocr.json");
  const tmp = target + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  renameSync(tmp, target);
}

/** Common winget/installer locations (the Windows service PATH predates the install). */
export function windowsTesseractCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = env.LOCALAPPDATA;
  return [
    win32.join(pf, "Tesseract-OCR", "tesseract.exe"),
    win32.join(pf86, "Tesseract-OCR", "tesseract.exe"),
    ...(local ? [win32.join(local, "Programs", "Tesseract-OCR", "tesseract.exe")] : []),
  ];
}

/**
 * Windows services keep the PATH they were started with, so a fresh install stays
 * invisible to discovery. Adopt a known install location into ocr.json instead of
 * asking the user to restart the service.
 */
async function adoptWindowsEngine(configDir: string, emit: Emit): Promise<void> {
  if (tesseractBin(configDir)) return;
  const hit = windowsTesseractCandidates().find((p) => existsSync(p));
  if (!hit) return;
  const cfg = readOcrConfig(configDir) || {};
  writeOcrConfigAtomic(configDir, { ...cfg, bin: hit });
  invalidateOcrCaches();
  emit({ type: "log", line: "tesseract is outside PATH; wrote bin to ocr.json: " + hit });
}

// ── streaming job (single instance, replay + live subscribers) ─────────────

export type Emit = (ev: OcrInstallEvent) => void;

export interface OcrInstallStatus {
  available: boolean;
  provider: string;
  langs: string[];
  mcpConfigured: boolean;
  bin: string | null;
}

export type OcrInstallEvent =
  | { type: "open"; running: boolean }
  | { type: "log"; line: string }
  | { type: "step"; id: string; label: string }
  | { type: "done"; ok: boolean; error: string | null; status: OcrInstallStatus | null; ms: number };

export type OcrInstallDone = Extract<OcrInstallEvent, { type: "done" }>;

export interface OcrInstallJob {
  /** Events emitted before subscribing (the endpoint writes them first). */
  replay: OcrInstallEvent[];
  subscribe(cb: (ev: OcrInstallEvent) => void): () => void;
  /** Resolves with the terminal event (same promise for every attached caller). */
  result: Promise<OcrInstallDone>;
}

export interface OcrInstallDeps {
  probeEnv: (configDir: string) => Promise<OcrInstallEnv>;
  runCmd: (step: Extract<OcrInstallStep, { kind: "cmd" }>, emit: Emit, timeoutMs: number) => Promise<{ code: number | null; error?: string }>;
  ensureLangData: (configDir: string, emit: Emit) => Promise<{ ok: boolean; error?: string }>;
  status: (configDir: string, refresh: boolean) => Promise<OcrInstallStatus>;
}

const STEP_TIMEOUT_MS = 5 * 60_000;
const TOTAL_TIMEOUT_MS = 10 * 60_000;

function defaultDeps(): OcrInstallDeps {
  return {
    probeEnv: probeInstallEnv,
    runCmd: runCmdStreaming,
    ensureLangData,
    // ocrStatus's return value is this snapshot plus maxBytes (structurally compatible).
    status: (configDir, refresh) => ocrStatus(configDir, refresh),
  };
}

/** Run the plan, emitting log/step events; always resolves with the terminal event. */
export async function runOcrInstall(configDir: string, emit: Emit, deps: OcrInstallDeps = defaultDeps()): Promise<OcrInstallDone> {
  const started = Date.now();
  const finish = (ok: boolean, error: string | null, status: OcrInstallStatus | null = null): OcrInstallDone => {
    const ev: OcrInstallDone = { type: "done", ok, error, status, ms: Date.now() - started };
    emit(ev);
    return ev;
  };
  emit({ type: "open", running: true });
  try {
    const env = await deps.probeEnv(configDir);
    const plan = planOcrInstall(env);
    if (plan.error) {
      emit({ type: "log", line: "Cannot auto-install: " + plan.error });
      for (const m of plan.manual || []) emit({ type: "log", line: "Manual: " + m });
      return finish(false, plan.error, await deps.status(configDir, true).catch(() => null));
    }
    if (plan.hint && !plan.steps.length) {
      emit({ type: "log", line: plan.hint });
      return finish(true, null, await deps.status(configDir, true).catch(() => null));
    }
    for (const step of plan.steps) {
      emit({ type: "step", id: step.id, label: step.label });
      const remaining = Math.max(1000, TOTAL_TIMEOUT_MS - (Date.now() - started));
      if (step.kind === "lang-data") {
        const r = await deps.ensureLangData(configDir, emit);
        if (!r.ok) return finish(false, r.error || "Chinese language data is unavailable");
        continue;
      }
      const r = await deps.runCmd(step, emit, Math.min(STEP_TIMEOUT_MS, remaining));
      // A package manager may have just created the binary while PATH itself is unchanged:
      // the engine probe caches by PATH string, so it must be dropped before the next step.
      invalidateOcrCaches();
      if (step.id === "engine" && env.platform === "win32") await adoptWindowsEngine(configDir, emit);
      if (r.error) emit({ type: "log", line: "[" + step.id + "] " + r.error });
      if (step.fatal && r.code !== 0) {
        return finish(false, step.label + " failed (exit " + String(r.code ?? "?") + ")");
      }
    }
    invalidateOcrCaches();
    const status = await deps.status(configDir, true);
    const ok = Boolean(status?.available) && (status.provider === "mcp" || (status.langs || []).includes("chi_sim"));
    return finish(ok, ok ? null : (status?.bin ? "Chinese language data is missing" : "No OCR engine detected after install"), status);
  } catch (e) {
    return finish(false, String((e as Error)?.message || e));
  }
}

let currentJob: { events: OcrInstallEvent[]; subs: Set<(ev: OcrInstallEvent) => void>; result: Promise<OcrInstallDone> } | null = null;

/** Start the install, or attach to the one already running. */
export function subscribeOcrInstall(configDir: string): OcrInstallJob {
  if (!currentJob) {
    const events: OcrInstallEvent[] = [];
    const subs = new Set<(ev: OcrInstallEvent) => void>();
    const emit: Emit = (ev) => {
      events.push(ev);
      if (events.length > 400) events.splice(0, events.length - 400);
      for (const cb of [...subs]) {
        try { cb(ev); } catch { /* one broken subscriber must not stop the stream */ }
      }
    };
    const entry = { events, subs, result: null as unknown as Promise<OcrInstallDone> };
    entry.result = runOcrInstall(configDir, emit).finally(() => { if (currentJob === entry) currentJob = null; });
    currentJob = entry;
  }
  const job = currentJob;
  return {
    replay: job.events.slice(-200),
    subscribe: (cb) => {
      job.subs.add(cb);
      return () => { job.subs.delete(cb); };
    },
    result: job.result,
  };
}

// ── child process streaming ────────────────────────────────────────────────

/** Spawn one fixed command, forwarding stdout/stderr line by line. */
export function runCmdStreaming(
  step: Extract<OcrInstallStep, { kind: "cmd" }>,
  emit: Emit,
  timeoutMs: number,
): Promise<{ code: number | null; error?: string }> {
  return new Promise((resolvePromise) => {
    emit({ type: "log", line: "$ " + [step.cmd, ...step.args].join(" ") });
    let child: ChildProcess;
    try {
      child = spawn(step.cmd, step.args, { windowsHide: true, env: process.env });
    } catch (e) {
      resolvePromise({ code: null, error: String((e as Error)?.message || e) });
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const done = (r: { code: number | null; error?: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (heartbeat) clearInterval(heartbeat);
      resolvePromise(r);
    };
    const kill = (sig: NodeJS.Signals) => { try { child.kill(sig); } catch { /* already gone */ } };
    timer = setTimeout(() => {
      emit({ type: "log", line: "[" + step.id + "] timeout after " + Math.round(timeoutMs / 1000) + "s, terminating" });
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 5000).unref?.();
    }, timeoutMs);
    // Keepalive, not polling: long silent downloads would otherwise let proxies time out.
    heartbeat = setInterval(() => emit({ type: "log", line: "…" }), 15_000);
    heartbeat.unref?.();
    const pipe = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return;
      let buf = "";
      stream.on("data", (chunk: Buffer | string) => {
        buf += String(chunk);
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        for (const line of lines) if (line.trim()) emit({ type: "log", line });
      });
      stream.on("end", () => { if (buf.trim()) emit({ type: "log", line: buf }); });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on("error", (e) => done({ code: null, error: String((e as Error)?.message || e) }));
    child.on("close", (code) => done({ code }));
  });
}
