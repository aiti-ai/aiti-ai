#!/usr/bin/env node
/**
 * Network-status demo rig in one process, for verifying the two banners:
 *
 *   - link proxy:  <PROXY_PORT> -> <APP_PORT>; cutting it makes the browser
 *                  lose pi-web itself (banner: 无法连接服务器) // cjk-ok
 *   - fake uplink: <PROBE_PORT> answers 204/empty like gstatic generate_204;
 *                  cutting it leaves the browser -> pi-web link intact while
 *                  the server loses its "internet" (banner: 服务器无法访问外网) // cjk-ok
 *   - control:     <CONTROL_PORT> one page driving both, plus JSON routes
 *
 * Point the pi-web server at the fake uplink, e.g.:
 *
 *   PIWEB_NETWORK_PROBE_URL=http://127.0.0.1:30146/generate_204 \
 *   PI_CODING_AGENT_DIR=/tmp/piweb-demo-agent npm run dev
 *
 * The isolated agent dir keeps /internet/check's settings write out of the
 * user's real ~/.pi/agent. Ports are overridable: DEMO_APP_PORT,
 * DEMO_PROXY_PORT, DEMO_PROBE_PORT, DEMO_CONTROL_PORT.
 *
 * Full walkthrough: start pi-web against the fake uplink, open the control page
 * at <CONTROL_PORT>, then cut/restore either leg and watch the banner element
 * `[data-piwe-network-banner]` (`offline` / `unreachable` / `server-no-internet`).
 * The server leg needs two failed rounds to show and clears on the first success.
 * `scripts/e2e-server-internet.mjs` drives the same scenario over headless Chrome.
 */
import http from "node:http";
import net from "node:net";

const APP_PORT = Number(process.env.DEMO_APP_PORT ?? 30144);
const PROXY_PORT = Number(process.env.DEMO_PROXY_PORT ?? 30143);
const PROBE_PORT = Number(process.env.DEMO_PROBE_PORT ?? 30146);
const CONTROL_PORT = Number(process.env.DEMO_CONTROL_PORT ?? 9334);
const HOST = "127.0.0.1";
const PROBE_URL = `http://${HOST}:${PROBE_PORT}/generate_204`;

let proxy = null;
/** @type {Set<net.Socket>} */
const proxySockets = new Set();
let probe = null;

function startProxy() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((client) => {
      proxySockets.add(client);
      client.on("close", () => proxySockets.delete(client));
      const upstream = net.connect(APP_PORT, HOST, () => {
        client.pipe(upstream);
        upstream.pipe(client);
      });
      const kill = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on("error", kill);
      upstream.on("error", kill);
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    server.once("error", reject);
    server.listen(PROXY_PORT, HOST, () => {
      proxy = server;
      resolve();
    });
  });
}

function stopProxy() {
  return new Promise((resolve) => {
    if (!proxy) return resolve();
    const current = proxy;
    proxy = null;
    current.close(() => resolve());
    for (const socket of proxySockets) socket.destroy();
    proxySockets.clear();
  });
}

function startProbe() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
    });
    server.once("error", reject);
    server.listen(PROBE_PORT, HOST, () => {
      probe = server;
      resolve();
    });
  });
}

function stopProbe() {
  return new Promise((resolve) => {
    if (!probe) return resolve();
    const current = probe;
    probe = null;
    current.close(() => resolve());
    current.closeAllConnections?.();
  });
}

/** PUT the probe URL: this both stores the override and triggers a probe round. */
async function triggerProbe() {
  const response = await fetch(`http://${HOST}:${APP_PORT}/api/network-probe`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: PROBE_URL }),
  });
  return response.status;
}

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>pi-web 断网演示控制台</title>
<style>
  body{font:15px/1.6 system-ui,sans-serif;max-width:620px;margin:40px auto;padding:0 16px;color:#222}
  h1{font-size:20px;margin:0 0 8px}
  h2{font-size:16px;margin:28px 0 6px}
  p{margin:8px 0 16px}
  button{font-size:15px;padding:10px 18px;margin:0 10px 10px 0;border-radius:8px;border:1px solid #bbb;background:#fff;cursor:pointer}
  button:hover{background:#f3f3f3}
  .cut{border-color:#d9534f;color:#c9302c}
  .restore{border-color:#3c9d57;color:#2f7d45}
  pre{background:#f6f6f6;border-radius:8px;padding:12px;font-size:13px;white-space:pre-wrap}
  code{background:#f3f3f3;border-radius:4px;padding:1px 4px;font-size:13px}
  ul{padding-left:20px}
  li{margin:6px 0}
  a{color:#2563eb}
</style>
<h1>pi-web 断网演示控制台</h1>
<h2>启动受控实例</h2>
<p>另开终端，在仓库根目录启动指向假外网端点的 dev 实例：</p>
<pre>PIWEB_NETWORK_PROBE_URL=${PROBE_URL} \\
PI_CODING_AGENT_DIR=/tmp/piweb-demo-agent \\
npm run dev -- -p ${APP_PORT}</pre>
<p>隔离的 agent 目录让「立即检测」只写该目录的 settings.json，不碰真实的 <code>~/.pi/agent</code>。同一仓库目录同时只能有一个 <code>next dev</code>（<code>.next/dev/lock</code>）：30141 的 dev 在运行时请先停掉再启动演示实例。</p>
<p>启动后先打开 <a href="http://127.0.0.1:${PROXY_PORT}/" target="_blank">http://127.0.0.1:${PROXY_PORT}/</a>（经代理访问 ${APP_PORT} 实例），再在这里切换。</p>
<h2>浏览器 ↔ 服务器链路</h2>
<button id="cut" class="cut">切断服务器连接</button><button id="restore" class="restore">恢复连接</button>
<p id="msg"></p>
<h2>服务器 → 外网（探测端点 ${PROBE_PORT}）</h2>
<p>断开后浏览器访问 pi-web 仍正常，但服务器检测不到外网，横幅应显示「服务器无法访问外网」。</p>
<button id="i-cut" class="cut">切断服务器外网</button><button id="i-restore" class="restore">恢复外网</button><button id="i-check">立即触发一次检测</button>
<pre id="ilog"></pre>
<h2>预期结果</h2>
<ul>
  <li>切断服务器连接 → 横幅「无法连接服务器」（<code>unreachable</code>），恢复即消失。</li>
  <li>切断服务器外网 → 浏览器仍在线，横幅「服务器无法访问外网」（<code>server-no-internet</code>）；需连续 2 轮探测失败才出现，恢复后任一轮成功即消失（重试退避 3s → 5s → 8s → 15s）。</li>
  <li>立即触发一次检测 → 立即探测，无需等 60s 心跳。</li>
</ul>
<p>横幅元素为 <code>[data-piwe-network-banner]</code>，出现与消失都无需刷新页面。两个横幅右侧都有刷新图标：链路横幅点击立即探测 <code>/api/ping</code>，外网横幅点击立即触发一轮服务器外网探测，无需等下一轮心跳。</p>
<h2>自动检查</h2>
<pre>node_modules/.bin/tsc --noEmit
node --test lib/server-internet.test.mjs lib/network-status.test.mjs
node scripts/e2e-server-internet.mjs</pre>
<p>E2E 需应用与代理均已启动，并使用无头 Chrome（默认 <code>C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe</code>，可用 <code>CHROME_PATH</code> 覆盖）。</p>
<script>
const msg = document.getElementById("msg");
const ilog = document.getElementById("ilog");
async function act(path, box) {
  msg.textContent = "执行中…";
  try {
    const r = await fetch(path, { cache: "no-store" });
    const text = await r.text();
    msg.textContent = text + "（" + new Date().toLocaleTimeString() + "）";
    if (box) box.textContent = text;
  } catch (e) {
    msg.textContent = "控制台请求失败: " + e;
  }
}
document.getElementById("cut").onclick = () => act("/cut");
document.getElementById("restore").onclick = () => act("/restore");
document.getElementById("i-cut").onclick = () => act("/internet/cut", ilog);
document.getElementById("i-restore").onclick = () => act("/internet/restore", ilog);
document.getElementById("i-check").onclick = () => act("/internet/check", ilog);
async function poll() {
  try {
    const r = await fetch("/status", { cache: "no-store" });
    ilog.textContent = "状态: " + (await r.text());
  } catch {}
}
setInterval(poll, 1000);
poll();
</script>`;

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(value));
}

const control = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
  res.setHeader("cache-control", "no-store");
  try {
    if (pathname === "/cut") {
      await stopProxy();
      return json(res, 200, { ok: true, link: "down" });
    }
    if (pathname === "/restore") {
      if (!proxy) await startProxy();
      return json(res, 200, { ok: true, link: "up" });
    }
    if (pathname === "/internet/cut") {
      await stopProbe();
      return json(res, 200, { ok: true, internet: "down" });
    }
    if (pathname === "/internet/restore") {
      if (!probe) await startProbe();
      return json(res, 200, { ok: true, internet: "up" });
    }
    if (pathname === "/internet/check") {
      const status = await triggerProbe();
      return json(res, 200, { ok: status < 300, status, internet: probe ? "up" : "down" });
    }
    if (pathname === "/status") {
      return json(res, 200, {
        link: proxy ? "up" : "down",
        internet: probe ? "up" : "down",
        app: `${HOST}:${APP_PORT}`,
        entry: `${HOST}:${PROXY_PORT}`,
        probeUrl: PROBE_URL,
      });
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(PAGE);
  } catch (error) {
    console.error("[network-demo] control request failed:", error);
    json(res, 500, { error: "internal error" });
  }
});

await startProxy();
await startProbe();
control.listen(CONTROL_PORT, HOST, () => {
  console.log(`pi-web demo app (expected):   http://${HOST}:${APP_PORT}/`);
  console.log(`browser entry via proxy:      http://${HOST}:${PROXY_PORT}/`);
  console.log(`fake internet endpoint:       ${PROBE_URL}`);
  console.log(`control page:                 http://${HOST}:${CONTROL_PORT}/`);
  console.log(`run pi-web with PIWEB_NETWORK_PROBE_URL=${PROBE_URL} (and an isolated PI_CODING_AGENT_DIR)`);
});
