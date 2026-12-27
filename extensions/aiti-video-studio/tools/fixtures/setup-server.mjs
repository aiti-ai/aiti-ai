/**
 * setup-server.mjs — test fixture: tiny static server for env-setup tests.
 *
 * Usage: node setup-server.mjs <port> <junkFile> [envProbeFile]
 *   - serves /health (200 "ok") and an HTML page with #app/h1/.card elements
 *   - writes the junk file containing this process pid (tests use it for manual kills)
 *   - optional: writes process.env.VS_ENV_PROBE into envProbeFile (envFile/merge tests)
 */
import http from "node:http";
import { writeFileSync } from "node:fs";

const port = Number(process.argv[2]) || 0;
const junkFile = process.argv[3] || "";
const envProbeFile = process.argv[4] || "";
if (junkFile) writeFileSync(junkFile, String(process.pid));
if (envProbeFile) writeFileSync(envProbeFile, String(process.env.VS_ENV_PROBE ?? ""));

const page = `<html><head><title>Setup Demo</title></head><body>
<div id="app"><h1>Setup Demo</h1></div>
<ul><li class="card">a</li><li class="card">b</li><li class="card">c</li></ul>
</body></html>`;

const srv = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, { "content-type": "text/plain" }); res.end("ok"); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page);
});
srv.listen(port, "127.0.0.1");
