/**
 * actions.ts — the per-case action matrix.
 *
 * Two kinds of action:
 *   A. prefill: compose a prompt and put it in the composer (never send it),
 *      appended to whatever the user already typed;
 *   B. run: invoke the capability directly (help point dialog / app-center action /
 *      registry install).
 *
 * Templates are i18n strings from index.ts, so the wording is data, not logic.
 */
import { apiUrl, getExtService, tOr } from "./host-shim";
import type { NodeMeta } from "./data";

export interface ActionResult {
  ok: boolean;
  /** Shown as a toast by the panel. */
  message?: string;
}

export interface NodeAction {
  id: string;
  label: string;
  /** Rendered as the filled button. */
  primary?: boolean;
  run: () => ActionResult | Promise<ActionResult>;
}

/** The host composer service (`pi-web.composer`, capability query interface). */
interface ComposerService {
  get?: (name: string) => unknown;
}

function composerService(): ComposerService | undefined {
  return getExtService<ComposerService>("pi-web.composer");
}

function currentDraft(): string {
  try {
    const svc = composerService();
    const ref = svc?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined;
    const value = ref?.current?.value;
    if (typeof value === "string") return value;
  } catch { /* fall through to the DOM anchor */ }
  try {
    const el = document.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement | null;
    return el?.value ?? "";
  } catch {
    return "";
  }
}

/** Appends `text` to the composer draft and focuses it — the user completes and sends.
 *  Never clears what is already there and never triggers a send. */
export function prefillComposer(text: string): ActionResult {
  const svc = composerService();
  const setInput = svc?.get?.("setInputValue") as ((value: string) => void) | undefined;
  if (typeof setInput !== "function") {
    return { ok: false, message: tOr("tb.insert.noHost", "宿主不支持插入输入框") };
  }
  const previous = currentDraft();
  const next = previous.trim() ? `${previous.replace(/\s+$/, "")}\n\n${text}` : text;
  try {
    setInput(next);
  } catch {
    return { ok: false, message: tOr("tb.insert.noHost", "宿主不支持插入输入框") };
  }
  const focus = svc?.get?.("focusComposer") as (() => void) | undefined;
  try { focus?.(); } catch { /* focus is best effort */ }
  // Caret at the end: rAF waits for the host to commit the new value to the textarea.
  requestAnimationFrame(() => {
    try {
      const ref = composerService()?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined;
      const el = ref?.current ?? (document.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement | null);
      if (el) {
        el.setSelectionRange(el.value.length, el.value.length);
        el.scrollTop = el.scrollHeight;
      }
    } catch { /* caret placement is cosmetic */ }
  });
  return { ok: true, message: tOr("tb.insert.ok", "已放入输入框，补全后发送") };
}

function copyName(name: string): ActionResult {
  try {
    void navigator.clipboard?.writeText(name);
    return { ok: true, message: tOr("tb.copied", "已复制") };
  } catch {
    return { ok: false };
  }
}

/** Adds an MCP registry server to the local config through the host's own
 *  add pipeline (`POST /api/mcp { action: "add" }`): the URL goes through the
 *  same importer, validation and name-derivation as a paste in Settings › MCP,
 *  so nothing is written that the host would refuse there. Servers that need
 *  auth headers/env fields come back as a refusal — those belong in the
 *  settings panel, and the message says so. */
async function addRegistryMcpServer(meta: NodeMeta, opts: BuildOptions): Promise<ActionResult> {
  const url = meta.remoteUrl ?? "";
  if (!url) return { ok: false, message: tOr("tb.mcp.noRemote", "该 server 没有远程端点，请用命令行/包方式接入") };
  const scope = opts.scope === "project" ? "project" : "global";
  const body: Record<string, unknown> = {
    action: "add",
    text: url,
    scope,
    values: {},
    secretReferences: {},
    confirmHostEnv: [],
    ...(meta.serverName ? { name: meta.serverName } : {}),
    ...(scope === "project" && opts.cwd ? { cwd: opts.cwd } : {}),
  };
  try {
    const res = await fetch(apiUrl("/api/mcp"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = await res.json().catch(() => null) as { error?: string; fields?: string[]; added?: { name?: string } } | null;
    if (!res.ok) {
      const base = payload?.error ?? `HTTP ${res.status}`;
      const hint = payload?.fields?.length
        ? " " + tOr("tb.mcp.add.fieldsHint", "（需要认证字段，请到 设置 › MCP 添加）")
        : "";
      return { ok: false, message: `${base}${hint}` };
    }
    return {
      ok: true,
      message: tOr("tb.mcp.add.ok", "已接入 MCP server「{name}」（{scope}）；MCP 页签刷新可见", {
        name: payload?.added?.name ?? meta.serverName ?? meta.name ?? "",
        scope: scope === "project" ? tOr("tb.scope.project", "项目") : tOr("tb.scope.global", "全局"),
      }),
    };
  } catch (error) {
    return { ok: false, message: String((error as Error)?.message ?? error) };
  }
}

/** "Open helper" — the AI-helper extension exposes its dialog as a client service;
 *  the fallback is the global it publishes for the same purpose. */
function invokeHelper(helperId: string): ActionResult {
  const invoke = getExtService<(opts: Record<string, unknown>) => unknown>("aiti-helper.invoke");
  const fn = typeof invoke === "function"
    ? invoke
    : (globalThis as { __aitiHelperInvoke?: (opts: Record<string, unknown>) => unknown }).__aitiHelperInvoke;
  if (typeof fn !== "function") return { ok: false, message: tOr("tb.empty.noHelper", "未安装 aiti-helper（帮助点不可用）") };
  try {
    fn({ helperId, contextLabel: tOr("tb.title", "工具箱") });
    return { ok: true };
  } catch {
    return { ok: false, message: tOr("tb.empty.noHelper", "未安装 aiti-helper（帮助点不可用）") };
  }
}

function callTemplate(key: string, fallback: string, params: Record<string, string>): string {
  return tOr(key, fallback, params);
}

export interface BuildOptions {
  /** Registry entry already on disk. */
  installed?: boolean;
  /** The node's current state (drives the "enable first" / "refer file" wording). */
  status?: "on" | "off" | "hidden" | "warn";
  /** MCP registry entry already present in the local mcp.json. */
  connected?: boolean;
  /** Install/connect scope shared with the panel's scope toggle. */
  scope?: "global" | "project";
  /** The panel's working directory (required for a project-scope connect). */
  cwd?: string | null;
}

/**
 * The action list of one node.
 *
 * `opts.installed` only matters for registry entries (a package already on disk
 * gets the "use the skill" wording instead of install options); `opts.status`
 * picks the wording for disabled capabilities.
 */
export function buildActions(meta: NodeMeta, opts: BuildOptions = {}): NodeAction[] {
  switch (meta.kind) {
    case "tool": {
      const name = meta.name ?? "";
      const inactive = opts.status === "off";
      return [
        {
          id: "call",
          label: tOr("tb.action.call", "调用"),
          primary: true,
          run: () => prefillComposer(inactive
            ? callTemplate("tb.tpl.tool.enableFirst", "请先启用 {name} 工具，然后调用它完成：", { name })
            : callTemplate("tb.tpl.tool.call", "调用 {name}：", { name })),
        },
        { id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(name) },
      ];
    }
    case "mcp": {
      const server = meta.server ?? "";
      const tool = meta.tool ?? "";
      const full = meta.name ?? "";
      if (!tool) {
        // A config-only server row: nothing to call, only the server name to copy.
        return [{ id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(server) }];
      }
      const inactive = opts.status === "off";
      return [
        {
          id: "call",
          label: tOr("tb.action.call", "调用"),
          primary: true,
          run: () => prefillComposer(inactive
            ? callTemplate("tb.tpl.mcp.enableFirst", "请先启用 MCP server {server}，再调用 {tool} 完成：", { server, tool })
            : callTemplate("tb.tpl.mcp.call", "调用 {name}：", { name: full })),
        },
        { id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(full) },
      ];
    }
    case "skill": {
      const name = meta.name ?? "";
      const path = meta.path ?? "";
      // A skill with model invocation disabled is not in the AI's context: point at its file.
      const referFile = opts.status === "warn" || opts.status === "off";
      const actions: NodeAction[] = [
        referFile && path
          ? {
              id: "refer",
              label: tOr("tb.action.refer", "参照执行"),
              primary: true,
              run: () => prefillComposer(callTemplate("tb.tpl.skill.referFile", "请参照 {path} 完成任务：", { path })),
            }
          : {
              id: "use",
              label: tOr("tb.action.call", "调用"),
              primary: true,
              run: () => prefillComposer(callTemplate("tb.tpl.skill.use", "使用 skill {name}：", { name })),
            },
        { id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(name) },
      ];
      return actions;
    }
    case "helper": {
      const id = meta.name ?? "";
      const path = meta.path ?? "";
      const actions: NodeAction[] = [
        {
          id: "invoke",
          label: tOr("tb.tpl.helper.invoke", "打开助手"),
          primary: true,
          run: () => invokeHelper(id),
        },
      ];
      if (path) {
        actions.push({
          id: "refer",
          label: tOr("tb.action.refer", "参照执行"),
          run: () => prefillComposer(callTemplate("tb.tpl.helper.refer", "请参照 {path} 完成任务：", { path })),
        });
      }
      actions.push({ id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(id) });
      return actions;
    }
    case "repo": {
      const pkg = meta.pkg ?? "";
      if (opts.installed) {
        return [
          {
            id: "use",
            label: tOr("tb.action.call", "调用"),
            primary: true,
            run: () => prefillComposer(callTemplate("tb.tpl.repo.use", "使用 skill {name}：", { name: pkg })),
          },
          { id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(pkg) },
        ];
      }
      return [
        {
          id: "refer",
          label: tOr("tb.action.referNoInstall", "不安装直接用"),
          run: () => prefillComposer(callTemplate("tb.tpl.repo.refer", "请用 npx -y skills use {pkg} 直接使用该 skill（不安装），按其手册完成任务：", { pkg })),
        },
        {
          id: "installAndUse",
          label: tOr("tb.action.installAndUse", "安装并使用"),
          primary: true,
          run: () => prefillComposer(callTemplate("tb.tpl.repo.installAndUse", "请安装 skills 包 {pkg} 并使用其 skills 完成：", { pkg })),
        },
      ];
    }
    case "mcpRegistry": {
      const fullName = meta.name ?? "";
      const short = meta.serverName ?? fullName;
      const url = meta.remoteUrl ?? "";
      const scope = opts.scope === "project" ? "project" : "global";
      if (opts.connected) {
        return [
          { id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(fullName) },
          ...(url ? [{ id: "copyUrl", label: tOr("tb.copyUrl", "复制 URL"), run: () => copyName(url) }] : []),
        ];
      }
      // The prompt for the agent covers both shapes: a remote endpoint URL, or
      // (stdio-only entries) the first npm package as a command line.
      const packageCommand = meta.packages?.find((p) => p.startsWith("npm:"))?.slice(4) ?? "";
      const howTo = url
        ? tOr("tb.tpl.mcp.addRefer", "请把 MCP server {name} 接入 pi 的 mcp.json（{scope}）：远程 URL {url}，传输 {transport}。", {
            name: fullName,
            url,
            transport: meta.transport ?? "streamable-http",
            scope: scope === "project" ? tOr("tb.scope.project", "项目") : tOr("tb.scope.global", "全局"),
          })
        : packageCommand
          ? tOr("tb.tpl.mcp.addReferPkg", "请把 MCP server {name} 接入 pi 的 mcp.json（{scope}）：命令 `npx -y {command}`。", {
              name: fullName,
              command: packageCommand,
              scope: scope === "project" ? tOr("tb.scope.project", "项目") : tOr("tb.scope.global", "全局"),
            })
          : "";
      const actions: NodeAction[] = [];
      if (url) {
        actions.push({
          id: "add",
          label: tOr("tb.action.add", "接入"),
          primary: true,
          run: () => addRegistryMcpServer(meta, opts),
        });
      }
      if (howTo) {
        actions.push({
          id: "addRefer",
          label: tOr("tb.action.addRefer", "参照接入"),
          primary: !url,
          run: () => prefillComposer(howTo),
        });
      }
      actions.push({ id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(fullName) });
      if (url) actions.push({ id: "copyUrl", label: tOr("tb.copyUrl", "复制 URL"), run: () => copyName(url) });
      return actions;
    }
    case "app": {
      return [
        {
          id: "run",
          label: tOr("tb.run", "打开"),
          primary: true,
          run: () => {
            try {
              meta.run?.();
              return { ok: true };
            } catch (error) {
              return { ok: false, message: String(error) };
            }
          },
        },
        { id: "copy", label: tOr("tb.copy", "复制名称"), run: () => copyName(meta.name ?? "") },
      ];
    }
    default:
      return [];
  }
}
