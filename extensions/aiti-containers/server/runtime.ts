/**
 * aiti-containers · runtime layer.
 *
 * Responsibilities (deliberately narrow):
 *  - probe a container CLI (docker / podman / nerdctl) and its compose subcommand
 *  - execute argv arrays via execFile (never a shell string)
 *  - normalize the JSON-ish CLI output into stable resource models
 *  - turn CLI failures into actionable messages
 *
 * No state is persisted here; the probe cache lives in the caller (index.ts) so
 * a hot reload simply re-probes on the next request.
 */
import { execFile } from "node:child_process";
import { parsePortMappings, type PortMapping } from "./ports.ts";
import { basename } from "node:path";
import { promisify } from "node:util";

const pexecFile = promisify(execFile);

export type CliKind = "docker" | "podman" | "nerdctl";
export const CLI_KINDS: CliKind[] = ["docker", "podman", "nerdctl"];

export interface RuntimeInfo {
  /** False when no usable CLI was found. */
  ok: boolean;
  /** Executable to invoke (may be a custom path). */
  bin: string;
  kind: CliKind | "custom";
  version: string;
  compose: boolean;
  composeVersion: string;
  /** `ps --format json` (docker 23+): 100x faster than the `{{json .}}` template, which
   *  makes the engine compute expensive per-container fields. */
  psJson: boolean;
  /** Actionable message when ok is false (or when compose is missing). */
  error: string;
  /** Configured selector that produced this probe (auto / docker / podman / a path). */
  preference: string;
  probedAt: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run one CLI invocation. Non-zero exits are returned, not thrown. */
export async function runCli(bin: string, args: string[], opts: { timeout?: number } = {}): Promise<RunResult> {
  try {
    const r = await pexecFile(bin, args, {
      timeout: opts.timeout ?? 20000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
      env: process.env,
    });
    return { code: 0, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), timedOut: false };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; signal?: string; message?: string };
    const code = typeof err.code === "number" ? err.code : -1;
    return {
      code,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? ""),
      timedOut: !!(err.killed || err.signal === "SIGTERM"),
    };
  }
}

/** First dotted version in a string ("Docker version 26.1.3, build ..." -> "26.1.3"). */
export function firstVersion(text: string): string {
  const m = String(text || "").match(/\b(\d+\.\d+(?:\.\d+)?)\b/);
  return m ? m[1] : "";
}

/** True when the selector names one of the supported CLIs. */
function isKnownKind(value: string): value is CliKind {
  return (CLI_KINDS as string[]).includes(value);
}

async function probeOne(bin: string, preference: string): Promise<RuntimeInfo | null> {
  const v = await runCli(bin, ["--version"], { timeout: 8000 });
  if (v.code !== 0) return null;
  const version = firstVersion(v.stdout + " " + v.stderr);
  const c = await runCli(bin, ["compose", "version"], { timeout: 8000 });
  const compose = c.code === 0;
  const psJson = true;
  const base = basename(bin).replace(/\.exe$/i, "");
  const kind: CliKind | "custom" = isKnownKind(base) ? base : "custom";
  return {
    ok: true,
    bin,
    kind,
    version,
    compose,
    composeVersion: compose ? firstVersion(c.stdout + " " + c.stderr) : "",
    psJson,
    error: compose ? "" : "未探测到 compose 子命令：compose 项目操作不可用（其余功能正常）",
    preference,
    probedAt: Date.now(),
  };
}

/**
 * Probe the container runtime. `preferred` comes from the `cli` feature:
 * "auto" (default), a known kind, or an executable path.
 */
export async function detectRuntime(preferred = "auto"): Promise<RuntimeInfo> {
  const pref = String(preferred || "auto").trim();
  const lower = pref.toLowerCase();
  const candidates: Array<{ bin: string; pref: string }> = [];

  if (lower && lower !== "auto") {
    candidates.push({ bin: pref, pref });
  } else {
    for (const kind of CLI_KINDS) candidates.push({ bin: kind, pref: "auto" });
  }

  const attempts: string[] = [];
  for (const c of candidates) {
    const info = await probeOne(c.bin, c.pref);
    if (info) return info;
    attempts.push(c.bin);
  }

  return {
    ok: false,
    bin: "",
    kind: "docker",
    version: "",
    compose: false,
    composeVersion: "",
    psJson: false,
    error:
      "未找到可用的容器 CLI（已尝试：" + attempts.join(" / ") + "）。" +
      "请安装 docker / podman / nerdctl 并确保可执行文件在 PATH 中；" +
      "Linux 上还需要把当前用户加入 docker 组或使用 rootless 模式。",
    preference: pref || "auto",
    probedAt: Date.now(),
  };
}

/** Last resort: combine stdout and stderr (docker logs writes to both). */
export function mergedOutput(r: RunResult): string {
  const out = (r.stdout || "").replace(/\s+$/, "");
  const err = (r.stderr || "").replace(/\s+$/, "");
  if (out && err) return out + "\n" + err;
  return out || err;
}

const MAX_ERR = 4000;

/** Map common CLI failures to an actionable Chinese message (truncated). */
export function explainError(stderr: string, code?: number): string {
  const raw = String(stderr || "").trim();
  const s = raw.toLowerCase();
  const clip = (t: string) => (t.length > MAX_ERR ? t.slice(0, MAX_ERR) + "\n…(输出已截断)" : t);
  if (!s) return code ? "命令退出码 " + code : "未知错误";
  if (s.includes("permission denied") && (s.includes("docker.sock") || s.includes("podman.sock") || s.includes("unix socket"))) {
    return "无容器 socket 访问权限：把当前用户加入 docker 组（sudo usermod -aG docker $USER 后重新登录），或启用 rootless 模式。原始输出：\n" + clip(raw);
  }
  if (s.includes("cannot connect to the docker daemon") || s.includes("is the docker daemon running")) {
    return "容器 daemon 未运行或 socket 不可达：先启动 dockerd / podman socket（systemctl start docker / systemctl --user start podman.socket）。原始输出：\n" + clip(raw);
  }
  if (s.includes("command not found") || s.includes("enoent") || s.includes("executable file not found")) {
    return "未找到容器 CLI：请安装 docker / podman / nerdctl 并确保在 PATH 中。原始输出：\n" + clip(raw);
  }
  if (s.includes("no such container") || s.includes("no such object")) {
    return "目标不存在或已被删除（可刷新列表确认）。原始输出：\n" + clip(raw);
  }
  if (s.includes("conflict") && (s.includes("already in use") || s.includes("already exists"))) {
    return "名称或标签已被占用。原始输出：\n" + clip(raw);
  }
  return clip(raw);
}

/** Parse newline-delimited JSON objects (tolerates blank lines and stray text). */
export function parseJsonLines(text: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || (t[0] !== "{" && t[0] !== "[")) continue;
    try {
      const v = JSON.parse(t);
      if (Array.isArray(v)) {
        for (const item of v) if (item && typeof item === "object") rows.push(item as Record<string, unknown>);
      } else if (v && typeof v === "object") {
        rows.push(v as Record<string, unknown>);
      }
    } catch {
      /* skip malformed line */
    }
  }
  return rows;
}

/** Parse docker-style label strings: "k=v,k2=v2". Values keep their first '='. */
export function parseLabels(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const s = String(value ?? "").trim();
  if (!s) return out;
  for (const pair of s.split(",")) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1);
    if (k) out[k] = v;
  }
  return out;
}

const trim = (v: unknown): string => String(v ?? "").trim();
const asBool = (v: unknown): boolean => {
  const s = String(v ?? "").toLowerCase();
  return s === "true" || s === "1";
};

export interface ComposeRef {
  project: string;
  service: string;
  workingDir: string;
  configFiles: string;
}

export interface ContainerSummary {
  id: string;
  shortId: string;
  name: string;
  image: string;
  command: string;
  status: string;
  state: string;
  running: boolean;
  ports: string;
  createdAt: string;
  runningFor: string;
  networks: string;
  labels: Record<string, string>;
  compose: ComposeRef | null;
  portsList: PortMapping[];
}

/** Docker's `ps --format '{{json .}}'` has no State field; podman's does. */
function looksRunning(status: string, state: string): boolean {
  const s = state ? state.toLowerCase() : "";
  if (s) return s === "running" || s === "up";
  return /^(up|running)\b/i.test(status.trim());
}

export function parseContainers(stdout: string): ContainerSummary[] {
  return parseJsonLines(stdout)
    .map((r) => {
      const labels = parseLabels(r.Labels);
      const project = labels["com.docker.compose.project"] || labels["io.podman.compose.project"] || "";
      const service = labels["com.docker.compose.service"] || labels["io.podman.compose.service"] || "";
      const status = trim(r.Status);
      const state = trim(r.State);
      const id = trim(r.ID);
      const names = trim(r.Names);
      const compose: ComposeRef | null = project
        ? {
            project,
            service,
            workingDir: labels["com.docker.compose.project.working_dir"] || "",
            configFiles: labels["com.docker.compose.project.config_files"] || "",
          }
        : null;
      return {
        id,
        shortId: id.slice(0, 12),
        name: names.split(",")[0].trim() || id.slice(0, 12),
        image: trim(r.Image),
        command: trim(r.Command),
        status,
        state,
        running: looksRunning(status, state),
        ports: trim(r.Ports),
        createdAt: trim(r.CreatedAt),
        runningFor: trim(r.RunningFor) || trim(r.CreatedAt),
        networks: trim(r.Networks),
        labels,
        compose,
        portsList: parsePortMappings(r.Ports),
      };
    })
    .filter((c) => c.id || c.name);
}

export interface ImageSummary {
  id: string;
  repository: string;
  tag: string;
  digest: string;
  size: string;
  createdAt: string;
  dangling: boolean;
  ref: string;
}

export function parseImages(stdout: string): ImageSummary[] {
  const rows = parseJsonLines(stdout).map((r) => {
    const repository = trim(r.Repository);
    const tag = trim(r.Tag);
    const dangling = (!repository || repository === "<none>") && (!tag || tag === "<none>");
    return {
      id: trim(r.ID),
      repository: repository || "<none>",
      tag: tag || "<none>",
      digest: trim(r.Digest),
      size: trim(r.Size),
      createdAt: trim(r.CreatedAt),
      dangling,
      ref: dangling ? trim(r.ID).slice(0, 12) : repository + (tag && tag !== "<none>" ? ":" + tag : ""),
    };
  });
  // The same image can appear once per tag; keep each tag row (matches the VS Code explorer).
  return rows.filter((r) => r.id || r.repository !== "<none>");
}

export interface VolumeSummary {
  name: string;
  driver: string;
  scope: string;
  mountpoint: string;
  createdAt: string;
  labels: Record<string, string>;
}

export function parseVolumes(stdout: string): VolumeSummary[] {
  return parseJsonLines(stdout).map((r) => ({
    name: trim(r.Name),
    driver: trim(r.Driver) || "local",
    scope: trim(r.Scope),
    mountpoint: trim(r.Mountpoint),
    createdAt: trim(r.CreatedAt),
    labels: parseLabels(r.Labels),
  }));
}

export interface NetworkSummary {
  id: string;
  name: string;
  driver: string;
  scope: string;
  ipv6: boolean;
  internal: boolean;
  createdAt: string;
  labels: Record<string, string>;
}

export function parseNetworks(stdout: string): NetworkSummary[] {
  return parseJsonLines(stdout).map((r) => ({
    id: trim(r.ID) || trim(r.Id) || trim(r.Name),
    name: trim(r.Name),
    driver: trim(r.Driver),
    scope: trim(r.Scope),
    ipv6: asBool(r.IPv6),
    internal: asBool(r.Internal),
    createdAt: trim(r.CreatedAt),
    labels: parseLabels(r.Labels),
  }));
}

export interface SystemUsageRow {
  type: string;
  totalCount: number;
  active: number;
  size: string;
  reclaimable: string;
}

export function parseSystemUsage(stdout: string): SystemUsageRow[] {
  return parseJsonLines(stdout).map((r) => ({
    type: trim(r.Type),
    totalCount: Number(r.TotalCount ?? 0) || 0,
    active: Number(r.Active ?? 0) || 0,
    size: trim(r.Size),
    reclaimable: trim(r.Reclaimable),
  }));
}

/** Docker-style human size ("1.14GB", "964kB", "0B") -> bytes; null when unparseable. */
export function sizeBytes(text: string): number | null {
  const m = String(text || "").trim().match(/^([\d.]+)\s*(B|kB|KB|MB|GB|TB)?$/i);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const unit = (m[2] || "B").toUpperCase();
  const mult = unit === "B" ? 1 : unit === "KB" ? 1e3 : unit === "MB" ? 1e6 : unit === "GB" ? 1e9 : 1e12;
  return Math.round(v * mult);
}

export interface DfContainerRow {
  id: string;
  name: string;
  image: string;
  size: string;
  sizeBytes: number | null;
  running: boolean;
}

export interface DfImageRow {
  id: string;
  ref: string;
  dangling: boolean;
  size: string;
  sizeBytes: number | null;
  /** UNIQUE SIZE: bytes actually freed when this image is removed (shared layers stay). */
  uniqueSize: string;
  uniqueSizeBytes: number | null;
  inUse: boolean;
}

export interface DfVolumeRow {
  name: string;
  size: string;
  sizeBytes: number | null;
  links: number;
}

export interface DfCacheRow {
  id: string;
  size: string;
  sizeBytes: number | null;
  lastUsedAt: string;
  description: string;
  inUse: boolean;
}

export interface DfVerbose {
  containers: DfContainerRow[];
  images: DfImageRow[];
  volumes: DfVolumeRow[];
  cacheSizeBytes: number | null;
  cacheRows: DfCacheRow[];
}

/**
 * Parse the JSON form (`system df -v --format '{{json .}}'`), which carries exact
 * timestamps and per-row cache sizes — the tabwriter form only has relative ages.
 * Used for the build-cache age buckets in the prune dialog.
 */
export function parseSystemDfVerboseJson(stdout: string): { cache: DfCacheRow[]; cacheSizeBytes: number | null } {
  const rows = parseJsonLines(stdout);
  const cache: DfCacheRow[] = [];
  let cacheSizeBytes = 0;
  for (const r of rows) {
    const list = r.BuildCache;
    if (Array.isArray(list)) {
      for (const item of list as Record<string, unknown>[]) {
        const size = trim(item.Size);
        cache.push({
          id: trim(item.ID),
          size,
          sizeBytes: sizeBytes(size),
          lastUsedAt: trim(item.LastUsedAt),
          description: trim(item.Description),
          inUse: asBool(item.InUse),
        });
        cacheSizeBytes += sizeBytes(size) || 0;
      }
    }
  }
  return { cache, cacheSizeBytes: cache.length ? cacheSizeBytes : null };
}

const splitCols = (line: string): string[] => line.trim().split(/\s{2,}/).filter(Boolean);

const looksLikeId = (v: string): boolean => {
  const s = String(v || "").replace(/^sha256:/, "");
  return /^[0-9a-f]{6,}$/i.test(s);
};

/**
 * Parse `docker system df -v`: four tabwriter tables (containers / images /
 * volumes / build cache). Columns are mapped by the header row, so column
 * order changes between CLI versions are tolerated; rows whose identity field
 * does not look sane are skipped (guards against values containing 2+ spaces).
 */
export function parseSystemDfVerbose(stdout: string): DfVerbose {
  const lines = String(stdout || "").split(/\r?\n/);
  const out: DfVerbose = { containers: [], images: [], volumes: [], cacheSizeBytes: null, cacheRows: [] };
  let section = "";
  let head: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/space usage:$/i.test(line)) {
      section = /containers/i.test(line) ? "containers" : /images/i.test(line) ? "images" : /volumes/i.test(line) ? "volumes" : "";
      head = [];
      continue;
    }
    if (/^build cache usage:/i.test(line)) {
      section = "cache";
      const m = line.match(/build cache usage:\s*(.+)$/i);
      out.cacheSizeBytes = m ? sizeBytes(m[1]) : null;
      continue;
    }
    if (!section || section === "cache") continue;
    if (!head.length) {
      const cols = splitCols(line);
      if (cols.length >= 2) head = cols;
      continue;
    }
    const cells = splitCols(line);
    if (cells.length < head.length) continue;
    const at = (name: string): string => {
      const i = head.indexOf(name);
      return i >= 0 && i < cells.length ? cells[i] : "";
    };
    if (section === "containers") {
      const id = at("CONTAINER ID");
      const name = at("NAMES");
      const status = at("STATUS");
      if (!looksLikeId(id) || !name) continue;
      const size = at("SIZE");
      out.containers.push({ id, name, image: at("IMAGE"), size, sizeBytes: sizeBytes(size), running: /^up\b/i.test(status.trim()) });
    } else if (section === "images") {
      const id = at("IMAGE ID");
      if (!looksLikeId(id)) continue;
      const repo = at("REPOSITORY");
      const tag = at("TAG");
      const dangling = !repo || repo === "<none>";
      const size = at("SIZE");
      const uniqueSize = at("UNIQUE SIZE");
      const inUse = Number(at("CONTAINERS")) > 0;
      out.images.push({
        id,
        ref: dangling ? id : repo + (tag && tag !== "<none>" ? ":" + tag : ""),
        dangling,
        size,
        sizeBytes: sizeBytes(size),
        uniqueSize,
        uniqueSizeBytes: sizeBytes(uniqueSize),
        inUse,
      });
    } else if (section === "volumes") {
      const name = at("VOLUME NAME");
      const links = Number(at("LINKS"));
      if (!name || !Number.isFinite(links)) continue;
      const size = at("SIZE");
      out.volumes.push({ name, size, sizeBytes: sizeBytes(size), links });
    }
  }
  return out;
}
