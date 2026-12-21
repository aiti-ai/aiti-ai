"use strict";

// Windows service awareness for the pi-web CLI.
//
// A pi-web started by a Windows service (NSSM, a service host, a scheduled
// task launcher) runs under the service's identity and is often restarted by
// its manager when killed. Stopping such a server means stopping the SERVICE:
// taskkill is denied from a normal shell (another or a higher-privileged
// account) and is undone by the manager's restart policy even when it works.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawnSync } = require("child_process");

const SERVICE_POLL_MS = 200;
const SERVICE_TIMEOUT_MS = 30_000;

// sc.exe STATE codes. The numbers are language-independent (the state names
// next to them happen to be English on every Windows).
const SERVICE_STATE = {
  STOPPED: 1,
  START_PENDING: 2,
  STOP_PENDING: 3,
  RUNNING: 4,
  CONTINUE_PENDING: 5,
  PAUSE_PENDING: 6,
  PAUSED: 7,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function serviceStateName(state) {
  const name = Object.keys(SERVICE_STATE).find((key) => SERVICE_STATE[key] === state);
  return name ? name.toLowerCase().replace(/_/g, " ") : `state ${state ?? "unknown"}`;
}

function outputOf(result) {
  const out = result.stdout ?? "";
  const err = result.stderr ?? "";
  if (Buffer.isBuffer(out) && Buffer.isBuffer(err)) return Buffer.concat([out, err]);
  return `${out}${err}`;
}

/** Text of a Windows console program's output.
 *
 *  Redirected console output is written in the OEM code page (GBK on Chinese
 *  Windows), not UTF-8: decoding it as UTF-8 turns taskkill's own message into
 *  mojibake. Plain ASCII (the usual English text) decodes as UTF-8; anything
 *  else is decoded with the code page `chcp` reports. */
function decodeConsoleBuffer(output, { run = spawnSync } = {}) {
  if (typeof output === "string") return output;
  const buffer = Buffer.isBuffer(output) ? output : Buffer.from(output ?? "");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    // Not UTF-8: fall through to the console code page.
  }
  let codePage = 0;
  const chcp = run("cmd", ["/d", "/s", "/c", "chcp"], { encoding: "buffer", windowsHide: true });
  if (chcp && chcp.status === 0) {
    const digits = /\d+/.exec(Buffer.from(chcp.stdout ?? "").toString("latin1"));
    if (digits) codePage = Number(digits[0]);
  }
  const label = {
    65001: "utf-8",
    936: "gbk",
    54936: "gb18030",
    932: "shift_jis",
    949: "euc-kr",
    950: "big5",
    874: "windows-874",
    1252: "windows-1252",
  }[codePage];
  try {
    return new TextDecoder(label ?? "windows-1252").decode(buffer);
  } catch {
    return buffer.toString("latin1");
  }
}

// Access-denied text in any locale: taskkill says "拒绝访问。" / "Access is cjk-ok
// denied.", sc prefixes it with the error number ("[SC] OpenService 失败 5:"). cjk-ok
const ACCESS_DENIED = /拒绝访问|access is denied|(?:failed|失败)\s*:?\s*5\b/i;

function isAccessDenied(text) {
  return ACCESS_DENIED.test(String(text ?? ""));
}

/** taskkill the whole tree; throws with `code: "EACCES"` when Windows denies it. */
function killProcessTree(pid, { run = spawnSync } = {}) {
  const result = run("taskkill", ["/pid", String(pid), "/T", "/F"], { encoding: "buffer", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status === 0) return;
  const output = decodeConsoleBuffer(outputOf(result), { run }).trim();
  const error = new Error(output || `taskkill exited ${result.status}`);
  if (isAccessDenied(output)) error.code = "EACCES";
  throw error;
}

/** The Windows service that owns `pid`, if any.
 *
 *  Walk the process tree upwards and match it against the SCM's services (the
 *  service host is an ancestor of everything it starts: nssm.exe for NSSM,
 *  svc-host for the service-tunnels host, ...). `selfInside` says whether the
 *  current process is itself part of that service - stopping it would end us.
 *  Returns null when there is no service, or when PowerShell cannot tell. */
function findOwningService(pid, { run = spawnSync, platform = process.platform, self = process.pid } = {}) {
  if (platform !== "win32" || !Number.isInteger(Number(pid)) || Number(pid) <= 0) return null;
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "function Get-Chain([int]$p) { $c = @(); while ($p -gt 0) { $c += $p; $o = Get-CimInstance Win32_Process -Filter \"ProcessId=$p\"; if (-not $o) { break }; $p = [int]$o.ParentProcessId }; ,$c }",
    `$target = Get-Chain ${Number(pid)}`,
    "$svc = Get-CimInstance Win32_Service | Where-Object { $target -contains $_.ProcessId } | Select-Object -First 1",
    `if ($svc) { $self = Get-Chain ${Number(self)}; $payload = [pscustomobject]@{ name = $svc.Name; state = $svc.State; startName = $svc.StartName; pid = [int]$svc.ProcessId; selfInside = ($self -contains [int]$svc.ProcessId) }; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress))) }`,
  ].join("; ");
  const result = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return null;
  const encoded = result.stdout.trim();
  if (!encoded) return null;
  try {
    const service = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    return service && typeof service.name === "string" ? service : null;
  } catch {
    return null;
  }
}

/** sc.exe's numeric state for a service, or null when it is unknown/unreadable. */
function queryServiceState(name, { run = spawnSync } = {}) {
  const result = run("sc", ["query", name], { encoding: "buffer", windowsHide: true });
  if (result.error || result.status !== 0) return null;
  const text = Buffer.from(result.stdout ?? "").toString("latin1");
  const match = /STATE\s*:\s*(\d+)/i.exec(text);
  return match ? Number(match[1]) : null;
}

/** Stop a service and wait until the SCM reports it stopped.
 *
 *  `sc stop` is asynchronous and needs administrator rights: an access-denied
 *  answer is reported as `reason: "denied"` instead of a timeout, so the CLI
 *  can tell the user what to do. */
async function stopService(name, { run = spawnSync, wait = sleep, timeoutMs = SERVICE_TIMEOUT_MS } = {}) {
  const result = run("sc", ["stop", name], { encoding: "buffer", windowsHide: true });
  if (result.error) throw result.error;
  const output = decodeConsoleBuffer(outputOf(result), { run }).trim();
  const denied = isAccessDenied(output);
  for (let waited = 0; ; waited += SERVICE_POLL_MS) {
    const state = queryServiceState(name, { run });
    // Unknown: the service is gone (or unreadable) - nothing left to stop.
    if (state === null || state === SERVICE_STATE.STOPPED) return { ok: true, state };
    if (denied) return { ok: false, reason: "denied", state, output };
    if (waited >= timeoutMs) return { ok: false, reason: "timeout", state, output };
    await wait(SERVICE_POLL_MS);
  }
}

/** Start a service and wait until it reports running (best effort). */
async function startService(name, { run = spawnSync, wait = sleep, timeoutMs = SERVICE_TIMEOUT_MS } = {}) {
  const result = run("sc", ["start", name], { encoding: "buffer", windowsHide: true });
  if (result.error) throw result.error;
  const output = decodeConsoleBuffer(outputOf(result), { run }).trim();
  for (let waited = 0; ; waited += SERVICE_POLL_MS) {
    const state = queryServiceState(name, { run });
    if (state === SERVICE_STATE.RUNNING) return { ok: true, state };
    if (state === null || waited >= timeoutMs) return { ok: false, state, output };
    await wait(SERVICE_POLL_MS);
  }
}

module.exports = {
  SERVICE_POLL_MS,
  SERVICE_STATE,
  SERVICE_TIMEOUT_MS,
  decodeConsoleBuffer,
  findOwningService,
  isAccessDenied,
  killProcessTree,
  queryServiceState,
  serviceStateName,
  startService,
  stopService,
};
