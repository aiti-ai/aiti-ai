/**
 * aiti-onlyoffice · OnlyOffice DocumentServer 集成（M2 深度保真档，docs/aiti-editor-office-plan.md §2.4）。
 *
 * 链路（Document Server integration API，非 WOPI）：
 *   1. server 生成 config：document.url（/download，HMAC token）+ editorConfig.callbackUrl
 *      （/callback，HMAC token）+ key=hash(path+mtime) → JWT(HS256) 签名 → client
 *   2. client 动态加载 <dsPublicUrl>/web-apps/apps/api/documents/api.js → DocsAPI.DocEditor iframe
 *   3. 保存：DS callback POST（status=2/6 + url）→ server 拉内容 → 原子写盘 → { error: 0 }
 *   4. mtime 变 → key 变 → DS 重拉（live 刷新天然成立）
 *
 * 安全：download/callback URL 带一次性 HMAC token（path+expiry 签名）防穿越/盗链；
 * JWT secret 存 configDir/jwt-secret（不入仓，scripts/onlyoffice-up.sh 读同一份给容器）。
 * provider 注册由 client 在 /status 探测通过后进行（healthcheck 失败 → 菜单自然无此项）。
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveAllowedWriteRoot } from "@aiti-ai/ext-shared/blob-save-route";
import { hmacToken, verifyToken, documentTypeOf } from "./token";

// ── feature 读取（服务端 ctx.features.get：boolean feature → boolean；string feature → string）──
function featureBool(ctx: any, id: string, dflt: boolean): boolean {
  try {
    const v = ctx.features?.get?.(id);
    if (typeof v === "boolean") return v;
  } catch { /* 缺席默认 */ }
  return dflt;
}
function featureString(ctx: any, id: string, dflt: string): string {
  try {
    const v = ctx.features?.get?.(id);
    if (typeof v === "string" && v.trim()) return v.trim();
  } catch { /* 缺席默认 */ }
  return dflt;
}

// ── JWT secret（configDir/jwt-secret，自动生成；容器侧由 onlyoffice-up.sh 读同一份）──
// No configDir (degraded host): keep a per-process random secret instead of a hardcoded
// constant anyone could forge download/callback/JWT tokens with. The DocumentServer cannot
// share it, so the editor just fails to authenticate in that mode — the secure failure mode.
let ephemeralSecret: string | null = null;
function loadSecret(configDir: string | undefined): string {
  if (!configDir) return (ephemeralSecret ??= randomBytes(32).toString("hex"));
  const p = join(configDir, "jwt-secret");
  try { return readFileSync(p, "utf8").trim(); } catch { /* 首次生成 */ }
  const secret = randomBytes(32).toString("hex");
  try { mkdirSync(configDir, { recursive: true }); writeFileSync(p, secret, { mode: 0o600 }); } catch { /* 忽略 */ }
  return secret;
}

// ── JWT HS256 (zero deps, node:crypto) ──
// base64url, not plain base64: `+` / `/` are illegal in JWT segments and jsonwebtoken on the DS
// side rejects the whole token with "invalid token" whenever the signature happens to contain
// one (roughly 3 runs out of 4). Strip the padding too — JWT forbids it.
const b64url = (buf: Buffer | string): string => {
  const s = Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 61) end -= 1; // strip '=' padding
  return s.slice(0, end);
};
function jwtSign(payload: object, secret: string): string {
  const h = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b64url(JSON.stringify(payload));
  const sig = b64url(createHmac("sha256", secret).update(h + "." + p).digest());
  return h + "." + p + "." + sig;
}

const ALLOWED_EXTS = [".docx", ".xlsx", ".xlsm", ".pptx", ".doc", ".ppt", ".odt", ".odp", ".ods"]; // 保存白名单（DS 回存保持原格式，含老格式）

// ── healthcheck cache (30s, on-demand probe — not polling; force bypasses it for "check again"
//    and the ready wait) ──
let _hc: { at: number; ok: boolean } | null = null;
async function probeHealth(url: string): Promise<boolean> {
  try {
    const r = await fetch(url.replace(/\/$/, "") + "/healthcheck", { signal: AbortSignal.timeout(3000), cache: "no-store" });
    return r.ok && (await r.text()).trim() === "true";
  } catch {
    return false;
  }
}
async function healthcheck(url: string, force = false): Promise<boolean> {
  if (!force && _hc && Date.now() - _hc.at < 30000) return _hc.ok;
  const ok = await probeHealth(url);
  _hc = { at: Date.now(), ok };
  return ok;
}

// ── ready wait (bounded single-flight; the no-polling red-line exception is documented in
//    docs/aiti-onlyoffice-container-oneclick-plan.md §7) ──
// Only an SSE subscription after the user clicked "start container" triggers it: one bounded wait
// (hard timeout), stops at the first success or when the last subscriber leaves.
// No frontend timers; this is not standing state polling.
const READY_MAX_MS = 10 * 60_000;
const READY_STEP_MS = 3_000;
let _watch: { url: string; promise: Promise<boolean> } | null = null;
let _watchSubs = 0;
function watchReady(url: string): Promise<boolean> {
  if (_watch && _watch.url === url) return _watch.promise;
  const promise = (async () => {
    const deadline = Date.now() + READY_MAX_MS;
    while (_watchSubs > 0 && Date.now() < deadline) {
      if (await healthcheck(url, true)) return true;
      await new Promise((r) => setTimeout(r, READY_STEP_MS));
    }
    return false;
  })().finally(() => { _watch = null; });
  _watch = { url, promise };
  return promise;
}

// ── container launch credential file (the JWT secret only lands on disk, never in the browser;
//    referenced through `--env-file`) ──
const execFileAsync = promisify(execFile);

const CONTAINER_ENV_KEYS = ["JWT_ENABLED", "JWT_SECRET", "JWT_HEADER"];
function writeContainerEnv(configDir: string | undefined, secret: string): string {
  const dir = configDir || ".";
  const file = join(dir, "container.env");
  const body = "JWT_ENABLED=true\nJWT_SECRET=" + secret + "\nJWT_HEADER=Authorization\n";
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, body, { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* best effort (Windows) */ }
  } catch (e) {
    console.log("[aiti-onlyoffice] container.env 写入失败: " + String((e as Error).message || e));
  }
  return file;
}

/** DS address → container published port + host bind address (the address the panel probes stays
 *  the address the container exposes). */
function portAndBind(dsUrl: string): { port: number; bindIp: string } {
  try {
    const u = new URL(dsUrl);
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80)) || 8802;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    // loopback / hostname → bind local only; explicit IP (LAN debugging) → bind that address
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
    return { port, bindIp: isIp && !loopback ? host : "127.0.0.1" };
  } catch {
    return { port: 8802, bindIp: "127.0.0.1" };
  }
}

/**
 * Look up an existing container by exact name (`docker ps -a`), so the setup panel can offer
 * "start the existing one" instead of a `docker run` that would collide on --name.
 * Best effort: no docker CLI / not installed → null.
 */
async function findContainerByName(ctx: any, name: string): Promise<{ name: string; state: string; running: boolean; ports: string } | null> {
  try {
    const argv = ["ps", "-a", "--filter", "name=^/" + name + "$", "--format", "{{.Names}}\t{{.State}}\t{{.Ports}}"];
    const r = await execFileAsync(ctx?.runtime?.dockerBin || "docker", argv, { timeout: 5000 });
    const line = String(r.stdout || "").trim().split(/\r?\n/)[0];
    if (!line) return null;
    const [n, state, ports] = line.split("\t");
    if (!n || n !== name) return null;
    return { name: n, state: state || "", running: (state || "") === "running", ports: ports || "" };
  } catch {
    return null;
  }
}

// ── container callback base: same URL as the web page (plan §2.4, revised 2026-09-07) ──
// DS and the browser visit the same web address (pi.example.com points at this host, nginx proxies
// the same origin, the certificate is valid), so the base is the browser's origin + basePath with
// zero magic. proto comes from X-Forwarded-Proto (nginx sets https); dev listens on 0.0.0.0, so an
// intranet-IP origin is reachable from the container too. Unusual topologies (DS on another box)
// override it with the containerBase feature.
function pageOrigin(req: Request): string {
  const xf = req.headers.get("x-forwarded-proto")?.split(",")[0].trim();
  let proto = xf || "";
  if (!proto) {
    try { proto = new URL(req.url).protocol.replace(":", ""); } catch { proto = "http"; }
  }
  const host = req.headers.get("host") || "127.0.0.1";
  // A loopback Host (browsing http://127.0.0.1:30142/dev/ directly) means "this machine" — from
  // inside the DS container 127.0.0.1 is the container itself, so downloads/callbacks would 404.
  // Swap in a host address the container can reach: the first non-internal IPv4 (the LAN address,
  // which the host's request gate already accepts). host.docker.internal would resolve too, but
  // the host gate rejects that Host header with 403.
  const hostOnly = host.replace(/^\[/, "").split("]")[0].split(":")[0];
  const isLoopback = hostOnly === "127.0.0.1" || hostOnly === "localhost" || hostOnly === "::1" || hostOnly === "0.0.0.0";
  const port = (host.match(/:(\d+)$/) || [])[1];
  const resolvedHost = isLoopback ? hostAddressForContainer() + (port ? ":" + port : "") : host;
  return proto + "://" + resolvedHost;
}

/** First routable IPv4 of this host (what a container can reach); loopback as last resort. */
function hostAddressForContainer(): string {
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const ni of list || []) {
        if (ni.family === "IPv4" && !ni.internal) return ni.address;
      }
    }
  } catch {
    /* fall through */
  }
  return "host.docker.internal";
}

export default {
  id: "aiti-onlyoffice",
  name: "aiti-onlyoffice",
  description: "OnlyOffice DocumentServer 深度保真编辑档：.docx/.xlsx/.pptx 预览+编辑（Docker 后端，feature 默认关）",
  client: "dist/aiti-onlyoffice-client.mjs",
  clientImmediately: true,
  icon: "icon.svg",
  features: [
    { id: "onlyoffice.enabled", label: "启用 OnlyOffice", description: "开启后探测 DocumentServer，健康时注册 word/sheet/slide 三 provider（Docker：scripts/onlyoffice-up.sh）", default: false },
    { id: "onlyoffice.url", type: "string", label: "DocumentServer 地址", description: "本机服务端/容器访问的 DS 地址（healthcheck 与文档下载基准）", value: "http://127.0.0.1:8802" },
    { id: "onlyoffice.publicUrl", type: "string", label: "浏览器侧 DS 地址", description: "浏览器加载 api.js 用的 DS 地址；留空跟随「DocumentServer 地址」。nginx /onlyoffice/ 反代场景填 https://…/onlyoffice", value: "", placeholder: "http://127.0.0.1:8802" },
    { id: "onlyoffice.containerBase", type: "string", label: "回调地址", description: "DS 容器回访（download/callback）的基址。默认=网页地址（浏览器访问的 协议+域名+端口，容器与网页同源可达）；仅当容器无法访问网页地址（如 DS 部署在别的机器）时设置覆盖，如 https://pi.example.com:8443", value: "", placeholder: "https://pi.example.com:8443" },
  ],

  ui: {
    // English manifest-text overrides (name/description/feature labels); zh source lives in the manifest.
    i18n: {
      "zh-CN": {
        "ext.displayName": "OnlyOffice 编辑",
      },
      en: {
        "feat.onlyoffice.enabled.desc": "When on, registers the word/sheet/slide editors; if DocumentServer is unreachable the view shows a setup panel with a one-click container start",
        "feat.onlyoffice.url.desc": "DS URL used by the local server/container (healthcheck and callbacks)",
        "feat.onlyoffice.publicUrl.desc": "DS URL the browser loads api.js from; empty = follow onlyoffice.url",
        "feat.onlyoffice.containerBase.desc": "Base URL for DS container callbacks (download/callback); auto-guessed when empty",
        "ext.displayName": "OnlyOffice Editor",
        "feat.onlyoffice.enabled": "Enable OnlyOffice",
        "feat.onlyoffice.url": "DocumentServer URL",
        "feat.onlyoffice.publicUrl": "Browser-side DS URL",
        "feat.onlyoffice.containerBase": "Callback URL",

        // Setup panel (zh source strings double as i18n keys, same convention as the soffice panel).
        "OnlyOffice 后端（DocumentServer）未启动": "OnlyOffice backend (DocumentServer) is not running",
        "OnlyOffice 功能未开启": "OnlyOffice is turned off",
        "OnlyOffice 需要在本机 Docker 里跑一个 DocumentServer 容器（首次拉镜像 + 初始化约 2–5 分钟，常态占用 ~2GB 内存）。它当前<b>不可达</b>，所以这个编辑器还没法打开文件。点下面的按钮即可一键启动——参数会先在容器面板里列给你核实，确认后再启动。":
          "OnlyOffice runs a DocumentServer container in your local Docker (first pull + init takes about 2–5 minutes, ~2GB RAM steady state). It is currently <b>unreachable</b>, so this editor cannot open files yet. Use the button below: the container panel lists every parameter for review before anything starts.",
        "这个扩展默认关闭。开启后它会探测 DocumentServer：健康时注册 Word / Excel / PPT 三个编辑器，不可达时显示本引导页。":
          "This extension is off by default. Once enabled it probes DocumentServer: healthy → the Word / Excel / PPT editors are registered; unreachable → this setup page is shown.",
        "服务地址：{url}": "Service URL: {url}",
        "检测时间：{time}": "Checked at: {time}",
        "打开扩展管理器启用": "Open the extension manager to enable",
        "扩展管理器未就绪：请手动打开「扩展管理器 → aiti-onlyoffice → 功能 → 启用 OnlyOffice」。":
          "Extension manager not ready: open Extensions → aiti-onlyoffice → Features → enable OnlyOffice manually.",
        "一键启动 OnlyOffice（容器）": "Start OnlyOffice (container)",
        "打开容器面板": "Open the container panel",
        "重新检测": "Check again",
        "检测中…": "Checking…",
        "手动启动（复制到终端执行，或改用脚本 scripts/onlyoffice-up.sh）":
          "Start manually (copy into a terminal, or use scripts/onlyoffice-up.sh)",
        "读取启动参数…": "Reading launch parameters…",
        "复制": "Copy",
        "已复制": "Copied",
        "文档与替代方案": "Docs and alternatives",
        "OnlyOffice 扩展文档（部署拓扑 / nginx 反代 / 配置项）": "OnlyOffice extension docs (deployment topology / nginx proxy / settings)",
        "其它办法：工具条「▦ 打开方式」换用其它编辑器；或把文件下载到本机用 Office/WPS 编辑。":
          "Other options: switch editors via “▦ Open with” in the toolbar, or download the file and edit it locally with Office/WPS.",
        "启动参数获取失败": "failed to read launch parameters",
        "容器管理扩展不可用：请先在扩展管理器启用 aiti-containers，或用下面的命令手动启动。":
          "The container extension is unavailable: enable aiti-containers in the extension manager, or start it manually with the command below.",
        "打开容器面板失败，请稍后重试。": "Could not open the container panel, please retry.",
        "容器已启动，等待 DocumentServer 就绪（首次约 2–5 分钟）… 就绪后会自动进入编辑器。":
          "Container started; waiting for DocumentServer to become ready (about 2–5 minutes on first run)… the editor opens automatically.",
        "等待通道建立失败：{err}（可点「重新检测」）": "Could not open the wait stream: {err} (use “Check again”)",
        "DocumentServer 已就绪，正在打开编辑器…": "DocumentServer is ready, opening the editor…",
        "等待超时（10 分钟）。可以点「重新检测」，或用「打开容器面板」查看容器日志。":
          "Wait timed out (10 minutes). Use “Check again”, or open the container panel to read the logs.",
        "等待通道已断开，可点「重新检测」。": "The wait stream closed; use “Check again”.",
        "准备启动参数…": "Preparing launch parameters…",
        "打开容器面板…": "Opening the container panel…",
        "容器管理扩展不可用（未安装/未启用）：请用下面的命令手动启动，或先在扩展管理器启用 aiti-containers。":
          "The container extension is unavailable (not installed/enabled): start manually with the command below, or enable aiti-containers first.",
        "启动失败：已存在同名容器 aiti-onlyoffice。点「打开容器面板」找到它直接启动即可。":
          "Start failed: a container named aiti-onlyoffice already exists. Use “Open the container panel” and start that one instead.",
        "启动失败：{err}": "Start failed: {err}",
        "未知错误": "unknown error",
        "无法打开运行窗口，请改用下面的命令手动启动。": "Could not open the run window; use the command below to start manually.",
        "启动已有容器 aiti-onlyoffice": "Start the existing aiti-onlyoffice container",
        "正在启动已有容器…": "Starting the existing container…",
        "等待 DocumentServer 就绪": "Wait for DocumentServer to be ready",
        "容器已在运行，DocumentServer 正在启动（首次约 2–5 分钟）…": "The container is already running; DocumentServer is still starting (about 2–5 minutes on first run)…",
        "检测到已存在同名容器（已停止）：一键启动会直接启动它；如需按新参数重建，请在容器面板里删除旧容器后重试。":
          "A stopped container with this name already exists: the one-click start just starts it. To re-create it with the new parameters, delete the old container in the container panel and retry.",
        "容器管理扩展不可用（未安装/未启用）：请在终端执行 docker start aiti-onlyoffice，或先在扩展管理器启用 aiti-containers。":
          "The container extension is unavailable (not installed/enabled): run `docker start aiti-onlyoffice` in a terminal, or enable aiti-containers first.",
      },
    },
  },

  server: {
    startup(ctx: any) {
      console.log("[aiti-onlyoffice] 就绪（enabled=" + featureBool(ctx, "onlyoffice.enabled", false) + "）");
    },
    async api(req: Request, ctx: any) {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      const url = new URL(req.url);
      const p = url.pathname.split("/").filter(Boolean);
      const last = p[p.length - 1];
      const secret = loadSecret(ctx.configDir);
      const dsUrl = featureString(ctx, "onlyoffice.url", "http://127.0.0.1:8802");
      const publicUrl = featureString(ctx, "onlyoffice.publicUrl", "") || dsUrl;

      // GET /status → client render criterion (feature on registers the providers; `available` only
      // decides "editor or setup panel"). ?refresh=1 bypasses the 30s cache (setup panel's "check again").
      if (last === "status" && req.method === "GET") {
        const force = url.searchParams.get("refresh") === "1";
        const enabled = featureBool(ctx, "onlyoffice.enabled", false);
        const available = enabled ? await healthcheck(dsUrl, force) : false;
        return json({
          ok: true,
          enabled,
          available,
          dsUrl,
          publicUrl,
          checkedAt: Date.now(),
          message: !enabled ? "功能未开启（扩展管理器 → aiti-onlyoffice → 功能）" : !available ? "DocumentServer 不可达（可一键启动容器）" : "",
        });
      }

      // GET /launch-spec → prefilled parameters for the container extension's run form (user-editable;
      // the JWT secret only reaches disk through --env-file)
      if (last === "launch-spec" && req.method === "GET") {
        const secretNow = loadSecret(ctx.configDir);
        const envFile = writeContainerEnv(ctx.configDir, secretNow);
        const { port, bindIp } = portAndBind(dsUrl);
        const spec = {
          reference: "onlyoffice/documentserver",
          name: "aiti-onlyoffice",
          ports: [{ ip: bindIp, host: port, container: 80 }],
          envFile,
          volumes: ["aiti-onlyoffice-data:/var/www/onlyoffice/Data", "aiti-onlyoffice-log:/var/log/onlyoffice"],
          // Docker Desktop ships host.docker.internal already; --add-host host-gateway is Linux-only.
          addHosts: process.platform === "linux" ? ["host.docker.internal:host-gateway"] : [],
          restart: "unless-stopped",
          source: "aiti-onlyoffice",
          note: "首次会拉取镜像并初始化（约 2–5 分钟，常态占用 ~2GB 内存）",
        };
        const existing = await findContainerByName(ctx, spec.name);
        return json({
          ok: true,
          spec,
          env: { path: envFile, keys: CONTAINER_ENV_KEYS },
          port,
          bindIp,
          dsUrl,
          running: await healthcheck(dsUrl),
          existingContainer: existing,
        });
      }

      // GET /ready-watch → ready wait (SSE; one bounded wait, closes on hit or timeout — see §7)
      if (last === "ready-watch" && req.method === "GET") {
        const enabled = featureBool(ctx, "onlyoffice.enabled", false);
        const started = Date.now();
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (event: string, data: unknown) => {
              try { controller.enqueue(enc.encode("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n")); } catch { /* client gone */ }
            };
            const finish = (event: string, data: unknown) => {
              send(event, data);
              try { controller.close(); } catch { /* already closed */ }
            };
            if (!enabled) return finish("error", { ok: false, error: "OnlyOffice 功能未开启" });
            _watchSubs += 1;
            const onAbort = () => { _watchSubs = Math.max(0, _watchSubs - 1); };
            try { req.signal?.addEventListener?.("abort", onAbort); } catch { /* no signal */ }
            send("open", { ok: true, dsUrl, maxMs: READY_MAX_MS });
            let ready = false;
            try { ready = await watchReady(dsUrl); } finally {
              try { req.signal?.removeEventListener?.("abort", onAbort); } catch { /* noop */ }
            }
            finish(ready ? "ready" : "timeout", { ok: ready, dsUrl, elapsedMs: Date.now() - started });
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      }

      // GET|POST /config → JWT-signed DocEditor config.
      //   POST body {filePath, cwd}: both are absolute paths, so they travel in the body and
      //   never in a URL/access log. The GET query form stays for the compatibility window
      //   (old dist clients still run it).
      if (last === "config" && (req.method === "GET" || req.method === "POST")) {
        if (!featureBool(ctx, "onlyoffice.enabled", false)) return json({ ok: false, error: "OnlyOffice 功能未开启" }, 403);
        if (!(await healthcheck(dsUrl))) return json({ ok: false, error: "DocumentServer 不可达" }, 503);
        const body = req.method === "POST" ? await req.json().catch(() => ({})) : null;
        const filePath = String((body && body.filePath) || url.searchParams.get("filePath") || "");
        const cwd = (body && typeof body.cwd === "string" && body.cwd) || url.searchParams.get("cwd") || undefined;
        const target = resolveAllowedWriteRoot(filePath, cwd);
        const docType = documentTypeOf(filePath);
        if (!target) return json({ ok: false, error: "路径不在白名单内" }, 400);
        if (!docType) return json({ ok: false, error: "不支持的文件类型" }, 400);
        let st;
        try { st = statSync(target); } catch { return json({ ok: false, error: "文件不存在" }, 404); }
        const key = createHmac("sha1", secret).update(target + ":" + Math.floor(st.mtimeMs) + ":" + st.size).digest("hex");
        // basePath 前缀（多实例 /dev）：Next 剥掉 basePath 后 handler 才见 req.url，
        // 只能取进程环境 PI_WEB_BASE_PATH（dev 实例 = "/dev"）
        const basePath = (process.env.PI_WEB_BASE_PATH || "").replace(/\/$/, "");
        // 容器回访基址：显式 feature > 推导（IP Host 原样 / loopback → docker0 IP / 兜底 host.docker.internal）
        const explicitBase = featureString(ctx, "onlyoffice.containerBase", "");
        const hostHdr = req.headers.get("host") || "127.0.0.1";
        const containerBase = ((explicitBase || pageOrigin(req)) + basePath).replace(/\/$/, "");
        const payload = {
          documentType: docType,
          document: {
            fileType: (filePath.split(".").pop() || "").toLowerCase(),
            key,
            title: (filePath.split("/").pop() || "document"),
            url: containerBase + "/api/extensions/aiti-onlyoffice/download?t=" + encodeURIComponent(hmacToken(secret, target, 3600_000)),
            permissions: { edit: true, print: true, download: true },
          },
          editorConfig: {
            callbackUrl: containerBase + "/api/extensions/aiti-onlyoffice/callback?t=" + encodeURIComponent(hmacToken(secret, target, 86_400_000)),
            lang: "zh-CN",
            mode: "edit",
            user: { id: "pi-web-local", name: "本地用户" },
            customization: { forcesave: true, autosave: true, compactHeader: true, hideRulers: false },
          },
          type: "desktop",
        };
        return json({ ok: true, config: { ...payload, token: jwtSign(payload, secret) }, dsApiUrl: publicUrl.replace(/\/$/, "") + "/web-apps/apps/api/documents/api.js" });
      }

      // GET /download?t=… → DS 拉文档（HMAC token 校验 + 白名单）
      if (last === "download" && req.method === "GET") {
        const v = verifyToken(secret, url.searchParams.get("t") || "");
        if (!v) return json({ ok: false, error: "token 无效或过期" }, 403);
        const target = resolveAllowedWriteRoot(v.filePath);
        const docType = documentTypeOf(target || "");
        if (!target || !docType) return json({ ok: false, error: "路径不在白名单内" }, 400);
        try {
          const buf = readFileSync(target);
          return new Response(new Uint8Array(buf), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
        } catch (e) {
          return json({ ok: false, error: "读取失败: " + String((e as Error).message || e) }, 500);
        }
      }

      // POST /callback?t=… → DS 保存回传（status 2/6 带 url → 拉内容原子写盘）
      if (last === "callback" && req.method === "POST") {
        const respond = (body: object) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
        const v = verifyToken(secret, url.searchParams.get("t") || "");
        if (!v) return respond({ error: 1 });
        const target = resolveAllowedWriteRoot(v.filePath);
        if (!target || !ALLOWED_EXTS.some((e) => target.toLowerCase().endsWith(e))) return respond({ error: 1 });
        let body: any;
        try { body = await req.json(); } catch { return respond({ error: 1 }); }
        const payload = body && typeof body === "object" && body.token ? (await (async () => { try { return JSON.parse(Buffer.from(String(body.token).split(".")[1], "base64").toString("utf8")); } catch { return body; } })()) : body;
        const status = payload?.status;
        if (status !== 2 && status !== 6) return respond({ error: 0 }); // 1=编辑中 4=无更改关闭
        const saveUrl = payload?.url;
        if (typeof saveUrl !== "string" || !/^https?:\/\//.test(saveUrl)) return respond({ error: 1 });
        // SSRF guard: DocumentServer serves saved files from its own origin. The callback body (and
        // its unsigned token payload) must never make this server fetch an arbitrary URL.
        const sameOrigin = (a: string, b: string) => {
          try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
        };
        if (!sameOrigin(saveUrl, dsUrl) && !sameOrigin(saveUrl, publicUrl)) return respond({ error: 1 });
        try {
          // redirect: manual — a 3xx would otherwise turn the origin check into a hop to anywhere.
          const r = await fetch(saveUrl, { signal: AbortSignal.timeout(30000), redirect: "manual" });
          if (!r.ok) return respond({ error: 1 });
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length === 0) return respond({ error: 1 });
          const tmp = join(dirname(target), ".aiti-onlyoffice-save-tmp-" + process.pid + "-" + Date.now());
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(tmp, buf);
          renameSync(tmp, target);
          const after = statSync(target);
          console.log("[aiti-onlyoffice][callback] 已保存 " + target + " (" + after.size + " bytes, status=" + status + ")");
          return respond({ error: 0 });
        } catch (e) {
          console.log("[aiti-onlyoffice][callback] 写盘失败: " + String((e as Error).message || e));
          return respond({ error: 1 });
        }
      }

      return json({ ok: false, error: "not found" }, 404);
    },
  },
};
