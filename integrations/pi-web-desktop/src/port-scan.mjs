// Listening TCP port enumeration for instance discovery.
//
// Discovery assumes no port: the machine's own listener table is the source of
// truth. Every row is `{ port, pid, command, cwd }` — command and cwd are
// best-effort (null where the platform does not hand them out), and are what
// the home UI uses to identify an instance as port@cwd.
//
//   linux   /proc/net/tcp(6) listener inodes + /proc/<pid>/fd — no external tools
//   darwin  lsof -FpnP -iTCP -sTCP:Listen (work dir via lsof -d cwd)
//   win32   netstat -ano (command/cwd unavailable in this pass: null)

import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

function exec(cmd, args, { platform = process.platform } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf8", timeout: 10_000, windowsHide: platform === "win32" }, (error, stdout) => {
      resolve(error ? "" : String(stdout || ""));
    });
  });
}

/** Linux: every LISTEN socket (IPv4+IPv6) mapped to its owning pid. */
async function scanLinux() {
  const listeners = new Map(); // socket inode → port
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = readFileSync(table, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const columns = line.trim().split(/\s+/);
      // sl local_address rem_address st … — st "0A" is LISTEN
      if (columns[3] !== "0A") continue;
      const port = parseInt(columns[1].split(":")[1], 16);
      const inode = columns[9];
      if (Number.isInteger(port) && inode) listeners.set(inode, port);
    }
  }
  const rows = [];
  let pids = [];
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return rows;
  }
  for (const pid of pids) {
    // A process may listen on several ports (a bun launcher holding the pi-web
    // port plus internal sockets, a next dev with its HMR port) — collect all
    // of them, the identity probe decides which one serves pi-web.
    const ports = new Set();
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        let target = null;
        try {
          target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        } catch {
          continue;
        }
        const match = /^socket:\[(\d+)\]$/.exec(target);
        if (match && listeners.has(match[1])) ports.add(listeners.get(match[1]));
      }
    } catch {
      continue;
    }
    if (!ports.size) continue;
    let command = null;
    let cwd = null;
    try {
      command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() || null;
    } catch {}
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`);
    } catch {}
    for (const port of ports) rows.push({ port, pid: Number(pid), command, cwd });
  }
  return rows;
}

/** macOS: lsof gives pid + port in one pass, the work dir per pid. */
async function scanDarwin() {
  const out = await exec("lsof", ["-FpnP", "-iTCP", "-sTCP:LISTEN"]);
  const byPid = new Map(); // pid → Set of ports
  let pid = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1)) || null;
    else if (line.startsWith("n") && pid) {
      const port = Number(line.slice(1).split(":").pop());
      if (Number.isInteger(port) && port > 0) {
        if (!byPid.has(pid)) byPid.set(pid, new Set());
        byPid.get(pid).add(port);
      }
    }
  }
  const rows = [];
  for (const [rowPid, ports] of byPid) {
    let command = null;
    let cwd = null;
    try {
      command = (await exec("ps", ["-p", String(rowPid), "-o", "command="])).trim() || null;
    } catch {}
    const cwdOut = await exec("lsof", ["-a", "-F", "-p", String(rowPid), "-d", "cwd"]);
    for (const line of cwdOut.split("\n")) {
      if (line.startsWith("n") && line.length > 1) cwd = line.slice(1);
    }
    for (const port of ports) rows.push({ port, pid: rowPid, command, cwd });
  }
  return rows;
}

/** Windows: netstat is always present; one Get-CimInstance pass (the same
 * shape service-tunnels' discovery uses) fills the command lines in, so the
 * pi-web process filter can work instead of probing every listener blind. */
async function scanWindows() {
  const [netstatOut, cimOut] = await Promise.all([
    exec("netstat", ["-ano", "-p", "tcp"], { platform: "win32" }),
    exec("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }',
    ], { platform: "win32" }),
  ]);
  const commands = new Map(); // pid → command line
  for (const line of cimOut.split("\n")) {
    const cut = line.indexOf("\t");
    if (cut <= 0) continue;
    const pid = Number(line.slice(0, cut));
    if (Number.isInteger(pid) && pid > 0) commands.set(pid, line.slice(cut + 1).trim() || null);
  }
  const seen = new Map(); // port → pid (first wins)
  for (const line of netstatOut.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns[0] !== "TCP" || columns[3] !== "LISTENING") continue;
    const port = Number(columns[1].split(":").pop());
    const pid = Number(columns[4]);
    if (Number.isInteger(port) && port > 0 && Number.isInteger(pid) && pid > 0 && !seen.has(port)) {
      seen.set(port, pid);
    }
  }
  return [...seen].map(([port, pid]) => ({ port, pid, command: commands.get(pid) ?? null, cwd: null }));
}

/** Best-effort: a platform that fails to enumerate yields no rows, and
 * discovery falls back to the launcher's own launch records. */
export async function scanListeningPorts({ platform = process.platform } = {}) {
  try {
    if (platform === "linux") return await scanLinux();
    if (platform === "darwin") return await scanDarwin();
    if (platform === "win32") return await scanWindows();
  } catch {
    /* fall through */
  }
  return [];
}
