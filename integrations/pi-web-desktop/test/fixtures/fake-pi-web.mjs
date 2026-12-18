// Minimal pi-web stand-in for the launcher integration test: `start` serves
// HTTP and records its pid; `stop` kills that pid. No Next.js, no pi data.
import { createServer } from "node:http";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [command, ...rest] = process.argv.slice(2);
const value = (name) => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
};
const port = Number(value("-p") || value("--port") || 0);
const dir = process.env.FAKE_PI_WEB_DIR;
const pidFile = join(dir, `server-${port}.pid`);

if (command === "start") {
  const server = createServer((req, res) => {
    // The launcher identifies pi-web by its dependency-free ping route.
    if (new URL(req.url || "/", "http://127.0.0.1").pathname.replace(/\/+$/, "") === "/api/ping") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    res.end("fake pi-web");
  });
  server.listen(port, "127.0.0.1", () => {
    writeFileSync(pidFile, String(process.pid));
    console.log("Ready");
  });
} else if (command === "stop") {
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8"));
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
    rmSync(pidFile, { force: true });
  }
  process.exit(0);
} else if (command === "version") {
  console.log("0.0.0-fake");
} else {
  console.error(`fake pi-web: unknown command ${command}`);
  process.exit(2);
}
