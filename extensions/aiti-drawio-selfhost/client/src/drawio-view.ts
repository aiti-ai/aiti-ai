/**
 * aiti-drawio-selfhost · aiti-editor provider view (preview + edit).
 *
 * Data flow:
 *   preview capability -> iframe (drawio/preview.html, viewer-static + stencils),
 *                         XML sent over postMessage, re-rendered on watch changes.
 *   edit capability    -> iframe (drawio/index.html?embed=1&proto=json&offline=1),
 *                         init -> load(xml, autosave:1); autosave/save events feed
 *                         the in-memory buffer; host.save(xml) persists via the
 *                         existing aiti-editor /save route (409 conflict -> bar).
 *
 * Both iframes are served by this extension's own same-origin static route, so
 * there are no external requests at runtime. All DOM text goes through
 * textContent; only trusted static HTML comes from our own preview page.
 */
import {
  EXT_ID,
  applyBuffer,
  buildEmbedLoad,
  buildPreviewLoad,
  carriedState,
  decodeDrawioBytes,
  embedEditorUrl,
  forgetState,
  hasVisibleXml,
  isDirty,
  makeState,
  markSaved,
  parseEmbedMessage,
  parsePreviewMessage,
  previewPageUrl,
  rememberState,
  resetFromDisk,
  statusUrl,
  type EditState,
} from "./drawio-proto";

interface ReadFileResult {
  data: ArrayBuffer;
  mtimeMs: number;
}

interface HostLike {
  readFile(): Promise<ReadFileResult>;
  save(data: ArrayBuffer | string, opts?: { force?: boolean }): Promise<unknown>;
  markDirty?(dirty: boolean): void;
  registerSaveHandler?(fn: (mode: "save" | "saveAs") => Promise<void>): void;
  onFileChanged?(cb: () => void): { dispose(): void };
  darkTheme?(): boolean;
}

interface RenderCtx {
  filePath: string;
  capability?: string;
  cwd?: string;
}

export interface DrawioViewDeps {
  apiUrl: (p: string) => string;
  editEnabled: boolean;
}

type NoticeTone = "info" | "warn" | "err" | "ok";
interface NoticeAction {
  label: string;
  onClick: () => void;
}
interface NoticeBar {
  show(text: string, tone: NoticeTone, actions?: NoticeAction[], autoHideMs?: number): void;
  hide(): void;
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) {
    const m = (e as { message?: unknown }).message;
    if (m != null) return String(m);
  }
  return String(e);
}

function ensureSpinCss(): void {
  if (typeof document === "undefined" || document.getElementById("aiti-drawio-spin-css")) return;
  const st = document.createElement("style");
  st.id = "aiti-drawio-spin-css";
  st.textContent = "@keyframes aiti-drawio-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}";
  document.head.appendChild(st);
}

function makeButton(label: string, onClick: () => void, primary = false): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = label;
  btn.style.cssText = [
    "font-size:12px",
    "padding:3px 9px",
    "border-radius:6px",
    "cursor:pointer",
    "font-family:inherit",
    "border:1px solid " + (primary ? "var(--accent,#3b82f6)" : "var(--border,#d0d0d0)"),
    "background:" + (primary ? "var(--accent,#3b82f6)" : "var(--bg,#fff)"),
    "color:" + (primary ? "#fff" : "var(--text,#1a1a1a)"),
    "white-space:nowrap",
  ].join(";");
  btn.addEventListener("click", () => {
    try {
      onClick();
    } catch {
      /* a failing button must not break the view */
    }
  });
  return btn;
}

function createNotice(el: HTMLElement): NoticeBar {
  const bar = document.createElement("div");
  bar.style.cssText = [
    "position:absolute",
    "top:8px",
    "left:50%",
    "transform:translateX(-50%)",
    "z-index:20",
    "display:none",
    "align-items:center",
    "gap:8px",
    "max-width:calc(100% - 24px)",
    "padding:6px 10px",
    "border-radius:8px",
    "border:1px solid var(--border,#e0e0e0)",
    "background:var(--bg,#fff)",
    "color:var(--text,#1a1a1a)",
    "font-size:12px",
    "font-family:var(--font-mono,ui-monospace,monospace)",
    "box-shadow:0 4px 14px rgba(0,0,0,.18)",
  ].join(";");
  const msg = document.createElement("span");
  msg.style.cssText = "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  const actions = document.createElement("span");
  actions.style.cssText = "display:inline-flex;gap:6px;flex-shrink:0;";
  bar.append(msg, actions);
  el.appendChild(bar);
  let autoTimer: ReturnType<typeof setTimeout> | null = null;
  return {
    show(text: string, tone: NoticeTone, buttons: NoticeAction[] = [], autoHideMs = 0) {
      if (autoTimer) {
        clearTimeout(autoTimer);
        autoTimer = null;
      }
      bar.style.display = "inline-flex";
      bar.style.borderColor = tone === "warn"
        ? "var(--warn,#f59e0b)"
        : tone === "err"
          ? "var(--danger,#f87171)"
          : tone === "ok"
            ? "var(--ok,#4ade80)"
            : "var(--border,#e0e0e0)";
      msg.textContent = text;
      actions.textContent = "";
      for (const b of buttons) actions.appendChild(makeButton(b.label, b.onClick));
      if (autoHideMs > 0) {
        autoTimer = setTimeout(() => {
          autoTimer = null;
          bar.style.display = "none";
        }, autoHideMs);
      }
    },
    hide() {
      if (autoTimer) {
        clearTimeout(autoTimer);
        autoTimer = null;
      }
      bar.style.display = "none";
    },
  };
}

function setOverlay(ov: HTMLElement, text: string, spinner: boolean): void {
  ov.textContent = "";
  if (spinner) {
    ensureSpinCss();
    const sp = document.createElement("div");
    sp.style.cssText = "width:26px;height:26px;border-radius:50%;border:3px solid var(--border,#e0e0e0);border-top-color:var(--accent,#3b82f6);animation:aiti-drawio-spin .7s linear infinite;";
    ov.appendChild(sp);
  }
  const label = document.createElement("div");
  label.textContent = text;
  ov.appendChild(label);
}

function createOverlay(text: string, spinner: boolean): HTMLElement {
  const ov = document.createElement("div");
  ov.style.cssText = [
    "position:absolute",
    "inset:0",
    "z-index:10",
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "justify-content:center",
    "gap:10px",
    "padding:20px",
    "text-align:center",
    "background:var(--bg,#fff)",
    "color:var(--text-dim,#888)",
    "font-size:13px",
    "font-family:var(--font-mono,ui-monospace,monospace)",
  ].join(";");
  setOverlay(ov, text, spinner);
  return ov;
}

function showFatal(el: HTMLElement, filePath: string, title: string, detail: string): void {
  const box = document.createElement("div");
  box.style.cssText = "position:absolute;inset:0;z-index:30;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center;background:var(--bg,#fff);color:var(--text,#1a1a1a);";
  const h = document.createElement("div");
  h.style.cssText = "font-size:14px;font-weight:600;";
  h.textContent = title;
  const d = document.createElement("div");
  d.style.cssText = "font-size:12px;line-height:1.55;color:var(--text-dim,#888);max-width:680px;white-space:pre-wrap;word-break:break-word;";
  d.textContent = detail;
  const btn = makeButton("用文本编辑器打开", () => switchToTextProvider(filePath));
  box.append(h, d, btn);
  el.appendChild(box);
}

function switchToTextProvider(filePath: string): void {
  try {
    (window as any).__aitiEditor?.setActiveProvider?.(filePath, "aiti-editor.text");
  } catch {
    /* host registry unavailable */
  }
}

interface VendorStatus {
  ok: boolean;
  version?: string;
  detail?: string;
}

async function checkVendor(extBase: string): Promise<VendorStatus> {
  try {
    const res = await fetch(statusUrl(extBase), { cache: "no-store" });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; version?: unknown; error?: unknown; hint?: unknown } | null;
    if (res.ok && data && data.ok === true) return { ok: true, version: String(data.version || "") };
    const parts: string[] = [String(data?.error || "HTTP " + res.status)];
    if (data?.hint) parts.push(String(data.hint));
    return { ok: false, detail: parts.join("\n") };
  } catch (e) {
    return { ok: false, detail: errText(e) };
  }
}

function useDark(host: HostLike): boolean {
  try {
    return typeof host.darkTheme === "function" ? !!host.darkTheme() : false;
  } catch {
    return false;
  }
}

function titleOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || "diagram.drawio";
}

export function renderDrawioView(host: HostLike, ctx: RenderCtx, deps: DrawioViewDeps): { el: HTMLElement; dispose(): void } {
  const el = document.createElement("div");
  el.style.cssText = "position:relative;display:flex;flex-direction:column;width:100%;height:100%;overflow:hidden;background:var(--bg,#fff);";
  if (ctx.capability === "edit" && deps.editEnabled) return mountEdit(host, ctx, deps, el);
  return mountPreview(host, ctx, deps, el);
}

function mountPreview(host: HostLike, ctx: RenderCtx, deps: DrawioViewDeps, el: HTMLElement): { el: HTMLElement; dispose(): void } {
  const filePath = String(ctx.filePath || "");
  const extBase = deps.apiUrl("/api/extensions/" + EXT_ID);
  const notice = createNotice(el);
  const ov = createOverlay("正在加载 draw.io 预览…", true);
  el.appendChild(ov);
  let dead = false;
  let iframe: HTMLIFrameElement | null = null;
  let ready = false;
  let xml = "";
  let usingLocal = false;
  const dark = useDark(host);
  let watch: { dispose(): void } | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  const send = (): void => {
    if (dead || !ready || !iframe || !iframe.contentWindow || !hasVisibleXml(xml)) return;
    iframe.contentWindow.postMessage(buildPreviewLoad(xml, dark), window.location.origin);
  };

  const applyXml = (next: string): void => {
    xml = next;
    if (!hasVisibleXml(next)) {
      setOverlay(ov, "空文件（没有可预览的图形）", false);
      ov.style.display = "flex";
      return;
    }
    if (ready) {
      ov.style.display = "none";
      send();
    } else {
      setOverlay(ov, "正在加载 draw.io 预览…", true);
      ov.style.display = "flex";
    }
  };

  async function reloadFromDisk(): Promise<void> {
    try {
      const file = await host.readFile();
      if (dead) return;
      const disk = decodeDrawioBytes(file.data);
      usingLocal = false;
      forgetState(filePath);
      try {
        host.markDirty?.(false);
      } catch {
        /* host callback missing */
      }
      notice.hide();
      applyXml(disk);
    } catch (e) {
      if (!dead) notice.show("重新加载失败：" + errText(e), "err", []);
    }
  }

  function showLocalNotice(): void {
    notice.show("当前显示未保存的编辑", "warn", [{ label: "重新加载磁盘版本", onClick: () => { void reloadFromDisk(); } }]);
  }

  async function refreshFromDisk(): Promise<void> {
    if (dead || usingLocal) return;
    try {
      const file = await host.readFile();
      if (dead || usingLocal) return;
      const disk = decodeDrawioBytes(file.data);
      if (disk === xml) return;
      applyXml(disk);
    } catch {
      /* transient read failure: keep showing the last rendered diagram */
    }
  }

  function onMessage(ev: MessageEvent): void {
    if (dead || !iframe || ev.source !== iframe.contentWindow) return;
    if (ev.origin !== window.location.origin) return;
    const msg = parsePreviewMessage(ev.data);
    if (!msg) return;
    if (msg.type === "drawio-preview-ready") {
      ready = true;
      if (hasVisibleXml(xml)) {
        ov.style.display = "none";
        send();
      }
    } else if (msg.type === "drawio-preview-error") {
      notice.show("预览渲染失败：" + String(msg.message || ""), "err", []);
    }
  }

  void (async () => {
    const st = await checkVendor(extBase);
    if (dead) return;
    if (!st.ok) {
      ov.style.display = "none";
      showFatal(el, filePath, "draw.io 运行资源缺失", st.detail || "");
      return;
    }
    try {
      const file = await host.readFile();
      if (dead) return;
      const disk = decodeDrawioBytes(file.data);
      const carried = carriedState(filePath);
      if (carried && isDirty(carried)) {
        usingLocal = true;
        xml = carried.bufferXml;
      } else {
        if (carried) forgetState(filePath);
        xml = disk;
      }
    } catch (e) {
      if (!dead) setOverlay(ov, "读取文件失败：" + errText(e), false);
      return;
    }
    const frame = document.createElement("iframe");
    frame.title = "draw.io preview";
    frame.style.cssText = "width:100%;height:100%;border:0;display:block;";
    frame.src = previewPageUrl(extBase);
    iframe = frame;
    window.addEventListener("message", onMessage);
    el.insertBefore(frame, ov);
    if (usingLocal) showLocalNotice();
    applyXml(xml);
    if (host.onFileChanged) {
      try {
        watch = host.onFileChanged(() => {
          if (refreshTimer) clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            void refreshFromDisk();
          }, 300);
        });
      } catch {
        watch = null;
      }
    }
  })();

  return {
    el,
    dispose() {
      if (dead) return;
      dead = true;
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      try {
        watch?.dispose();
      } catch {
        /* ignore */
      }
      window.removeEventListener("message", onMessage);
      try {
        iframe?.remove();
      } catch {
        /* ignore */
      }
      try {
        notice.hide();
      } catch {
        /* ignore */
      }
    },
  };
}

function mountEdit(host: HostLike, ctx: RenderCtx, deps: DrawioViewDeps, el: HTMLElement): { el: HTMLElement; dispose(): void } {
  const filePath = String(ctx.filePath || "");
  const extBase = deps.apiUrl("/api/extensions/" + EXT_ID);
  const baseName = titleOf(filePath);
  const dark = useDark(host);
  const notice = createNotice(el);
  const ov = createOverlay("正在加载 draw.io 编辑器…", true);
  el.appendChild(ov);
  let dead = false;
  let iframe: HTMLIFrameElement | null = null;
  let state: EditState = makeState("");
  let baselineMtime = 0;
  let diskConflict = false;
  let initialized = false;
  let watch: { dispose(): void } | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let saveInFlight: Promise<void> | null = null;

  const syncDirty = (): void => {
    try {
      host.markDirty?.(isDirty(state));
    } catch {
      /* host callback missing */
    }
  };

  const sendLoad = (xml: string): void => {
    if (dead || !iframe || !iframe.contentWindow) return;
    iframe.contentWindow.postMessage(buildEmbedLoad(xml, baseName), window.location.origin);
  };

  function onMessage(ev: MessageEvent): void {
    if (dead || !iframe || ev.source !== iframe.contentWindow) return;
    if (ev.origin !== window.location.origin) return;
    const msg = parseEmbedMessage(ev.data);
    if (!msg) return;
    if (msg.event === "init") {
      if (initialized) sendLoad(state.bufferXml);
      return;
    }
    if (msg.event === "load") {
      ov.style.display = "none";
      return;
    }
    if ((msg.event === "autosave" || msg.event === "save") && typeof msg.xml === "string") {
      state = applyBuffer(state, msg.xml);
      rememberState(filePath, state);
      syncDirty();
      if (msg.event === "save") void saveNow(false);
    }
  }

  function saveNow(force: boolean): Promise<void> {
    if (dead) return Promise.resolve();
    if (saveInFlight) return saveInFlight;
    const target = state.bufferXml;
    let p: Promise<void>;
    p = (async () => {
      try {
        if (!force && target === state.savedXml) {
          notice.show("没有需要保存的修改", "info", [], 1500);
          return;
        }
        notice.show("正在保存…", "info", []);
        const payload: Record<string, unknown> = { filePath, content: target, encoding: "utf-8", hasBOM: false };
        if (!force) payload.baseMtimeMs = diskConflict ? -1 : (baselineMtime > 0 ? baselineMtime : undefined);
        const res = await fetch(deps.apiUrl("/api/extensions/aiti-editor/save"), {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; conflict?: boolean; error?: string; mtimeMs?: number } | null;
        if (res.status === 409 || data?.conflict) {
          const conflictErr = new Error("conflict") as Error & { conflict?: boolean };
          conflictErr.conflict = true;
          throw conflictErr;
        }
        if (!res.ok || !data || data.ok !== true) throw new Error(data?.error || "HTTP " + res.status);
        if (dead) return;
        if (typeof data.mtimeMs === "number") baselineMtime = data.mtimeMs;
        diskConflict = false;
        state = markSaved(state, target);
        rememberState(filePath, state);
        syncDirty();
        notice.show("已保存", "ok", [], 1800);
      } catch (e) {
        if (dead) return;
        if (e && (e as { conflict?: unknown }).conflict) {
          notice.show("文件已在磁盘上被修改（保存冲突）", "warn", [
            { label: "覆盖磁盘", onClick: () => { void saveNow(true); } },
            { label: "重新加载磁盘", onClick: () => { void reloadFromDisk(); } },
            { label: "取消", onClick: () => notice.hide() },
          ]);
        } else {
          notice.show("保存失败：" + errText(e), "err", [{ label: "重试", onClick: () => { void saveNow(force); } }]);
        }
      }
    })().finally(() => {
      if (saveInFlight === p) saveInFlight = null;
    });
    saveInFlight = p;
    return p;
  }

  async function reloadFromDisk(): Promise<void> {
    try {
      const file = await host.readFile();
      if (dead) return;
      const disk = decodeDrawioBytes(file.data);
      if (typeof file.mtimeMs === "number") baselineMtime = file.mtimeMs;
      diskConflict = false;
      state = resetFromDisk(disk);
      forgetState(filePath);
      syncDirty();
      notice.show("已重新加载磁盘版本", "ok", [], 1500);
      sendLoad(disk);
    } catch (e) {
      if (!dead) notice.show("重新加载失败：" + errText(e), "err", []);
    }
  }

  async function refreshFromDisk(): Promise<void> {
    if (dead) return;
    try {
      const file = await host.readFile();
      if (dead) return;
      const disk = decodeDrawioBytes(file.data);
      if (disk === state.savedXml) {
        // Own save echo or no content change: refresh the baseline only while clean.
        if (!isDirty(state) && typeof file.mtimeMs === "number") baselineMtime = file.mtimeMs;
        return;
      }
      if (isDirty(state)) {
        // Do NOT touch baselineMtime here: the next save must surface a 409 conflict.
        notice.show("磁盘文件已被外部修改", "warn", [
          { label: "重新加载（丢弃本地修改）", onClick: () => { void reloadFromDisk(); } },
          { label: "忽略", onClick: () => notice.hide() },
        ]);
        return;
      }
      if (typeof file.mtimeMs === "number") baselineMtime = file.mtimeMs;
      state = resetFromDisk(disk);
      syncDirty();
      sendLoad(disk);
    } catch {
      /* transient read failure; the next watch frame triggers another read */
    }
  }

  void (async () => {
    const st = await checkVendor(extBase);
    if (dead) return;
    if (!st.ok) {
      ov.style.display = "none";
      showFatal(el, filePath, "draw.io 运行资源缺失", st.detail || "");
      return;
    }
    let disk = "";
    let diskMtimeMs = 0;
    try {
      const file = await host.readFile();
      if (dead) return;
      disk = decodeDrawioBytes(file.data);
      diskMtimeMs = typeof file.mtimeMs === "number" ? file.mtimeMs : 0;
    } catch (e) {
      if (!dead) setOverlay(ov, "读取文件失败：" + errText(e), false);
      return;
    }
    const carried = carriedState(filePath);
    if (carried && isDirty(carried)) {
      state = carried;
      // Carried dirty buffer vs a newer disk version: force a conflict on save.
      diskConflict = disk !== carried.savedXml;
      baselineMtime = diskConflict ? 0 : diskMtimeMs;
    } else {
      if (carried) forgetState(filePath);
      state = makeState(disk);
      baselineMtime = diskMtimeMs;
    }
    initialized = true;
    syncDirty();

    const frame = document.createElement("iframe");
    frame.title = "draw.io editor";
    frame.style.cssText = "width:100%;height:100%;border:0;display:block;";
    frame.setAttribute("allow", "clipboard-read; clipboard-write");
    frame.src = embedEditorUrl(extBase, dark);
    iframe = frame;
    window.addEventListener("message", onMessage);
    el.insertBefore(frame, ov);

    try {
      host.registerSaveHandler?.(async (mode) => {
        if (mode === "saveAs") {
          notice.show("暂不支持另存为：请复制文件后编辑副本", "warn", [], 2600);
          return;
        }
        await saveNow(false);
      });
    } catch {
      /* older host without save-handler registration */
    }
    if (host.onFileChanged) {
      try {
        watch = host.onFileChanged(() => {
          if (refreshTimer) clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            void refreshFromDisk();
          }, 300);
        });
      } catch {
        watch = null;
      }
    }
  })();

  return {
    el,
    dispose() {
      if (dead) return;
      dead = true;
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      try {
        watch?.dispose();
      } catch {
        /* ignore */
      }
      window.removeEventListener("message", onMessage);
      try {
        iframe?.remove();
      } catch {
        /* ignore */
      }
      try {
        notice.hide();
      } catch {
        /* ignore */
      }
      // Keep unsaved edits for a preview/edit switch; rememberState only keeps dirty states.
      if (initialized) rememberState(filePath, state);
    },
  };
}
