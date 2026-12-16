/**
 * aiti-onlyoffice · degraded setup panel (takes over the editor view when DocumentServer is
 * unreachable or the feature is off).
 *
 * Mirrors the `_shared/soffice-panel.ts` pattern: why it is needed → current state → one-click
 * container start (main path) → manual command (copyable) → check again → docs and alternatives.
 *
 * One-click start chain (cross-extension, through client services, no external globals):
 *   GET /launch-spec (the server writes container.env; the secret never reaches the browser)
 *     → ensureMaterialized("aiti-containers") → service `aiti-containers.open-run(spec, { onResult })`
 *     → the container extension opens its run window (parameters prefilled, editable, with a preview
 *       of the command to be executed) → the user starts it
 *     → onResult(ok) → subscribe /ready-watch (SSE, one bounded wait on the server) → ready →
 *       onReady() enters the editor in place
 * No frontend timers; the wait is a single SSE connection the server ends on hit or timeout.
 */
import { apiUrl, ensureExt, extService, t, waitExtService } from "./host";

export interface OnlyofficeStatus {
  ok?: boolean;
  enabled?: boolean;
  available?: boolean;
  dsUrl?: string;
  publicUrl?: string;
  checkedAt?: number;
  message?: string;
}

export interface SetupPanelOpts {
  status: OnlyofficeStatus;
  /** Re-probe /status?refresh=1 and re-render (retry after starting the container by hand). */
  onRetry: () => void;
  /** DocumentServer became reachable: mount the editor in place. */
  onReady: () => void;
  /** Optional: bubble a message up to the host view (e.g. footer hint). */
  onNote?: (text: string) => void;
}

const BTN = "display:inline-flex;align-items:center;gap:6px;padding:6px 14px;font-size:12px;font-weight:600;border:1px solid var(--border,#d0d0d0);border-radius:8px;background:var(--bg,#fff);color:var(--text,#1a1a1a);cursor:pointer;font-family:inherit;";
const BTN_PRIMARY = BTN + "background:var(--bg-selected,#eef2ff);border-color:var(--accent,#7c8cf8);";

function el(tag: string, css: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  n.style.cssText = css;
  if (text !== undefined) n.textContent = text;
  return n;
}

function sectionTitle(text: string): HTMLElement {
  const d = el("div", "font-weight:600;font-size:12px;color:var(--text-dim,#888);margin:14px 0 4px;");
  d.textContent = text;
  return d;
}

/** Display-only rendering of the run spec (the authoritative argv is shown by the run form itself). */
function specCommand(spec: any): string {
  const parts: string[] = ["docker", "run", "-d"];
  if (spec?.restart) parts.push("--restart", String(spec.restart));
  if (spec?.name) parts.push("--name", String(spec.name));
  for (const p of spec?.ports || []) parts.push("-p", (p.ip ? p.ip + ":" : "") + p.host + ":" + p.container);
  if (spec?.envFile) parts.push("--env-file", String(spec.envFile));
  for (const v of spec?.volumes || []) parts.push("-v", String(v));
  for (const h of spec?.addHosts || []) parts.push("--add-host", String(h));
  if (spec?.reference) parts.push(String(spec.reference));
  return parts.join(" ");
}

export function buildOnlyofficeSetupPanel(opts: SetupPanelOpts): HTMLElement {
  const { status } = opts;
  const root = el("div", "position:absolute;inset:0;overflow:auto;padding:22px 26px;background:var(--bg,#fff);font-size:13px;line-height:1.55;color:var(--text,#1a1a1a);z-index:10;");

  const enabled = status.enabled !== false;
  root.appendChild(el("div", "font-weight:700;font-size:15px;margin-bottom:6px;", enabled ? t("OnlyOffice 后端（DocumentServer）未启动") : t("OnlyOffice 功能未开启")));

  const why = el("div", "margin-bottom:12px;");
  why.innerHTML = enabled
    ? t("OnlyOffice 需要在本机 Docker 里跑一个 DocumentServer 容器（首次拉镜像 + 初始化约 2–5 分钟，常态占用 ~2GB 内存）。它当前<b>不可达</b>，所以这个编辑器还没法打开文件。点下面的按钮即可一键启动——参数会先在容器面板里列给你核实，确认后再启动。")
    : t("这个扩展默认关闭。开启后它会探测 DocumentServer：健康时注册 Word / Excel / PPT 三个编辑器，不可达时显示本引导页。");
  root.appendChild(why);

  // Current state
  const stateRow = el("div", "font-size:11.5px;color:var(--text-dim,#888);display:flex;flex-wrap:wrap;gap:10px;align-items:center;");
  if (status.dsUrl) stateRow.appendChild(el("span", "", t("服务地址：{url}", { url: String(status.dsUrl) })));
  if (status.checkedAt) stateRow.appendChild(el("span", "", t("检测时间：{time}", { time: new Date(Number(status.checkedAt)).toLocaleTimeString() })));
  if (status.message) stateRow.appendChild(el("span", "color:var(--danger,#f87171);", String(status.message)));
  root.appendChild(stateRow);

  // Primary path
  const actions = el("div", "display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;align-items:center;");
  let startBtn: HTMLButtonElement | null = null; // assigned below; the label flips when an existing container is found

  if (!enabled) {
    const enableBtn = el("button", BTN_PRIMARY, t("打开扩展管理器启用"));
    enableBtn.setAttribute("type", "button");
    enableBtn.onclick = () => {
      const open = extService<(id?: string) => void>("aiti-extman.open");
      if (typeof open === "function") {
        try {
          open("aiti-onlyoffice");
          return;
        } catch {
          /* fall through */
        }
      }
      note.textContent = t("扩展管理器未就绪：请手动打开「扩展管理器 → aiti-onlyoffice → 功能 → 启用 OnlyOffice」。");
    };
    actions.appendChild(enableBtn);
  } else {
    const btn = el("button", BTN_PRIMARY, t("一键启动 OnlyOffice（容器）")) as HTMLButtonElement;
    startBtn = btn;
    btn.setAttribute("type", "button");
    btn.onclick = () => void primaryFlow(btn);
    actions.appendChild(btn);

    const panelBtn = el("button", BTN, t("打开容器面板"));
    panelBtn.setAttribute("type", "button");
    panelBtn.onclick = () => void openContainers();
    actions.appendChild(panelBtn);
  }

  const retryBtn = el("button", BTN, t("重新检测"));
  retryBtn.setAttribute("type", "button");
  retryBtn.onclick = () => {
    retryBtn.textContent = t("检测中…");
    (retryBtn as HTMLButtonElement).disabled = true;
    opts.onRetry();
  };
  actions.appendChild(retryBtn);
  root.appendChild(actions);

  // Progress / note line
  const note = el("div", "margin-top:8px;font-size:12px;color:var(--text-dim,#888);min-height:16px;");
  root.appendChild(note);

  // Manual path
  root.appendChild(sectionTitle(t("手动启动（复制到终端执行，或改用脚本 scripts/onlyoffice-up.sh）")));
  const cmdBox = el("div", "display:flex;align-items:flex-start;gap:8px;");
  const cmd = el("code", "flex:1 1 auto;font-family:var(--font-mono,ui-monospace,monospace);font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-all;background:var(--bg-selected,#f1f3f7);padding:6px 9px;border-radius:6px;", t("读取启动参数…"));
  const copyBtn = el("button", BTN, t("复制"));
  copyBtn.setAttribute("type", "button");
  cmdBox.append(cmd, copyBtn);
  root.appendChild(cmdBox);

  // Docs + alternatives
  root.appendChild(sectionTitle(t("文档与替代方案")));
  const links = el("div", "font-size:12px;display:flex;flex-direction:column;gap:4px;");
  const doc = document.createElement("a");
  doc.href = "https://aiti.pw/extensions/aiti-onlyoffice.html";
  doc.target = "_blank";
  doc.rel = "noopener";
  doc.textContent = t("OnlyOffice 扩展文档（部署拓扑 / nginx 反代 / 配置项）");
  doc.style.cssText = "color:var(--primary,#6366f1);";
  links.appendChild(doc);
  links.appendChild(el("div", "color:var(--text-dim,#888);", t("其它办法：工具条「▦ 打开方式」换用其它编辑器；或把文件下载到本机用 Office/WPS 编辑。")));
  root.appendChild(links);

  // ---- behavior ----
  let launchSpec: any = null;
  let wroteCommand = false;
  /** Existing container with the same name (stopped): `docker run --name` would collide, so the
   *  primary action starts that one instead. Filled from /launch-spec. */
  let existing: { name: string; state: string; running: boolean } | null = null;

  const loadSpec = async (): Promise<any> => {
    if (launchSpec) return launchSpec;
    const r = await fetch(apiUrl("/api/extensions/aiti-onlyoffice/launch-spec"), { cache: "no-store" }).then((x) => x.json());
    if (!r || !r.ok || !r.spec) throw new Error(String((r && r.error) || t("启动参数获取失败")));
    launchSpec = r.spec;
    existing = r.existingContainer || null;
    if (existing && existing.running) {
      // Running but not healthy yet (DS still booting): wait instead of trying to run a duplicate.
      if (startBtn) startBtn.textContent = t("等待 DocumentServer 就绪");
      note.textContent = t("容器已在运行，DocumentServer 正在启动（首次约 2–5 分钟）…");
    } else if (existing) {
      if (startBtn) startBtn.textContent = t("启动已有容器 aiti-onlyoffice");
      note.textContent = t("检测到已存在同名容器（已停止）：一键启动会直接启动它；如需按新参数重建，请在容器面板里删除旧容器后重试。");
    }
    if (!wroteCommand) {
      wroteCommand = true;
      cmd.textContent = specCommand(r.spec);
      copyBtn.onclick = () => {
        const text = cmd.textContent || "";
        const done = () => {
          copyBtn.textContent = t("已复制");
          setTimeout(() => { copyBtn.textContent = t("复制"); }, 1200);
        };
        try {
          void navigator.clipboard?.writeText(text).then(done, done);
        } catch {
          done();
        }
      };
    }
    return r.spec;
  };

  const openContainers = async () => {
    await ensureExt("aiti-containers");
    const open = await waitExtService<(opts?: Record<string, unknown>) => void>("aiti-containers.open");
    if (typeof open !== "function") {
      note.textContent = t("容器管理扩展不可用：请先在扩展管理器启用 aiti-containers，或用下面的命令手动启动。");
      return;
    }
    try {
      open({ container: "aiti-onlyoffice" });
    } catch {
      note.textContent = t("打开容器面板失败，请稍后重试。");
    }
  };

  /** SSE readiness watch: server-side bounded wait (single connection, ends on ready/timeout). */
  const waitReady = (): void => {
    note.textContent = t("容器已启动，等待 DocumentServer 就绪（首次约 2–5 分钟）… 就绪后会自动进入编辑器。");
    let es: EventSource | null = null;
    try {
      es = new EventSource(apiUrl("/api/extensions/aiti-onlyoffice/ready-watch"));
    } catch (e) {
      note.textContent = t("等待通道建立失败：{err}（可点「重新检测」）", { err: String((e as Error).message || e) });
      return;
    }
    const close = () => {
      try {
        es?.close();
      } catch {
        /* noop */
      }
      es = null;
    };
    es.addEventListener("ready", () => {
      close();
      note.textContent = t("DocumentServer 已就绪，正在打开编辑器…");
      opts.onReady();
    });
    es.addEventListener("timeout", () => {
      close();
      note.textContent = t("等待超时（10 分钟）。可以点「重新检测」，或用「打开容器面板」查看容器日志。");
    });
    es.addEventListener("error", (ev: MessageEvent) => {
      // The server may end the stream right after `ready`/`timeout`; only report real failures.
      if (es && es.readyState === EventSource.CLOSED) {
        close();
        let detail = "";
        try {
          detail = String(JSON.parse(ev.data || "{}").error || "");
        } catch {
          /* non-JSON error frame */
        }
        note.textContent = detail || t("等待通道已断开，可点「重新检测」。");
      }
    });
  };

  /** Start a stopped container that already owns the name (no re-create, keeps its data/params). */
  const startExisting = async (btn: HTMLButtonElement) => {
    const label = existing && existing.name ? existing.name : "aiti-onlyoffice";
    btn.disabled = true;
    btn.textContent = t("正在启动已有容器…");
    try {
      await ensureExt("aiti-containers");
      const act = await waitExtService<(a: Record<string, unknown>) => Promise<any>>("aiti-containers.action");
      if (typeof act !== "function") {
        note.textContent = t("容器管理扩展不可用（未安装/未启用）：请在终端执行 docker start " + label + "，或先在扩展管理器启用 aiti-containers。");
        btn.disabled = false;
        btn.textContent = t("启动已有容器 aiti-onlyoffice");
        return;
      }
      const r = await act({ kind: "containers", action: "start", id: label });
      if (r && r.ok) {
        btn.textContent = t("等待 DocumentServer 就绪"); // stays disabled while the SSE wait runs
        waitReady();
        return;
      }
      note.textContent = t("启动失败：{err}", { err: String((r && r.error) || t("未知错误")) });
      btn.disabled = false;
      btn.textContent = t("启动已有容器 aiti-onlyoffice");
    } catch (e) {
      note.textContent = t("启动失败：{err}", { err: String((e as Error).message || e) });
      btn.disabled = false;
      btn.textContent = t("启动已有容器 aiti-onlyoffice");
    }
  };

  /** Primary button dispatcher: reuse an existing stopped container, else open the run form. */
  const primaryFlow = async (btn: HTMLButtonElement) => {
    if (existing && existing.running) return waitReady();
    if (existing) return startExisting(btn);
    return startFlow(btn);
  };

  const startFlow = async (btn: HTMLButtonElement) => {
    btn.disabled = true;
    const restore = () => {
      btn.disabled = false;
      btn.textContent = t("一键启动 OnlyOffice（容器）");
    };
    btn.textContent = t("准备启动参数…");
    try {
      const spec = await loadSpec();
      btn.textContent = t("打开容器面板…");
      await ensureExt("aiti-containers");
      const openRun = await waitExtService<(p: any, o?: any) => boolean>("aiti-containers.open-run");
      if (typeof openRun !== "function") {
        note.textContent = t("容器管理扩展不可用（未安装/未启用）：请用下面的命令手动启动，或先在扩展管理器启用 aiti-containers。");
        restore();
        return;
      }
      restore();
      const ok = openRun(spec, {
        onResult: (result: any) => {
          if (result && result.ok) {
            waitReady();
            return;
          }
          const err = String((result && result.error) || "");
          note.textContent = /Conflict|already in use by container|is already in use/i.test(err)
            ? t("启动失败：已存在同名容器 aiti-onlyoffice。点「打开容器面板」找到它直接启动即可。")
            : t("启动失败：{err}", { err: err || t("未知错误") });
        },
      });
      if (!ok) note.textContent = t("无法打开运行窗口，请改用下面的命令手动启动。");
    } catch (e) {
      note.textContent = String((e as Error).message || e);
      restore();
    }
  };

  if (enabled) void loadSpec().catch((e) => { cmd.textContent = String((e as Error).message || e); });

  return root;
}
