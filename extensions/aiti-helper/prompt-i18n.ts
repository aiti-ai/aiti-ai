/**
 * aiti-helper · wrapper prompt i18n
 *
 * Every helper invocation is one prompt assembled around the user's request:
 *   system (persona + interaction rules) → [invocation context] → [help-point manual]
 *   → --- [user request] → [fill-back workflow]
 * This module owns the wording of that wrapper. Text owned elsewhere keeps its own
 * language: the user request comes from the calling extension, the manual comes from
 * SKILL.md (or its English sibling, SKILL.en.md).
 *
 * Language source, first hit wins:
 *   1. `body.lang` — explicit override (scripts / callers that already know the locale)
 *   2. `pi-locale` cookie — written by the host layout probe; browser calls always carry it
 *   3. `accept-language` header — first tag
 *   4. "zh-CN" — historical default, kept so cookie-less callers (curl, older clients) behave as before
 * Locale → language: `zh*` → zh, any other well-formed tag → en.
 */
export type HelperLang = "zh" | "en";

function safeDecode(v: string): string {
  try { return decodeURIComponent(v); } catch { return v; }
}

/** `zh*` → zh, any other well-formed BCP-47 tag → en, junk → null. */
export function normalizeHelperLang(value: unknown): HelperLang | null {
  const s = String(value ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith("zh")) return "zh";
  return /^[a-z]{2}(-[a-z0-9]{2,8})*$/.test(s) ? "en" : null;
}

/** Resolve the prompt language for this request (see the header for the precedence). */
export function resolveHelperLang(req: Request, body?: { lang?: unknown }): HelperLang {
  const explicit = normalizeHelperLang(body?.lang);
  if (explicit) return explicit;
  const cookie = req.headers.get("cookie") || "";
  const m = /(?:^|;\s*)pi-locale=([^;]+)/.exec(cookie);
  const fromCookie = m ? normalizeHelperLang(safeDecode(m[1])) : null;
  if (fromCookie) return fromCookie;
  const accept = req.headers.get("accept-language") || "";
  const first = accept.split(",")[0]?.split(";")[0];
  return normalizeHelperLang(first) ?? "zh";
}

/** `SKILL.md` → sibling `SKILL.en.md` (the English manual; callers check existence). */
export function enSkillPath(skillPath: string): string {
  return skillPath.replace(/SKILL\.md$/, "SKILL.en.md");
}

export interface PromptStrings {
  /** Extension init failure (before any prompt is built). */
  errNotInit: string;
  /** Persona paragraph; `body.system` overrides persona + interaction rules together. */
  intro: string;
  /** aiti_user_* interaction rules (appended to the persona). */
  interaction: string;
  ctxHeader: string;
  sourceSessionId: string;
  sourceSessionName: string;
  cwd: string;
  sentFrom: string;
  aiMainWindow: string;
  sourceModel: string;
  streaming: string;
  triggered: string;
  prevTurnsHeader: string;
  turn: (n: number) => string;
  userSaid: string;
  aiSaid: string;
  helperHeader: string;
  helperPoint: string;
  helperFile: string;
  helperRead: string;
  /** Extra sentence when the English UI is served the Chinese manual. */
  helperManualZhNote: string;
  userRequestHeader: string;
  errNoMessage: string;
  errNoFollowupArgs: string;
  errNoCwd: string;
  errInvokeFailed: string;
  errSessionGone: string;
  errFollowupFailed: (detail: string) => string;
  /** Field-list separator used in the fill-back workflow hint. */
  fieldSeparator: string;
  /** Full `[fill-back workflow]` block, given the dialog's field names. */
  fillGuide: (fieldNames: string) => string;
  /** Grace-expired turn (no output) shown in the result pane. */
  noResult: string;
  /** `/result` snapshot for a session this extension never started. */
  notHelperSession: string;
}

const ZH: PromptStrings = {
  errNotInit: "扩展未初始化",
  intro:
    "你是 pi-web 扩展的 AI 助手。根据用户要求完成任务，可以读写文件、执行命令、调用工具。如果上下文给了来源会话 ID，你可以用工具读取该会话的历史消息来理解当前对话内容。",
  interaction:
    "\n\n[与用户交互] 你可以用 aiti_user_* 工具与用户交互：aiti_user_choose（给候选项让用户选）、aiti_user_input（请用户输入文本）、aiti_user_confirm（向用户确认是/否）、aiti_user_pick_element（请用户点选页面元素）、aiti_user_notify（非阻塞通知）。当用户请求信息不足（如只说『列出所有 session 让我选择』却没给具体条件/范围）、需要在候选项中做选择、或需要用户确认时，主动调用这些工具向用户继续收集信息，而不是猜测或直接放弃——先读出候选列表（如 session 列表），再用 aiti_user_choose 把选项列给用户选。",
  ctxHeader: "[发起上下文]",
  sourceSessionId: "来源会话 ID: ",
  sourceSessionName: "来源会话名: ",
  cwd: "工作目录: ",
  sentFrom: "发自: ",
  aiMainWindow: "（AI 主窗口）",
  sourceModel: "来源模型: ",
  streaming: "来源会话状态: 正在运行中（streaming）",
  triggered: "触发场景: ",
  prevTurnsHeader: "[之前的对话历史]（用户对结果不满意时追加要求，请延续这些要求调整你的输出）",
  turn: (n) => "第" + n + "轮",
  userSaid: "用户要求：",
  aiSaid: "AI 回复：",
  helperHeader: "[帮助点手册]",
  helperPoint: "本次帮助点：",
  helperFile: "手册文件：",
  helperRead:
    "请先用 read 工具完整阅读该手册文件，严格按其中定义的任务、输出格式、落地动作完成用户请求（若手册要求先调用某个 API 读取数据，务必照做）。",
  helperManualZhNote: "",
  userRequestHeader: "[用户请求]",
  errNoMessage: "需要 message",
  errNoFollowupArgs: "需要 sessionId + message",
  errInvokeFailed: "调用失败（详见服务器日志）",
  errNoCwd:
    "无法确定工作目录：当前页面没有活跃会话，且默认工作目录（/api/default-cwd）也获取失败。请先打开一个会话或工作目录后重试。",
  errSessionGone: "原会话已被清理，无法继续追问（请重新生成）",
  errFollowupFailed: (detail) => "续原会话失败：" + detail,
  fieldSeparator: "、",
  fillGuide: (fieldNames) =>
    "\n\n[回填工作流——把 AI 结果直接操作到扩展弹窗表单]\n" +
    "目标：你的结果要直接落在用户打开的弹窗表单里（不是只给 JSON 让用户自己贴），用户肉眼可见、可再改。\n" +
    "步骤：\n" +
    "1. 先调工具 self_ui 扫描当前打开的弹窗，拿到弹窗标题与字段清单（label/selector/type/当前值）——确认弹窗确实开着、字段名与你将输出的一致。注意：self_ui 缺省目标是 AI 主窗口 xxx/ai；若目标弹窗在宿主页/其它页面（不在 AI 主窗口），先用 aiti_bridge_status 或 aiti_page_snapshot 找到宿主页的 pageId 并传给 self_ui 的 pageId 参数。\n" +
    "2. 按用户要求确定各字段的值" + (fieldNames ? "（本弹窗字段：" + fieldNames + "）" : "") + "。\n" +
    "3. 调工具 form_fill 把值填入弹窗表单：fields 传 [{selector 或 label, value}]（能用 label 就用 self_ui 返回的 label，selector 更准就用 selector）；一次填完或分多次都行。\n" +
    "4. 返回里的 filled 表示填成功几个字段；若 missed>0，说明有字段没定位到，再 self_ui 确认实际字段名/选择器后重试。\n" +
    "5. 需要提交时调 form_fill 的 button 参数（如『保存』『确定』）点击，或 page_exec 点按钮。\n" +
    "6. 完成后用 self_ui 或 page_exec 抽查确认值已填入（可选，确保填上了）。\n" +
    "输出格式（务必遵守）：无论工具是否成功，最后一行输出 JSON：{ \"filled\": {\"字段名\": \"实际填入的值\"}, \"note\": \"一两句过程说明（中文）\" }。filled 是真正写入弹窗的字段名→值；若工具链不可用未填入，filled 传空对象 {} 并在 note 说明，让前端用本地回填兜底。不要输出 JSON 代码块之外的无关文本。",
  noResult: "本轮未产生结果（模型报错或中止）——请重试",
  notHelperSession: "该会话不是 aiti-helper 发起，或已被回收",
};

const EN: PromptStrings = {
  errNotInit: "Extension is not initialized",
  intro:
    "You are the AI assistant for pi-web extensions. Carry out the user's request; you can read and write files, run commands and call tools. If the context provides a source session ID, you may read that session's history with tools to understand the current conversation. Reply in English (the user's UI language).",
  interaction:
    "\n\n[Talking to the user] You can talk to the user with the aiti_user_* tools: aiti_user_choose (offer options to pick from), aiti_user_input (ask for text), aiti_user_confirm (yes/no confirmation), aiti_user_pick_element (ask the user to pick a page element), aiti_user_notify (non-blocking notification). When the request is underspecified (e.g. \"list all sessions so I can choose\" with no criteria or scope), when the user must choose between candidates, or when you need a confirmation, call these tools to collect the missing information instead of guessing or giving up — first read the candidate list (e.g. the session list), then present it with aiti_user_choose.",
  ctxHeader: "[Invocation context]",
  sourceSessionId: "Source session ID: ",
  sourceSessionName: "Source session name: ",
  cwd: "Working directory: ",
  sentFrom: "Sent from: ",
  aiMainWindow: " (AI main window)",
  sourceModel: "Source model: ",
  streaming: "Source session state: running (streaming)",
  triggered: "Triggered by: ",
  prevTurnsHeader:
    "[Earlier turns] (the user is following up because the result was not good enough — keep honoring these requirements and adjust your output)",
  turn: (n) => "Turn " + n,
  userSaid: "User request: ",
  aiSaid: "AI reply: ",
  helperHeader: "[Help-point manual]",
  helperPoint: "Help point: ",
  helperFile: "Manual file: ",
  helperRead:
    "First read that manual file in full with the read tool, then follow the task, output format and landing action it defines (if it tells you to call some API first to read data, do so).",
  helperManualZhNote:
    " The manual is written in Chinese — read and follow it, but talk to the user in English.",
  userRequestHeader: "[User request]",
  errNoMessage: "message is required",
  errNoFollowupArgs: "sessionId + message are required",
  errInvokeFailed: "invoke failed (see the server log)",
  errNoCwd:
    "Cannot resolve a working directory: the current page has no active session and the default working directory (/api/default-cwd) could not be fetched either. Open a session or a working directory and try again.",
  errSessionGone: "The original session has been cleaned up, so it cannot be continued (please regenerate)",
  errFollowupFailed: (detail) => "Failed to continue the original session: " + detail,
  fieldSeparator: ", ",
  fillGuide: (fieldNames) =>
    "\n\n[Fill-back workflow — write your result straight into the extension dialog form]\n" +
    "Goal: your result must land in the dialog form the user has open (not just JSON for the user to paste), visible and still editable by them.\n" +
    "Steps:\n" +
    "1. Call the self_ui tool to scan the open dialog and get its title plus the field list (label/selector/type/current value) — confirm the dialog is really open and the field names match what you are about to output. Note: self_ui targets the AI main window xxx/ai by default; if the target dialog lives in the host page or another page (not the AI main window), locate the host page's pageId with aiti_bridge_status or aiti_page_snapshot and pass it to self_ui's pageId parameter.\n" +
    "2. Work out each field's value from the user's request" + (fieldNames ? " (fields in this dialog: " + fieldNames + ")" : "") + ".\n" +
    "3. Call the form_fill tool to write the values into the dialog form: pass fields as [{selector or label, value}] (prefer the label returned by self_ui; use selector when it is more precise). One call or several both work.\n" +
    "4. `filled` in the response is the number of fields filled; if missed>0, some fields were not located — re-check the real field names/selectors with self_ui and retry.\n" +
    "5. To submit, use form_fill's button parameter (e.g. \"Save\" / \"OK\") or click the button with page_exec.\n" +
    "6. Optionally verify with self_ui or page_exec that the values are in place.\n" +
    "Output format (mandatory): whether or not the tools worked, end with a JSON line: { \"filled\": {\"<field name>\": \"<value actually written>\"}, \"note\": \"one or two sentences on what happened\" }. `filled` maps the field names you really wrote to their values; if the tool chain is unavailable and nothing was filled, pass {} and say so in `note` so the frontend can fall back to a local fill-back. Do not print unrelated text outside that JSON block.",
  noResult: "This turn produced no result (the model errored or was aborted) — please retry",
  notHelperSession: "This session was not started by aiti-helper, or it has already been cleaned up",
};

/** Prompt strings for a resolved language. */
export function promptStrings(lang: HelperLang): PromptStrings {
  return lang === "en" ? EN : ZH;
}