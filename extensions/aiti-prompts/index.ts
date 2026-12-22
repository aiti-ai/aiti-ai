/**
 * aiti-prompts · pi-web prompt 片段收藏扩展
 *
 * 能力：
 *   - 收藏库：prompt CRUD + 树形分组（照 aiti-cmd 命令管理）
 *   - 会话提取：core.readSession → user 消息列表 → 多选批量入库
 *   - 发送：走前端共同通道（ctx.sendChatMessage，见 client bundle）——本服务端不参与发送
 *   - 收藏输入：chatInputTop slot 按钮（client）把当前输入内容存库（POST /prompts）
 *
 * 用法：部署到 ~/.pi/web/extensions/aiti-prompts/（tools/deploy.mjs）后 reload。
 */
import { createStore, firstLine } from "./store.js";
import type { PromptStore } from "./store.js";

let store: PromptStore | null = null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

// ---------- 会话消息文本提取（AgentMessage.content: string | block[]） ----------
function textOf(message: { content?: unknown }): string {
  const c = message.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return (c as Array<{ type?: string; text?: string }>)
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n");
  }
  return "";
}

// ---------- suggest 静态 provider（处理器：ai-input 进程内聚合优先；HTTP 端点同逻辑兑底） ----------
// 后端扩展点：本扩展启动时把查询处理器注册进 globalThis 注册表，ai-input /suggest 免 HTTP 自环直接调用
try {
  const g = globalThis as Record<string, unknown>;
  const reg = (g.__aitiSuggestHandlers ?? (g.__aitiSuggestHandlers = new Map())) as Map<
    string, (q: string, limit: number) => Promise<unknown[]> | unknown[]>;
  reg.set("aiti-prompts", (q: string, limit: number) => promptSuggest(store, q, limit));
} catch { /* 注册失败不影响主流程 */ }

// prompt suggest 查询（api /prompts/suggest 与进程内聚合共用）
// 排序：匹配度（name 前缀>name 子串>text/tags） > useCount > lastUsedAt > 名称
function promptSuggest(store: PromptStore | null, q: string, limit: number): unknown[] {
  if (!store) return [];
  // 关闭了智能提示（suggest:false）的 prompt 不参与联想（aiti-ai-input L0 本地层 / /suggest 聚合 / HTTP 端点同一函数全覆盖）
  let items = store.list().filter((it) => it.suggest !== false);
  const lq = q.trim().toLowerCase();
  if (lq) items = items.filter((it) =>
    it.name.toLowerCase().includes(lq) || it.text.toLowerCase().includes(lq) ||
    (it.tags || []).some((t) => t.toLowerCase().includes(lq)));
  else items = items.filter((it) => it.quiet !== true); // empty hints skip quiet prompts
  const rank = (it: (typeof items)[number]): number => {
    if (!lq) return 0;
    if (it.name.toLowerCase().startsWith(lq)) return 3;
    if (it.name.toLowerCase().includes(lq)) return 2;
    if (it.text.toLowerCase().includes(lq) || (it.tags || []).some((t) => t.toLowerCase().includes(lq))) return 1;
    return 0;
  };
  items.sort((a, b) => {
    const d = rank(b) - rank(a); if (d) return d;
    const du = (b.useCount || 0) - (a.useCount || 0); if (du) return du;
    const dt = (b.lastUsedAt || 0) - (a.lastUsedAt || 0); if (dt) return dt;
    return a.name.localeCompare(b.name, "zh");
  });
  return items.slice(0, Math.max(1, Math.min(limit || 6, 20))).map((it) => ({
    id: it.id, kind: "prompt", name: it.name, text: it.text,
    groupId: it.groupId || null, useCount: it.useCount || 0, lastUsedAt: it.lastUsedAt || null, source: it.source || null,
    // The aggregator doubles its short-query strictness for quiet rows.
    quiet: it.quiet === true,
  }));
}

export default {
  id: "aiti-prompts",
  name: "aiti prompt 片段收藏库",
  icon: "icon.svg",
  client: "dist/aiti-prompts-client.mjs",

  // 声明本扩展是 suggest 静态 provider（ai-input 聚合；命中 prompt 填充，优先于 AI 自由发挥——docs/aiti-ai-helper-plan.md §3.5）
  suggest: { label: "Prompt", rank: 1, path: "prompts/suggest" },

  // AI 自管理清单（docs/aiti-ai-helper-plan.md §3.2）：AI 能帮我写 prompt / 整理收藏
  ai: {
    manage: true,
    intro: "AI 能帮我写 prompt（描述场景 → AI 生成 → 校验 → 入库）",
    skills: "skills",
  },

  ui: {
    clientImmediately: false, // [懒加载 v2] M1 已同步生产，懒化重启用
    // Both toolbar buttons live in ONE array: a second `toolbar:` key in this object
    // literal silently replaced the first (the open button never reached the host).
    toolbar: [
      { id: "aiti-prompts-open", label: "i18n:pp.app.label", title: "i18n:pp.app.title", icon: "icons/bookmark.svg" },
      { id: "aiti-prompts-export", label: "i18n:pp.export.label", title: "i18n:pp.export.title", icon: "icons/import.svg" },
    ],
    // aiti-float dock v3：停靠槽静态声明（懒扩展物化触发 + 静态入口；id 与 client 注册一致）
    sidebarExplorerDock: [{ id: "panel", label: "i18n:pp.title", icon: "icons/bookmark.svg" }],
    rightFileDock: [{ id: "panel", label: "i18n:pp.app.label" }],
    dialogs: [
      { id: "aiti-prompts-panel", label: "i18n:it.aiti-prompts-panel.label" },
      { id: "aiti-prompts-save", label: "i18n:it.aiti-prompts-save.label" },
      { id: "aiti-prompts-export", label: "i18n:it.aiti-prompts-export.label" },
    ],
    i18n: {
      en: {
      "编辑 prompt": "Edit prompt",
      "收藏 prompt": "Favorite prompt",
      "新建 prompt": "New prompt",
      "来自会话消息 · 可编辑后保存": "From a session message · edit before saving",
      "名称": "Name",
      "内容": "Content",
      "分组": "Group",
      "标签": "Tags",
      "已保存": "Saved",
      "取消": "Cancel",
      "从其他会话导入": "Import from other sessions",
      "从其他会话导入…": "Import from other sessions…",
      "加载中…": "Loading…",
      "（无匹配会话）": "(no matching sessions)",
      "导入 JSON": "Import JSON",
      "合并（去重追加）": "Merge (append, dedup)",
      "替换（清空现有）": "Replace (clear existing)",
      "插队": "Steer",
      "排队": "Queue",
      "子组": "Subgroup",
      "收藏库": "Favorites",
      "会话提取": "Extract from sessions",
      "新建": "New",
      "（暂无收藏——点「＋ 新建」、输入框「📌 收藏输入」，或「会话提取」）": "(No favorites yet — click “＋ New”, the “📌 Favorite input” button in the input box, or “Extract from sessions”)",
      "勾选若干条 → 收藏": "Check items → favorite",
      "（点击「从其他会话导入…」选择会话）": "(Click “Import from other sessions…” to pick sessions)",
      "（该会话无 user 消息）": "(this session has no user messages)",
      "编辑分组": "Edit group",
      "父分组": "Parent group",
      "（顶层）": "(top level)",
      "导出": "Export",
      "收藏": "Favorite",
      "share.sink.prompt": "Save as prompt",
      "share.sink.prompt.saved": "Saved as prompt: ",
      "share.sink.prompt.open": "Open prompt library",
      "share.sink.prompt.empty": "Nothing to save",
      "share.sink.prompt.failed": "Save failed",
      "粘贴「📤 导出」的 JSON（结构 { groups, prompts }）；按 id 去重合并，重复的跳过": "Paste the JSON from \"📤 Export\" (structure: { groups, prompts }); merge by id, duplicates skipped",
      " · 运行中": " · running",
      " 分组": " groups",
      " 条": " entries",
      " 条 user 消息": " user messages",
      " 条 · ": " entries · ",
      " 条重复/空）": " duplicate/empty)",
      "JSON 解析失败，请检查格式": "JSON parse failed — check the format",
      "aiti-prompts：收藏库 / 会话提取 / 一键插队排队": "aiti-prompts: snippet library / session extraction / one-click queue jump",
      "prompt 内容": "Prompt content",
      "」下）": "\")",
      "」及其子分组？组内 prompt 将移入未分组": "\" and its subgroups? Prompts inside move to Ungrouped",
      "」（默认每天9点，到 ⏰任务 页修改并批准）": "\" (default daily 9am; edit and approve on the ⏰ Tasks page)",
      "不参与智能提示": "Exclude from smart suggestions",
      "会话": "Sessions",
      "作为 aiti-ai-input 智能提示（输入联想/补全）的来源；关掉后输入时不再提示此 prompt": "Source for aiti-ai-input smart suggestions (input hints/completion); when off, this prompt is no longer suggested while typing",
      "保存": "Save",
      "保存失败": "Save failed",
      "共 ": "total ",
      "关闭": "Close",
      "内容不是对象": "Content is not an object",
      "内容不能为空": "Content cannot be empty",
      "分组名（回车确认）": "Group name (Enter to confirm)",
      "创建失败：": "Create failed: ",
      "删除": "Delete",
      "删除 prompt「": "Delete prompt \"",
      "删除分组": "Delete group",
      "删除分组「": "Delete group \"",
      "刷新": "Refresh",
      "参与智能提示（aiti-ai-input 联想/补全）": "Include in smart suggestions (aiti-ai-input hints/completion)",
      "静默": "Quiet",
      "空输入不提示；短词搜索需约 2 倍匹配字数": "Hidden from empty hints; short searches need about twice the match",
      "已静默（空输入不提示，短词加严 2 倍）": "Quiet (hidden from empty hints; short matches need 2×)",
      "静默（空输入不提示，短词加严 2 倍）": "Quiet (hide from empty hints; short matches need 2×)",
      "发送通道不可用：": "Send channel unavailable: ",
      "发送（followUp 排队：agent 全部收尾后投递）": "Send (followUp: delivered after the agent wraps up)",
      "发送（steer 插队：agent 忙时优先应答）": "Send (steer: answered first while the agent is busy)",
      "在此分组下新建子分组": "New subgroup under this group",
      "在此分组新建收藏（分组已预选）": "New snippet in this group (group preselected)",
      "复制": "Copy",
      "复制失败": "Copy failed",
      "子": "sub",
      "定时执行：创建调度计划（预填本条 prompt）": "Schedule: create a plan (prefilled with this prompt)",
      "导入": "Import",
      "导入 JSON（合并或替换）": "Import JSON (merge or replace)",
      "导入中…": "Importing…",
      "导入失败": "Import failed",
      "导入完成：分组 +": "Import done: groups +",
      "导出全部为 JSON（备份/迁移）": "Export all as JSON (backup / migration)",
      "导出失败": "Export failed",
      "已创建待确认计划「": "Created plan pending approval: ",
      "已发送（followUp 排队）": "Sent (followUp queued)",
      "已发送（steer 插队）": "Sent (steer, jumped the queue)",
      "已复制": "Copied",
      "已导出 JSON（在导入弹窗粘贴即可恢复）": "Exported JSON (paste it in the import dialog to restore)",
      "已收藏 ": "Saved ",
      "当前会话": "Current session",
      "手动": "Manual",
      "把这条用户输入收藏到 prompt 库（标题取第一行，内容完整）": "Save this user input to the prompt library (title from the first line, full content)",
      "提取失败": "Extraction failed",
      "搜索 prompt…": "Search prompts…",
      "搜索会话（名称/首条消息）…": "Search sessions (name / first message)…",
      "收藏输入": "Save input",
      "收藏选中 ": "Save selected ",
      "新建分组": "New group",
      "新建分组失败": "Failed to create group",
      "新建收藏": "New snippet",
      "新建收藏（未分组）": "New snippet (ungrouped)",
      "新建顶层分组": "New top-level group",
      "替换模式将清空现有全部 prompt 与分组，确定？": "Replace mode will wipe all existing prompts and groups. Continue?",
      "未分组": "Ungrouped",
      "未分组 prompt 展开/收起": "Expand / collapse ungrouped prompts",
      "未在会话中打开——请选择其他会话": "Not opened in a session — pick another session",
      "未知错误": "Unknown error",
      "正在加载当前会话…": "Loading the current session…",
      "清空当前会话消息视图": "Clear the current session message view",
      "点击加载该会话的 user 消息": "Click to load this session's user messages",
      "点击发送（⏳ 排队，等同「⏳ 排队」按钮）": "Click to send (⏳ queued, same as the \"⏳ Queue\" button)",
      "留空 = 内容首行": "empty = first line of content",
      "确认": "Confirm",
      "编辑": "Edit",
      "缺少 groups/prompts 数组——请粘贴「📤 导出」的 JSON": "Missing groups/prompts arrays — paste the JSON from \"📤 Export\"",
      "网络错误": "network error",
      "请输入分组名": "Enter a group name",
      "读取会话失败": "Failed to read the session",
      "选择分组；行尾 ＋ 可新建（子）分组": "Pick a group; ＋ at the end creates a new (sub)group",
      "逗号分隔": "comma-separated",
      "重命名/移动": "Rename / move",
      "（未分组）": "(ungrouped)",
      "（跳过 ": " (skipped ",
      "（跳过重复 ": " (skipped duplicates ",
      "＋ 新建分组": "＋ New group",
      "＋ 新建子分组（在「": "＋ New subgroup (under \"",
        "it.export.label.2": "Export prompts",
        "it.panel.title.2": "Prompt Snippets",
        "it.export.label": "Export prompts",
        "it.open.title": "Prompt Snippets: library / session extraction / queue jump",
        "it.open.label": "Prompt Snippets",
        "it.panel.title": "Prompt Snippets",
        "it.panel.label": "Prompt Snippets",
        "it.aiti-prompts-panel.label": "Prompt snippet library",
        "it.aiti-prompts-save.label": "Save prompt",
        "it.aiti-prompts-export.label": "Export prompts",
        "ext.displayName": "Prompt Snippets",
        "feat.aiti-prompts-panel": "Prompt snippet library",
        "feat.aiti-prompts-save": "Save prompt",
        "feat.aiti-prompts-export": "Export prompts",
        "pp.app.label": "Prompt",
        "pp.app.title": "Prompt Snippets: library / session extraction / one-click queue jump",
        "pp.export.label": "Export prompts",
        "pp.export.title": "Prompt Snippets: export this session's prompts (md/json)",
        "pp.library.label": "Prompt library",
        "pp.title": "Prompt Snippets",
        "exportPrompts.title": "Export prompts",
        "exportPrompts.dateFrom": "From",
        "exportPrompts.dateTo": "To",
        "exportPrompts.selectAll": "Select all",
        "exportPrompts.selectInvert": "Invert",
        "exportPrompts.loading": "Loading…",
        "exportPrompts.empty": "Nothing to export",
        "exportPrompts.perPage": "Per page",
        "exportPrompts.selected": "{count} selected",
        "exportPrompts.button": "Export {count}",
        "exportPrompts.busy": "Exporting…",
        "exportPrompts.done": "Exported {count} items",
        "exportPrompts.noneSelected": "Select items to export first",
        "exportPrompts.close": "Close",
      },
      "zh-CN": {
      "编辑 prompt": "编辑 prompt",
      "收藏 prompt": "收藏 prompt",
      "新建 prompt": "新建 prompt",
      "来自会话消息 · 可编辑后保存": "来自会话消息 · 可编辑后保存",
      "名称": "名称",
      "内容": "内容",
      "分组": "分组",
      "标签": "标签",
      "已保存": "已保存",
      "取消": "取消",
      "从其他会话导入": "从其他会话导入",
      "从其他会话导入…": "从其他会话导入…",
      "加载中…": "加载中…",
      "（无匹配会话）": "（无匹配会话）",
      "导入 JSON": "导入 JSON",
      "合并（去重追加）": "合并（去重追加）",
      "替换（清空现有）": "替换（清空现有）",
      "插队": "插队",
      "排队": "排队",
      "子组": "子组",
      "收藏库": "收藏库",
      "会话提取": "会话提取",
      "新建": "新建",
      "（暂无收藏——点「＋ 新建」、输入框「📌 收藏输入」，或「会话提取」）": "（暂无收藏——点「＋ 新建」、输入框「📌 收藏输入」，或「会话提取」）",
      "勾选若干条 → 收藏": "勾选若干条 → 收藏",
      "（点击「从其他会话导入…」选择会话）": "（点击「从其他会话导入…」选择会话）",
      "（该会话无 user 消息）": "（该会话无 user 消息）",
      "编辑分组": "编辑分组",
      "父分组": "父分组",
      "（顶层）": "（顶层）",
      "导出": "导出",
      "feat.aiti-prompts-panel": "aiti-prompts 收藏库面板",
      "feat.aiti-prompts-save": "aiti-prompts 收藏 prompt",
      "feat.aiti-prompts-export": "aiti-prompts 导出 Prompts",
      "pp.app.label": "提示词",
      "收藏": "收藏",
      "share.sink.prompt": "收藏为 Prompt",
      "share.sink.prompt.saved": "已收藏为 Prompt：",
      "share.sink.prompt.open": "打开 Prompt 收藏",
      "share.sink.prompt.empty": "内容为空",
      "share.sink.prompt.failed": "保存失败",
      "粘贴「📤 导出」的 JSON（结构 { groups, prompts }）；按 id 去重合并，重复的跳过": "粘贴「📤 导出」的 JSON（结构 { groups, prompts }）；按 id 去重合并，重复的跳过",
      " · 运行中": " · 运行中",
      " 分组": " 分组",
      " 条": " 条",
      " 条 user 消息": " 条 user 消息",
      " 条 · ": " 条 · ",
      " 条重复/空）": " 条重复/空）",
      "JSON 解析失败，请检查格式": "JSON 解析失败，请检查格式",
      "aiti-prompts：收藏库 / 会话提取 / 一键插队排队": "aiti-prompts：收藏库 / 会话提取 / 一键插队排队",
      "prompt 内容": "prompt 内容",
      "」下）": "」下）",
      "」及其子分组？组内 prompt 将移入未分组": "」及其子分组？组内 prompt 将移入未分组",
      "」（默认每天9点，到 ⏰任务 页修改并批准）": "」（默认每天9点，到 ⏰任务 页修改并批准）",
      "不参与智能提示": "不参与智能提示",
      "会话": "会话",
      "作为 aiti-ai-input 智能提示（输入联想/补全）的来源；关掉后输入时不再提示此 prompt": "作为 aiti-ai-input 智能提示（输入联想/补全）的来源；关掉后输入时不再提示此 prompt",
      "保存": "保存",
      "保存失败": "保存失败",
      "共 ": "共 ",
      "关闭": "关闭",
      "内容不是对象": "内容不是对象",
      "内容不能为空": "内容不能为空",
      "分组名（回车确认）": "分组名（回车确认）",
      "创建失败：": "创建失败：",
      "删除": "删除",
      "删除 prompt「": "删除 prompt「",
      "删除分组": "删除分组",
      "删除分组「": "删除分组「",
      "刷新": "刷新",
      "参与智能提示（aiti-ai-input 联想/补全）": "参与智能提示（aiti-ai-input 联想/补全）",
      "发送通道不可用：": "发送通道不可用：",
      "发送（followUp 排队：agent 全部收尾后投递）": "发送（followUp 排队：agent 全部收尾后投递）",
      "发送（steer 插队：agent 忙时优先应答）": "发送（steer 插队：agent 忙时优先应答）",
      "在此分组下新建子分组": "在此分组下新建子分组",
      "在此分组新建收藏（分组已预选）": "在此分组新建收藏（分组已预选）",
      "复制": "复制",
      "复制失败": "复制失败",
      "子": "子",
      "定时执行：创建调度计划（预填本条 prompt）": "定时执行：创建调度计划（预填本条 prompt）",
      "导入": "导入",
      "导入 JSON（合并或替换）": "导入 JSON（合并或替换）",
      "导入中…": "导入中…",
      "导入失败": "导入失败",
      "导入完成：分组 +": "导入完成：分组 +",
      "导出全部为 JSON（备份/迁移）": "导出全部为 JSON（备份/迁移）",
      "导出失败": "导出失败",
      "已创建待确认计划「": "已创建待确认计划「",
      "已发送（followUp 排队）": "已发送（followUp 排队）",
      "已发送（steer 插队）": "已发送（steer 插队）",
      "已复制": "已复制",
      "已导出 JSON（在导入弹窗粘贴即可恢复）": "已导出 JSON（在导入弹窗粘贴即可恢复）",
      "已收藏 ": "已收藏 ",
      "当前会话": "当前会话",
      "手动": "手动",
      "把这条用户输入收藏到 prompt 库（标题取第一行，内容完整）": "把这条用户输入收藏到 prompt 库（标题取第一行，内容完整）",
      "提取失败": "提取失败",
      "搜索 prompt…": "搜索 prompt…",
      "搜索会话（名称/首条消息）…": "搜索会话（名称/首条消息）…",
      "收藏输入": "收藏输入",
      "收藏选中 ": "收藏选中 ",
      "新建分组": "新建分组",
      "新建分组失败": "新建分组失败",
      "新建收藏": "新建收藏",
      "新建收藏（未分组）": "新建收藏（未分组）",
      "新建顶层分组": "新建顶层分组",
      "替换模式将清空现有全部 prompt 与分组，确定？": "替换模式将清空现有全部 prompt 与分组，确定？",
      "未分组": "未分组",
      "未分组 prompt 展开/收起": "未分组 prompt 展开/收起",
      "未在会话中打开——请选择其他会话": "未在会话中打开——请选择其他会话",
      "未知错误": "未知错误",
      "正在加载当前会话…": "正在加载当前会话…",
      "清空当前会话消息视图": "清空当前会话消息视图",
      "点击加载该会话的 user 消息": "点击加载该会话的 user 消息",
      "点击发送（⏳ 排队，等同「⏳ 排队」按钮）": "点击发送（⏳ 排队，等同「⏳ 排队」按钮）",
      "留空 = 内容首行": "留空 = 内容首行",
      "确认": "确认",
      "编辑": "编辑",
      "缺少 groups/prompts 数组——请粘贴「📤 导出」的 JSON": "缺少 groups/prompts 数组——请粘贴「📤 导出」的 JSON",
      "网络错误": "网络错误",
      "请输入分组名": "请输入分组名",
      "读取会话失败": "读取会话失败",
      "选择分组；行尾 ＋ 可新建（子）分组": "选择分组；行尾 ＋ 可新建（子）分组",
      "逗号分隔": "逗号分隔",
      "重命名/移动": "重命名/移动",
      "（未分组）": "（未分组）",
      "（跳过 ": "（跳过 ",
      "（跳过重复 ": "（跳过重复 ",
      "＋ 新建分组": "＋ 新建分组",
      "＋ 新建子分组（在「": "＋ 新建子分组（在「",
        "it.export.label.2": "导出 Prompts",
        "it.panel.title.2": "提示词收藏",
        "it.export.label": "导出 Prompts",
        "it.open.title": "aiti-prompts：收藏库 / 会话提取 / 一键插队排队",
        "it.open.label": "Prompt 收藏库",
        "it.panel.title": "收藏库",
        "it.panel.label": "收藏库",
        "it.aiti-prompts-panel.label": "aiti-prompts 收藏库",
        "it.aiti-prompts-save.label": "aiti-prompts 保存 prompt",
        "it.aiti-prompts-export.label": "aiti-prompts 导出 Prompts",
        "ext.displayName": "Prompt 片段收藏库",
        "pp.app.title": "aiti-prompts：收藏库 / 会话提取 / 一键插队排队",
        "pp.export.label": "导出 Prompts",
        "pp.export.title": "aiti-prompts：导出本会话 Prompts（md/json）",
        "pp.library.label": "收藏库",
        "pp.title": "提示词收藏",
        "exportPrompts.title": "导出 Prompts",
        "exportPrompts.dateFrom": "开始",
        "exportPrompts.dateTo": "结束",
        "exportPrompts.selectAll": "全选本页",
        "exportPrompts.selectInvert": "反选本页",
        "exportPrompts.loading": "加载中…",
        "exportPrompts.empty": "没有可导出的内容",
        "exportPrompts.perPage": "每页",
        "exportPrompts.selected": "已选 {count} 条",
        "exportPrompts.button": "导出 {count} 条",
        "exportPrompts.busy": "导出中…",
        "exportPrompts.done": "已导出 {count} 条",
        "exportPrompts.noneSelected": "请先选择要导出的条目",
        "exportPrompts.close": "关闭",
      },
      "zh-TW": {
        "pp.title": "提示詞收藏",
        "exportPrompts.title": "匯出 Prompts",
        "exportPrompts.dateFrom": "開始",
        "exportPrompts.dateTo": "結束",
        "exportPrompts.selectAll": "全選本頁",
        "exportPrompts.selectInvert": "反選本頁",
        "exportPrompts.loading": "載入中…",
        "exportPrompts.empty": "沒有可匯出的內容",
        "exportPrompts.perPage": "每頁",
        "exportPrompts.selected": "已選 {count} 條",
        "exportPrompts.button": "匯出 {count} 條",
        "exportPrompts.busy": "匯出中…",
        "exportPrompts.done": "已匯出 {count} 條",
        "exportPrompts.noneSelected": "請先選擇要匯出的條目",
        "exportPrompts.close": "關閉",
      },
    },
  },

  server: {
    startup(ctx) {
      store = createStore(ctx.configDir);
      console.log("[aiti-prompts] 就绪 · configDir=" + ctx.configDir);
    },
    shutdown() {
      store = null;
    },

    async api(req, ctx) {
      const p = ctx.path || [];
      if (!store) return json({ ok: false, error: "扩展未初始化" }, 500);
      if (req.method === "OPTIONS") return new Response(null, { status: 204 });

      // ---------- 收藏库 ----------
      // GET /prompts → { prompts, groups }（含分组树）
      if (p[0] === "prompts" && p.length === 1 && req.method === "GET") {
        return json({ ok: true, prompts: store.list(), groups: store.listGroups() });
      }
      // GET /prompts/suggest?q=<前缀>&limit=n → 输入联想静态 provider（契约：供 ai-input 聚合；排序：匹配度 > 使用频次 > 最近使用 > 名称）
      if (p[0] === "prompts" && p[1] === "suggest" && p.length === 2 && req.method === "GET") {
        return json({ ok: true, q: ctx.searchParams.get("q") || "", results: promptSuggest(store, ctx.searchParams.get("q") || "", parseInt(String(ctx.searchParams.get("limit") || "6"), 10)) });
      }
      // POST /prompts
      if (p[0] === "prompts" && p.length === 1 && req.method === "POST") {
        const body = await req.json().catch(() => null);
        if (!body || !body.text) return json({ ok: false, error: "缺少 text" }, 400);
        const text = String(body.text).trim();
        if (!text) return json({ ok: false, error: "text 不能为空" }, 400);
        return json({ ok: true, prompt: store.create({
          name: body.name !== undefined ? String(body.name) : firstLine(text),
          text,
          groupId: body.groupId ? String(body.groupId) : null,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          // suggest 缺省按 source 判定（store：manual/input 开 / session 关）；显式传才覆盖
          suggest: body.suggest === undefined ? undefined : (body.suggest === true || body.suggest === "true"),
          quiet: body.quiet === undefined ? undefined : (body.quiet === true || body.quiet === "true"),
          source: body.source || "manual",
          meta: body.meta && typeof body.meta === "object" ? body.meta : undefined,
        }) }, 201);
      }
      // POST /prompts/{id}/touch（记使用——客户端发送成功后调，不参与发送本身）
      if (p[0] === "prompts" && p.length === 3 && p[1] === "touch" && req.method === "POST") {
        store.touchUse(p[2]);
        return json({ ok: true });
      }
      // PUT/DELETE /prompts/{id}
      if (p[0] === "prompts" && p.length === 2 && req.method === "PUT") {
        const body = await req.json().catch(() => null);
        if (!body) return json({ ok: false, error: "bad body" }, 400);
        const updated = store.update(p[1], {
          name: body.name !== undefined ? String(body.name) : undefined,
          text: body.text !== undefined ? String(body.text) : undefined,
          groupId: body.groupId !== undefined ? (body.groupId ? String(body.groupId) : null) : undefined,
          tags: body.tags !== undefined ? body.tags.map(String) : undefined,
          suggest: body.suggest !== undefined ? body.suggest === true || body.suggest === "true" : undefined,
          quiet: body.quiet !== undefined ? (body.quiet === true || body.quiet === "true") : undefined,
        });
        if (!updated) return json({ ok: false, error: "unknown prompt" }, 404);
        return json({ ok: true, prompt: updated });
      }
      if (p[0] === "prompts" && p.length === 2 && req.method === "DELETE") {
        return json({ ok: store.remove(p[1]) });
      }

      // ---------- 分组管理 ----------
      // POST /groups { name, parentId? }
      if (p[0] === "groups" && p.length === 1 && req.method === "POST") {
        const body = await req.json().catch(() => null);
        if (!body || !body.name) return json({ ok: false, error: "缺少 name" }, 400);
        return json({ ok: true, group: store.createGroup(String(body.name), body.parentId ? String(body.parentId) : null) }, 201);
      }
      // PUT /groups/{id} { name?, parentId? }
      if (p[0] === "groups" && p.length === 2 && req.method === "PUT") {
        const body = await req.json().catch(() => null);
        if (!body) return json({ ok: false, error: "bad body" }, 400);
        const updated = store.updateGroup(p[1], {
          name: body.name !== undefined ? String(body.name) : undefined,
          parentId: body.parentId !== undefined ? (body.parentId ? String(body.parentId) : null) : undefined,
        });
        if (!updated) return json({ ok: false, error: "unknown group" }, 404);
        return json({ ok: true, group: updated });
      }
      // DELETE /groups/{id}（级联删子孙，prompt 移入未分组）
      if (p[0] === "groups" && p.length === 2 && req.method === "DELETE") {
        return json({ ok: store.removeGroup(p[1]) });
      }

      // ---------- 会话提取 ----------
      // GET /sessions → 会话列表（含 running 标记）
      if (p[0] === "sessions" && p.length === 1 && req.method === "GET") {
        const sessions = await ctx.core.listSessions();
        const running = new Set(await ctx.core.getRunningSessionIds());
        return json({ ok: true, sessions: sessions.map((s) => ({ ...s, running: running.has(s.id) })) });
      }
      // GET /sessions/{id}/messages → 仅 user 消息 { entryId, text, ts, preview }
      if (p[0] === "sessions" && p.length === 3 && p[2] === "messages" && req.method === "GET") {
        const sessionCtx = await ctx.core.readSession(p[1]);
        if (!sessionCtx) return json({ ok: false, error: "unknown session" }, 404);
        const out: Array<{ entryId: string; text: string; ts?: number; preview: string }> = [];
        const messages = sessionCtx.messages as Array<{ role?: string; content?: unknown; timestamp?: number }>;
        const entryIds = sessionCtx.entryIds || [];
        messages.forEach((m, i) => {
          if (m.role !== "user") return;
          const text = textOf(m).trim();
          if (!text) return;
          out.push({
            entryId: entryIds[i] ?? "",
            text,
            ts: typeof m.timestamp === "number" ? m.timestamp : undefined,
            preview: firstLine(text),
          });
        });
        return json({ ok: true, messages: out });
      }
      // POST /extract { sessionId, entryIds: string[] } → 逐条入库（去重：同文本同组不重复存）
      if (p[0] === "extract" && p.length === 1 && req.method === "POST") {
        const body = await req.json().catch(() => null);
        if (!body || !body.sessionId || !Array.isArray(body.entryIds)) return json({ ok: false, error: "需要 sessionId + entryIds 数组" }, 400);
        const sessionCtx = await ctx.core.readSession(String(body.sessionId));
        if (!sessionCtx) return json({ ok: false, error: "unknown session" }, 404);
        const groupId = body.groupId ? String(body.groupId) : null;
        const messages = sessionCtx.messages as Array<{ role?: string; content?: unknown }>;
        const entryIds = sessionCtx.entryIds || [];
        const byEntry = new Map<string, string>();
        messages.forEach((m, i) => {
          if (m.role !== "user") return;
          const text = textOf(m).trim();
          if (text) byEntry.set(entryIds[i] ?? "", text);
        });
        // 去重：同文本同组不重复存（名字不同也算重复——内容为准）
        const existing = new Set(store.list().filter((p) => (p.groupId || null) === groupId).map((p) => p.text.trim()));
        const added: unknown[] = [];
        let skipped = 0;
        for (const entryId of body.entryIds.map(String)) {
          const text = byEntry.get(entryId);
          if (!text) { skipped++; continue; }
          if (existing.has(text)) { skipped++; continue; }
          existing.add(text);
          added.push(store.create({ name: firstLine(text), text, groupId, source: "session", meta: { sessionId: String(body.sessionId), entryId } }));
        }
        return json({ ok: true, added, skipped });
      }

      // ---------- 导入导出 ----------
      // POST /import { data: { groups?, prompts? }, mode?: "merge"|"replace" }
      if (p[0] === "import" && p.length === 1 && req.method === "POST") {
        const body = await req.json().catch(() => null);
        if (!body || !body.data) return json({ ok: false, error: "缺少 data" }, 400);
        const mode = body.mode === "replace" ? "replace" : "merge";
        const result = store.importData(body.data, mode);
        return json({ ok: true, ...result });
      }

      // ---------- 诊断 ----------
      // GET /diag
      if (p[0] === "diag") {
        const all = store.list();
        return json({ ok: true, promptCount: all.length, groupCount: store.listGroups().length, configDir: ctx.configDir });
      }

      return json({ ok: false, error: "not found: " + p.join("/") }, 404);
    },
  },
};
