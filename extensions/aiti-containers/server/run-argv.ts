/**
 * aiti-containers · pure `docker run` argv builder (no node builtins, no imports).
 *
 * Why a separate module: the run form shows a live "command to be executed" preview while the
 * user edits the fields, so the client bundle must run the exact same validation as the server.
 * Imported by `server/ops.ts` (action dispatch) and `client/src/entry.ts` (preview) — one source
 * of truth, zero drift. Keep this file dependency-free.
 */

export interface RunPort {
  /** Optional bind address: only literal IPv4 is accepted (keeps published ports off 0.0.0.0). */
  ip?: string;
  host?: number | string;
  container?: number | string;
}

export interface RunSpec {
  /** Image reference (`repo[:tag][@digest]`). */
  reference: string;
  name?: string;
  ports?: RunPort[];
  /** Inline `KEY=VALUE` pairs (`-e`). */
  env?: string[];
  /** Absolute path of a `KEY=VALUE` file (`--env-file`); the CLI reads it, so secrets stay out of argv. */
  envFile?: string;
  /** Volume specs: `name:/abs/path[:ro|rw]` or `/host/path:/abs/path[:ro|rw]`. */
  volumes?: string[];
  /** `--add-host` entries: `host:ip` or `host:host-gateway`. */
  addHosts?: string[];
  /** `--restart` policy: no | always | unless-stopped | on-failure[:N]. */
  restart?: string;
  /** Command override (whitespace split; quoting unsupported — documented in the form). */
  command?: string;
  rm?: boolean;
}

export type RunArgv = { ok: true; argv: string[] } | { ok: false; error: string };

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,200}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*=.{0,500}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const VOLUME_SPEC_RE = /^(.+):(\/[^:]*?)(?::(ro|rw))?$/;
const ADD_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}:([^\s:]+|host-gateway)$/;
const RESTART_RE = /^(no|always|unless-stopped|on-failure(:\d{1,6})?)$/;
const ENV_FILE_RE = /^(\/|[A-Za-z]:[\\/]).{0,498}$/;

/** Literal IPv4 only (an empty value is treated as "unset"). */
export function isIpv4(v: unknown): boolean {
  const s = String(v ?? "").trim();
  const m = IPV4_RE.exec(s);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) if (Number(m[i]) > 255) return false;
  return true;
}

function portNumber(v: unknown): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 0;
}

/**
 * Build the argv for `docker run [-d | -it] ...`. Validation is strict and rejects rather than
 * sanitizing: a wrong image ref must not silently become a different container.
 */
export function buildRunArgs(req: RunSpec, opts: { interactive?: boolean; defaultRm?: boolean } = {}): RunArgv {
  const reference = String(req?.reference ?? "").trim();
  if (!REF_RE.test(reference)) return { ok: false, error: "镜像 reference 非法（允许字母数字与 . _ / : @ -）" };

  const argv: string[] = ["run"];
  argv.push(opts.interactive ? "-it" : "-d");

  const rm = req?.rm === undefined ? opts.defaultRm === true : req.rm === true;
  if (rm) argv.push("--rm");

  const restart = String(req?.restart ?? "").trim();
  if (restart) {
    if (!RESTART_RE.test(restart)) return { ok: false, error: "重启策略非法（no / always / unless-stopped / on-failure[:N]）" };
    argv.push("--restart", restart);
  }

  const name = String(req?.name ?? "").trim();
  if (name) {
    if (!NAME_RE.test(name)) return { ok: false, error: "容器名非法（字母数字开头，允许 . _ -，≤64）" };
    argv.push("--name", name);
  }

  const ports = Array.isArray(req?.ports) ? req.ports : [];
  if (ports.length > 20) return { ok: false, error: "端口映射最多 20 条" };
  for (const p of ports) {
    const host = portNumber(p?.host);
    const container = portNumber(p?.container);
    if (!host || !container) return { ok: false, error: "端口映射非法（host/container 均需 1-65535）" };
    const ip = String(p?.ip ?? "").trim();
    if (ip && !isIpv4(ip)) return { ok: false, error: "端口绑定地址非法（只允许 IPv4 字面量）：" + ip.slice(0, 40) };
    argv.push("-p", (ip ? ip + ":" : "") + host + ":" + container);
  }

  const envFile = String(req?.envFile ?? "").trim();
  if (envFile) {
    if (!ENV_FILE_RE.test(envFile) || /[\r\n]/.test(envFile)) return { ok: false, error: "环境变量文件路径非法（需绝对路径）" };
    argv.push("--env-file", envFile);
  }

  const env = Array.isArray(req?.env) ? req.env : [];
  if (env.length > 50) return { ok: false, error: "环境变量最多 50 条" };
  for (const e of env) {
    const line = String(e ?? "").trim();
    if (!line) continue;
    if (!ENV_RE.test(line)) return { ok: false, error: "环境变量格式非法（KEY=VALUE）：" + line.slice(0, 40) };
    argv.push("-e", line);
  }

  const volumes = Array.isArray(req?.volumes) ? req.volumes : [];
  if (volumes.length > 20) return { ok: false, error: "数据卷最多 20 条" };
  for (const raw of volumes) {
    const spec = String(raw ?? "").trim();
    if (!spec) continue;
    if (/[\r\n\t]/.test(spec)) return { ok: false, error: "数据卷格式非法（含控制字符）：" + spec.slice(0, 60) };
    const m = VOLUME_SPEC_RE.exec(spec);
    if (!m) return { ok: false, error: "数据卷格式非法（source:/container/path[:ro]）：" + spec.slice(0, 60) };
    const source = m[1].trim();
    const isAbsPath = source.startsWith("/") || /^[A-Za-z]:[\\/]/.test(source);
    if (!isAbsPath && !VOLUME_NAME_RE.test(source)) return { ok: false, error: "数据卷来源非法（命名卷或绝对路径）：" + source.slice(0, 60) };
    argv.push("-v", spec);
  }

  const addHosts = Array.isArray(req?.addHosts) ? req.addHosts : [];
  if (addHosts.length > 20) return { ok: false, error: "--add-host 最多 20 条" };
  for (const raw of addHosts) {
    const spec = String(raw ?? "").trim();
    if (!spec) continue;
    if (!ADD_HOST_RE.test(spec)) return { ok: false, error: "--add-host 格式非法（host:ip）：" + spec.slice(0, 60) };
    const value = spec.slice(spec.indexOf(":") + 1);
    if (value !== "host-gateway" && !isIpv4(value)) return { ok: false, error: "--add-host 地址非法（IPv4 或 host-gateway）：" + value.slice(0, 40) };
    argv.push("--add-host", spec);
  }

  // Image ref comes before the command override: `docker run ... <ref> [cmd...]`.
  argv.push(reference);
  const command = String(req?.command ?? "").trim();
  if (command) {
    if (command.length > 500) return { ok: false, error: "命令过长（≤500）" };
    // Simple whitespace split; quoting is explicitly unsupported (documented in the form).
    for (const part of command.split(/\s+/)) if (part) argv.push(part);
  }
  return { ok: true, argv };
}

/** Human-readable one-liner for the run form preview (values with spaces/specials get quoted). */
export function formatArgv(bin: string, argv: string[]): string {
  const head = bin || "docker";
  return [head, ...argv].map((a) => (/[\s;'"$`|&<>()]/.test(a) ? JSON.stringify(a) : a)).join(" ");
}
