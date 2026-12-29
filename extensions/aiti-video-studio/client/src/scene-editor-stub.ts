/**
 * aiti-video-studio · scene.json editor-tab stub (aiti-editor provider).
 *
 * Opening scene.json in the file panel lands on this preview-only provider:
 *   - summarizes the scene (name / surface / duration / voice / cues / steps);
 *   - "Open in Video Studio" resolves the project key via POST /open-file (adds the
 *     parent workspace when missing) and opens the panel on that project (auto once);
 *   - "Open JSON" switches the tab to aiti-editor's Monaco text provider.
 */
import { whenAitiEditorReady } from "@aiti-ai/ext-shared/aiti-editor-inject";
import { apiUrl } from "./host-shim";
import { translateUiText } from "./ui-i18n";
import { requestOpen } from "./open-api";

const API = "/api/extensions/aiti-video-studio";
const PROVIDER_ID = "aiti-video-studio.scene";
const TEXT_PROVIDER_ID = "aiti-editor.text";
const SCENE_FORMAT = "video-studio-scene@2";
/** Auto-open at most once per file path in this page session. */
const autoOpened = new Set<string>();

interface OpenFileResult { ok?: boolean; id?: string; error?: string; code?: string; workspaceDir?: string }

function el(tag: string, css: string, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (css) n.style.cssText = css;
  if (text !== undefined) n.textContent = text;
  return n;
}

function isObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function looksLikeScene(scene: Record<string, any>): boolean {
  // The explicit format marker wins when present; unknown versions are not
  // auto-opened (the JSON tab remains available for repairs). Legacy files
  // without the marker keep the structural heuristic.
  if (typeof scene.aitiFormat === "string" && scene.aitiFormat) return scene.aitiFormat === SCENE_FORMAT;
  return scene.surface === "film" || scene.surface === "browser" || scene.surface === "desktop"
    || Array.isArray(scene.steps) || isObject(scene.film);
}

function sec(ms: number): string {
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)}s`;
}

function buildSummary(scene: Record<string, any>): { rows: Array<[string, string]>; cues: Array<{ at: string; text: string }> } {
  const rows: Array<[string, string]> = [];
  rows.push([translateUiText("名称"), String(scene.name || translateUiText("（未命名）"))]);
  rows.push([translateUiText("画面模式"), String(scene.surface || "browser")]);
  const vp = isObject(scene.target) && isObject(scene.target.viewport) ? scene.target.viewport : null;
  if (vp) rows.push([translateUiText("视口"), `${Number(vp.width) || "?"}×${Number(vp.height) || "?"}`]);
  const film = isObject(scene.film) ? scene.film : null;
  if (film && Number.isFinite(Number(film.durationMs))) {
    rows.push([translateUiText("时长"), sec(Number(film.durationMs))]);
    if (film.fps !== undefined) rows.push([translateUiText("帧率"), `${film.fps} fps`]);
  }
  if (Array.isArray(scene.steps)) rows.push([translateUiText("步骤"), `${scene.steps.length}${translateUiText("步")}`]);
  const tts = isObject(scene.tts) ? scene.tts : null;
  if (tts) {
    const voice = String(tts.voice || "—");
    const engine = tts.engine ? ` · ${String(tts.engine)}` : "";
    const lang = tts.lang ? ` · ${String(tts.lang)}` : "";
    rows.push([translateUiText("旁白音色"), `${voice}${engine}${lang}`]);
  }
  const sub = isObject(scene.subtitle) ? scene.subtitle : null;
  if (sub) {
    const bits = [sub.style, sub.lang, sub.fontName ? `${sub.fontName} ${sub.fontSize ?? ""}`.trim() : ""].filter(Boolean).map(String);
    if (bits.length) rows.push([translateUiText("字幕"), bits.join(" · ")]);
  }
  const cues: Array<{ at: string; text: string }> = [];
  if (film && Array.isArray(film.cues)) {
    for (const c of film.cues) {
      if (!isObject(c)) continue;
      cues.push({ at: Number.isFinite(Number(c.at)) ? sec(Number(c.at)) : "", text: String(c.text || "") });
    }
    if (cues.length) rows.push([translateUiText("镜头提示 cues"), `${cues.length}`]);
  }
  return { rows, cues };
}

function renderSceneStub(host: any, opts: { filePath: string }): { el: HTMLElement; dispose(): void } {
  const filePath = String(opts?.filePath || "");
  const root = el("div", "height:100%;overflow:auto;background:var(--bg,#fff);color:var(--text,#111);padding:18px;box-sizing:border-box;font-size:13px;line-height:1.5;");
  root.setAttribute("data-vs-scene-stub", "1");
  const wrap = el("div", "max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:14px;");
  root.appendChild(wrap);

  const head = el("div", "display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;");
  head.appendChild(el("div", "font-size:15px;font-weight:600;", "Video Studio"));
  head.appendChild(el("div", "font-size:11px;color:var(--text-muted,#888);word-break:break-all;", filePath));
  wrap.appendChild(head);

  const card = el("div", "border:1px solid var(--border,#e0e0e0);border-radius:12px;padding:14px;");
  wrap.appendChild(card);
  const body = el("div", "display:flex;flex-direction:column;gap:10px;");
  card.appendChild(body);

  const actions = el("div", "display:flex;align-items:center;gap:8px;flex-wrap:wrap;");
  wrap.appendChild(actions);
  const primaryStyle = "padding:7px 14px;border-radius:8px;border:none;background:var(--primary,#4f46e5);color:#fff;cursor:pointer;font-size:13px;line-height:1.4;";
  const secondaryStyle = "padding:7px 14px;border-radius:8px;border:1px solid var(--border,#e0e0e0);background:var(--bg,#fff);color:var(--text,#111);cursor:pointer;font-size:13px;line-height:1.4;";
  const openBtn = el("button", primaryStyle, translateUiText("在 Video Studio 中打开")) as HTMLButtonElement;
  openBtn.type = "button";
  openBtn.setAttribute("data-vs-stub-open", "1");
  const jsonBtn = el("button", secondaryStyle, translateUiText("打开 JSON")) as HTMLButtonElement;
  jsonBtn.type = "button";
  jsonBtn.setAttribute("data-vs-stub-json", "1");
  // Shown only after the server refuses an over-broad workspace (home/root):
  // registering that as a workspace is explicit user confirmation, never automatic.
  const forceBtn = el("button", secondaryStyle, translateUiText("仍要登记并打开")) as HTMLButtonElement;
  forceBtn.type = "button";
  forceBtn.setAttribute("data-vs-stub-force", "1");
  forceBtn.style.display = "none";
  actions.append(openBtn, jsonBtn, forceBtn);

  const msg = el("div", "min-height:18px;font-size:12px;color:var(--text-muted,#888);");
  wrap.appendChild(msg);

  let dead = false;
  let reading = false;
  let opening = false;
  let looksOk = false;

  function setMsg(text: string, kind?: "error" | "ok"): void {
    msg.textContent = text;
    msg.style.color = kind === "error" ? "var(--danger,#f87171)" : kind === "ok" ? "var(--primary,#4f46e5)" : "var(--text-muted,#888)";
  }

  function openJson(): void {
    const we = (window as any).__aitiEditor;
    try {
      const chain: any[] = typeof we?.resolveProviders === "function" ? (we.resolveProviders(filePath) || []) : [];
      const target = chain.find((p) => p && p.id === TEXT_PROVIDER_ID) || chain.find((p) => p && p.id !== PROVIDER_ID && !p.render);
      if (we?.setActiveProvider && target) { we.setActiveProvider(filePath, target.id); return; }
    } catch { /* fall through to the error message */ }
    setMsg(translateUiText("无法切换到文本编辑器（aiti-editor 不可用）"), "error");
  }
  jsonBtn.addEventListener("click", openJson);

  async function openInStudio(allowBroadWorkspace = false): Promise<void> {
    if (opening || dead) return;
    opening = true;
    openBtn.disabled = true;
    forceBtn.disabled = true;
    forceBtn.style.display = "none";
    setMsg(translateUiText("正在打开 Video Studio…"));
    try {
      const r = await fetch(apiUrl(`${API}/open-file`), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(
          allowBroadWorkspace
            ? { filePath, allowBroadWorkspace: true }
            : { filePath },
        ),
      });
      const d = await r.json().catch(() => ({} as OpenFileResult)) as OpenFileResult;
      if (dead) return;
      if (!r.ok || !d?.ok || !d.id) {
        if (d?.code === "WORKSPACE_BROAD" && !allowBroadWorkspace) {
          forceBtn.style.display = "";
          setMsg(translateUiText("此 scene.json 的上级目录范围过大（主目录或根目录），不会自动登记为工作区；请确认是否仍要登记并打开。"), "error");
          return;
        }
        setMsg(`${translateUiText("打开失败")}: ${String(d?.error || `HTTP ${r.status}`)}`, "error");
        return;
      }
      requestOpen(d.id);
      setMsg(`${translateUiText("已在 Video Studio 中打开")} · ${d.id}`, "ok");
    } catch (e) {
      if (!dead) setMsg(`${translateUiText("打开失败")}: ${String((e as Error)?.message || e)}`, "error");
    } finally {
      opening = false;
      if (!dead) { openBtn.disabled = false; forceBtn.disabled = false; }
    }
  }
  openBtn.addEventListener("click", () => { void openInStudio(); });
  forceBtn.addEventListener("click", () => { void openInStudio(true); });

  function renderScene(scene: Record<string, any> | null, parseError?: string): void {
    body.replaceChildren();
    if (!scene) {
      body.appendChild(el("div", "font-size:14px;font-weight:600;color:var(--danger,#f87171);", translateUiText("不是合法 JSON")));
      if (parseError) body.appendChild(el("div", "font-size:12px;color:var(--text-muted,#888);word-break:break-all;", parseError));
      setMsg(translateUiText("可以点「打开 JSON」修复，或在 Video Studio 中查看错误"));
      return;
    }
    looksOk = looksLikeScene(scene);
    const { rows, cues } = buildSummary(scene);
    if (!looksOk) body.appendChild(el("div", "font-size:14px;font-weight:600;", translateUiText("不是 Video Studio 的 scene.json")));
    const grid = el("div", "display:grid;grid-template-columns:minmax(90px,max-content) 1fr;gap:6px 14px;align-items:baseline;");
    for (const [k, v] of rows) {
      grid.appendChild(el("div", "font-size:12px;color:var(--text-muted,#888);", k));
      grid.appendChild(el("div", "font-size:13px;word-break:break-word;", v));
    }
    body.appendChild(grid);
    if (cues.length) {
      const list = el("div", "border-top:1px solid var(--border,#e0e0e0);padding-top:10px;display:flex;flex-direction:column;gap:5px;");
      for (const cue of cues) {
        const row = el("div", "display:flex;gap:10px;align-items:baseline;");
        row.appendChild(el("span", "flex:0 0 auto;font-family:var(--font-mono,ui-monospace,monospace);font-size:11px;color:var(--text-muted,#888);", cue.at));
        row.appendChild(el("span", "font-size:12.5px;word-break:break-word;", cue.text));
        list.appendChild(row);
      }
      body.appendChild(list);
    }
    if (looksOk) setMsg("");
    else setMsg(translateUiText("仍可在 Video Studio 中打开，或打开 JSON 查看"));
  }

  async function loadScene(): Promise<void> {
    if (reading || dead) return;
    reading = true;
    if (!body.childElementCount) setMsg(translateUiText("正在读取 scene.json…"));
    try {
      const { data } = await host.readFile();
      if (dead) return;
      const raw = new TextDecoder("utf-8").decode(data);
      let parsed: unknown;
      let parseError: string | undefined;
      try { parsed = JSON.parse(raw); } catch (e) { parseError = String((e as Error)?.message || e); }
      if (dead) return;
      if (parseError) { renderScene(null, parseError); return; }
      if (!isObject(parsed)) { renderScene(null, translateUiText("JSON 顶层不是对象")); return; }
      renderScene(parsed);
      if (looksOk && !autoOpened.has(filePath)) {
        autoOpened.add(filePath);
        void openInStudio();
      }
    } catch (e) {
      if (dead) return;
      body.replaceChildren(el("div", "font-size:13px;color:var(--danger,#f87171);", `${translateUiText("读取 scene.json 失败")}: ${String((e as Error)?.message || e)}`));
      setMsg("");
    } finally {
      reading = false;
    }
  }
  void loadScene();

  let watchOff: (() => void) | null = null;
  try {
    const d = host?.onFileChanged?.(() => { void loadScene(); });
    if (d && typeof d.dispose === "function") watchOff = () => { try { d.dispose(); } catch { /* noop */ } };
  } catch { /* watch unavailable */ }

  return {
    el: root,
    dispose() {
      dead = true;
      if (watchOff) watchOff();
      try { root.remove(); } catch { /* noop */ }
    },
  };
}

/** Register the scene.json editor provider (buffered until aiti-editor's registry is ready). */
export function registerSceneEditorProvider(): void {
  whenAitiEditorReady(() => {
    const we = (window as any).__aitiEditor;
    if (!we || typeof we.registerEditorProvider !== "function") return;
    const w = window as any;
    const disposables: Array<() => void> = w.__aitiVideoStudioSceneDisposables || [];
    for (const off of disposables) { try { off(); } catch { /* noop */ } }
    disposables.length = 0;
    disposables.push(we.registerEditorProvider({
      id: PROVIDER_ID,
      displayName: "Video Studio",
      sourceExt: "aiti-video-studio",
      selector: [{ filename: "scene.json" }, { pattern: "**\\scene.json" }],
      capabilities: ["preview"],
      defaultCapability: "preview",
      priority: "preferred",
      about: {
        summary: translateUiText("Video Studio 场景摘要（在 Video Studio 面板中打开）"),
        capabilities: [
          translateUiText("读取 scene.json 并显示 name / surface / 时长 / 旁白音色 / cues / 步骤摘要"),
          translateUiText("一键在 Video Studio 面板中打开对应工程（自动登记父目录为工作区）"),
          translateUiText("「打开 JSON」切换到文本编辑器（Monaco）"),
        ],
        limits: [
          translateUiText("只读摘要：编辑 scene 请在 Video Studio 面板或「打开方式 → Editor」中进行"),
        ],
      },
      render: (host: any, c: any) => renderSceneStub(host, { filePath: String(c?.filePath || "") }),
    }));
    w.__aitiVideoStudioSceneDisposables = disposables;
  });
}
