/**
 * aiti-ai-schedule · pi-web 常驻调度器
 *
 * 方案：docs/aiti-ai-schedule-真正方案.md（计划管理 + cron 调度 + AI 执行引擎 + AI 自建计划工具 + 管理 UI）
 * 结构：index.ts（入口装配）+ sched/{cron,store,engine}.ts（内核）+ client/*.mjs（管理页）
 *
 * 扩展注册机制（§2.5）：扩展 export default 加顶层 schedules: [{id, name, intervalSec, enabled, run(ctx)}]，
 *   本扩展启动时经 globalThis.__piWebExt.all() 聚合进调度内核，到点执行——各扩展不再自造 setInterval。
 *
 * 门控（§4.1，防 dev/prod 双触发）：
 *   - AITI_AI_SCHEDULE_ENABLED env：**未设 = 不自动触发**（宁可手动开）；UI/API 照常可看可管
 *   - configDir/aiti-ai-schedule.json { enabled }：运行时暂停开关（默认 on）
 *   - AITI_AI_SCHEDULE_DATA_DIR：覆盖存储目录；AITI_AI_SCHEDULE_API_ORIGIN：一次性会话自调地址
 *
 * 首个接入方：aiti-configs（崩溃哨兵 / 滞留提醒 / 兜底 commit 三任务）
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute as pathIsAbsolute, join as pathJoin } from "node:path";
import { Engine } from "./sched/engine.ts";
import { parseSchedules, nextRunAt } from "./sched/cron.ts";
import { makeOutbound, resolveCcConfig, CC_TIMEOUT_MS, type CcConfig } from "./sched/outbound.ts";
import { TriggerManager } from "./sched/trigger.ts";
import { MEMORY_MAX } from "./sched/context.ts";
import { handleSelfGet, handleSelfPost, logPlanEdit, planSnapshot } from "./sched/self-manage.ts";
import type { Plan, PlanImageAttachment, PlanFileAttachment, PlanTrigger } from "./sched/store.ts";

// ---- 进程内接线（startup 时由 ctx 填充）----

let g = globalThis as Record<string, any>;
g.__aitiAiScheduleInvokeAI = g.__aitiAiScheduleInvokeAI || null; // ctx.invokeAI

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

let engine: Engine | null = null;
let triggers: TriggerManager | null = null;

function emit(type: string, payload: any) {
  // 帧上总线唯一通道（sched:* 前缀；2026-09-09 拍板：自建 SSE 双轨已删，订阅端 topics 唯一、禁止任何兜底）。
  try { (globalThis as any).__piPageEvents?.publish("sched:" + type, payload ?? {}); } catch {}
}

function resolveDataDir(ctxDataDir: string): string {
  // Docker 标准化（B1）：无 ctx/AITI_AI_SCHEDULE_DATA_DIR 时优先 PI_WEB_DATA_DIR（数据根 …/web/data）
  return process.env.AITI_AI_SCHEDULE_DATA_DIR || ctxDataDir ||
    (process.env.PI_WEB_DATA_DIR ? pathJoin(process.env.PI_WEB_DATA_DIR, "aiti-ai-schedule", "config") : "") ||
    (homedir() + "/.pi/web/data/aiti-ai-schedule/config");
}

// ---- schedule_task 工具描述（方案 §6：让 AI 自己建计划）----

const SCHEDULE_TASK_DESC = `定时任务管理：创建/查询/修改/启停/删除/立即执行「到点自动运行」的计划。

创建计划时：
- schedule 写法（三选一）：
  · cron 表达式："0 9 * * *"（分 时 日 月 周，5 段；也可 6 段带秒）——每天9点、每小时0分等固定时刻用这个
  · 间隔："30m" / "2h" / "90s"（数字+单位 s/m/h/d）——每隔多久跑一次用这个
  · 一次性："+30m" / "+2h"（相对现在）或 {type:"once", at:"2026-09-01T09:00:00"}——只跑一次用这个
- 多调度（可选，数组）：一个任务可有多个不同时点，如工作日/非工作日不同 cron → schedule 传数组 ["0 9 * * 1-5", "0 10 * * 0,6"]，任一时点到达都会执行
- prompt 写「目标 + 验收标准」：给未来的 AI 看的完整指令，包含要做什么、输出到哪里、怎样算完成。不要写"如上所述"之类依赖上下文的话。
- mode 选型：纯问答/汇总报告类（不需要读写文件）→ "invokeAI"；需要读文件/跑命令/写日报文件 → "auto"；明确要注入用户现有会话 → "session"
- 结果送达（可选）：ccProject+ccSessionKey 推送到 cc-connect 的指定 IM 会话；mailTo 发邮件（经 aiti-mail，多邮箱逗号分隔）；sendOn 控制送达条件（缺省 all=成功失败都发）。用户说「结果发我钉钉/发我邮箱」时用这些参数。
- memory（可选）：跨运行仍成立的事实/口径/数据源/踩坑（≤8KB，每次执行自动注入）；selfEvolve（默认 true）：允许任务运行中优化自己的 prompt/memory（不能改启停/审批/送达/调度）。
- 你（agent）创建的计划默认 autoApprove=false，需用户在管理页批准后才生效——创建后告知用户去 ⏰任务 页批准。`;

export default {
  id: "aiti-ai-schedule",
  name: "AI 自调度（计划管理）",
  icon: "icon.svg",
  client: "dist/aiti-ai-schedule.mjs",
  // App-center / launcher search vocabulary (self-declared; retires the legacy APP_OVERRIDES row).
  // "task(s)" matters: the sidebar dock block is literally named Tasks (sb.tasks) — searching
  // "task" must land here. English + Chinese synonyms both included (hay matches either locale).
  category: "auto",
  keywords: ["schedule", "task", "tasks", "cron", "timer", "job", "定时", "任务", "计划", "调度"],

  ai: {
    manage: true,
    intro: "AI 能帮我创建/管理定时任务（schedule_task 工具），也能查运行历史和排障",
    skills: "skills",
  },

  // 功能管理：AI 工具整组开关（默认关；helper 帮助点按需开 或 扩展管理器开）
  features: [
    { id: "agentTools.enabled", type: "boolean", label: "AI 工具（调度）", group: "AI", default: false,
      description: "会话内注入 schedule_task 工具（默认关；需要时经 aiti-helper 帮助点（🤖）临时启用，或扩展管理器开启）" },
  ],

  ui: {
    clientImmediately: false, // [懒加载 v2] M1 已同步生产，懒化重启用
    toolbar: [{ id: "aiti-ai-schedule-open", label: "i18n:sh.app.label", title: "i18n:sh.app.title", icon: "icons/clock.svg" }],
    // aiti-float dock v3 + v4 对齐分组：停靠槽静态声明（懒扩展物化触发 + 静态入口；id 与 client 注册一致）
    rightFileDock: [{ id: "panel", label: "i18n:sh.app.label" }],
    sidebarExplorerDock: [{ id: "panel", label: "i18n:sb.tasks", icon: "clock" }],
    pages: [{ id: "aiti-ai-schedule-page", label: "i18n:sh.app.label", title: "i18n:sh.app.title" }],
    // UI entries (zh-CN / en bilingual): slot label/title (i18n: prefix) + the client management page's full t() copy
    i18n: {
      "zh-CN": {
        "ext.displayName": "AI 定时任务",        "sh.app.label": "任务",
        "sh.app.title": "任务：定时任务与计划管理",
        "sh.title": "调度语法说明",
        "sh.titleAttr": "调度语法说明",
        "sh.cronHead": "cron 表达式 5 段：分 时 日 月 周（也可 6 段，开头加秒）",
        "sh.k.min": "分",
        "sh.k.hour": "时",
        "sh.k.day": "日",
        "sh.k.month": "月",
        "sh.k.dow": "周",
        "sh.f.min": "0-59",
        "sh.f.hour": "0-23",
        "sh.f.day": "1-31",
        "sh.f.month": "1-12",
        "sh.f.dow": "0-7（0 和 7 都是周日）",
        "sh.symbols": "符号：* 任意 · , 列举 · - 范围 · / 步进",
        "sh.examples": "示例：",
        "sh.ex.9am": "每天 9:00",
        "sh.ex.5m": "每 5 分钟",
        "sh.ex.twice": "每天 6:30 和 18:30",
        "sh.ex.workday": "工作日（周一~五）9:00",
        "sh.ex.weekend": "周六、周日 10:00",
        "sh.others": "其他写法：30m / 2h / 90s 间隔 · +30m / +2h 或 ISO 时间 一次性",
        "sh.multi": "支持多行 = 多调度：每行一个调度，任一到达即执行（可混排 cron / 间隔 / 一次性，如工作日与周末不同时间）",
        "sh.placeholder": "每行一个调度\ncron \"0 9 * * *\" · 间隔 \"30m\"/\"2h\" · 一次性 \"+30m\"",
        "sh.textareaTitle": "支持多行：每行一个调度（如工作日 0 9 * * 1-5，周末 0 10 * * 0,6），任一到达即执行；失焦即时校验",

        "ui.loading": "加载中…",
        "ui.noMatch": "无匹配",
        "ui.cancel": "取消",
        "ui.save": "保存",
        "ui.saving": "保存中…",
        "ui.close": "关闭",
        "ui.refresh": "刷新",

        "dlg.today": "今天 {hm}",
        "time.ago": "{v} 前",
        "st.pendingOff": "待触发(调度关)",
        "st.pendingApproval": "待确认",
        "st.disabled": "已停用",
        "st.done": "已处理",
        "st.paused": "已暂停",
        "st.running": "执行中…",
        "st.enabled": "启用",
        "flt.active": "现在有效",
        "flt.paused": "已暂停",
        "flt.done": "已处理",

        "tz.other": "其他",
        "tz.defaultLocal": "缺省（本机{tz}）",
        "tz.search": "搜索时区，如 shanghai / york / utc",
        "tz.current": "{v}（当前）",
        "tz.noMatch": "无匹配 —— 按 Enter 使用自定义值「{q}」",
        "tz.useCustom": "↵ 使用自定义值「{q}」",

        "seg.sec": "秒",
        "seg.min": "分",
        "seg.hour": "时",
        "seg.day": "日",
        "seg.mon": "月",
        "seg.dow": "周",
        "err.step": "步进 / 需为正整数",
        "err.empty": "空字段",
        "err.range": "取值需在 {min}-{max} 内",
        "err.segCount": "需 5 段（分 时 日 月 周）或 6 段（秒开头），当前 {n} 段",
        "err.seg": "第 {n} 段（{seg}）：{msg}",
        "err.line": "第 {n} 行：{msg}",

        "md.ok": "可用",
        "md.rl": "限流(429)",
        "md.err": "不可用",
        "md.unprobed": "未探测",
        "mp.loadErr": "模型列表加载失败",
        "mp.defaultWith": "缺省（默认 {m}）",
        "mp.default": "缺省（默认模型）",
        "mp.clearTip": "清除（用默认模型）",
        "mp.search": "搜索模型（名称 / id / provider）",
        "mp.stale": "{v}（当前，已不在列表）",
        "mp.noMatch": "无匹配模型",
        "mp.none": "未发现可用模型（可在 models.json 启用）",

        "cc.projects": "项目（cc-connect）",
        "cc.projErr": "项目列表加载失败",
        "cc.sessErr": "会话列表加载失败",
        "cc.none": "无项目——检查 cc-connect 是否在运行",
        "cc.sessions": "会话{p}（只列出 cc-connect 已知会话）",
        "cc.pickFirst": "← 先选项目",
        "cc.empty": "该项目暂无会话",

        "ed.edit": "编辑计划 · {name}",
        "ed.new": "新建计划",
        "ed.copyTitle": "复制任务 · {name}",
        "ed.copySave": "创建副本",
        "ed.copyExpiredHint": "原任务已过期，请设置新的执行时间",
        "ed.copyAttachHint": "附件不会随复制带上",
        "ed.tab.form": "设置",
        "ed.sec.basic": "基本",
        "ed.sec.content": "内容",
        "ed.sec.run": "执行设置",
        "ed.sec.deliver": "送达与通知",
        "ed.name": "名称",
        "ed.namePh": "如：每日9点项目日报",
        "ed.sched": "调度",
        "ed.once": "一次性（到点执行一次后自动停）",
        "ed.oncePast": "一次性时间已过去，请选未来时间",
        "ed.required": "必填",
        "ed.schedOrTrig": "调度（或选择事件触发）",
        "ed.needFields": "还差：{fields}",
        "ed.listSep": "、",
        "ed.chip.5m": "每 5 分钟",
        "ed.chip.hourly": "每小时",
        "ed.chip.daily9": "每天 9 点",
        "ed.chip.weekday18": "工作日 18 点",
        "ed.chip.30m": "30 分钟",
        "ed.chip.once1h": "一次性 +1h",
        "ed.prompt": "提示词",
        "ed.promptPh": "目标 + 验收标准（给到点执行的 AI 看的完整指令）",
        "ed.memory": "记忆",
        "ed.memoryPh": "跨运行的事实、口径、数据源、踩坑…（每次执行都会注入）",
        "ed.memoryHint": "稳定事实放这里；运行期临时信息不要写",
        "ed.selfEvolve": "自管理",
        "ed.selfEvolveTip": "允许任务运行中优化自己的提示词/记忆（不能改启停、审批、送达、调度）",
        "ed.fav": "收藏",
        "ed.cmd": "命令",
        "ed.doc": "文档",
        "ed.insertTip": "插入到提示词光标处",
        "ed.searchFav": "搜索收藏（名称/内容/标签）",
        "ed.searchCmd": "搜索常用命令（占位符原样插入）",
        "ed.searchDoc": "搜索文档中心（服务端全文检索）",
        "ed.mode": "模式",
        "ed.mode.auto": "auto（有活会话注入，否则新会话）",
        "ed.mode.invokeAI": "invokeAI（轻量问答，无工具）",
        "ed.mode.session": "session（总是新建全功能会话）",
        "ed.cwd": "目录",
        "ed.cwdPh": "可选，默认创建时会话 cwd",
        "ed.model": "模型",
        "ed.maxRuns": "限次",
        "ed.maxRunsPh": "可选，累计跑 N 次自停",
        "ed.dailyCap": "每日上限",
        "ed.dailyCapPh": "可选，每天最多自动执行 N 次（预算）",
        "ed.tz": "时区",
        "ed.cc": "送达IM",
        "ed.ccNone": "不发送（点选 cc-connect 通道）",
        "ed.clear": "清除",
        "ed.mail": "送达邮箱",
        "ed.mailPh": "可选，逗号分隔多个，如 a@x.com, b@y.com（经 aiti-mail 发送）",
        "ed.sendOn": "发送条件",
        "ed.sendOn.all": "都发",
        "ed.sendOn.ok": "仅成功",
        "ed.sendOn.error": "仅失败",
        "ed.autoNote": "注：auto 模式注入活会话时，送达的是「已注入通知」而非任务结果（真实结果随活会话异步产生）——需要真结果送达请选 invokeAI 或 session（总是新会话）模式",
        "ed.notify": "通知",
        "ed.notifyLabel": "完成后浏览器通知",
        "ed.records": "运行记录",
        "ed.recordsEmpty": "暂无运行记录",
        "ed.edits": "编辑历史",
        "ed.editsEmpty": "暂无编辑历史",
        "ed.openHistory": "打开完整历史",
        "ed.source.self": "任务自改",
        "ed.source.user": "用户",
        "ed.trig": "事件触发",
        "ed.trig.none": "无（按 schedule 定时）",
        "ed.trig.fs": "文件变化（fs-watch）",
        "ed.trig.exit": "终端命令退出（process-exit）",
        "ed.trig.hook": "Webhook（外部系统回调）",
        "ed.trig.pathsPh": "每行一个绝对路径，如 /home/me/project/dist",
        "ed.trig.debouncePh": "防抖毫秒（缺省 300）",
        "ed.trig.cooldownPh": "冷却秒（缺省按类型）",
        "ed.trig.cmdPh": "命令子串过滤（留空 = 任意命令退出都触发）",
        "ed.trig.copy": "复制 URL",
        "ed.trig.hookSaveFirst": "保存后生成带 token 的 URL（编辑弹窗可复制）",
        "ed.trig.note": "注：触发即按执行模式运行一次（占每日预算/受 maxRuns 约束）；与 schedule 并存可同时生效；冷却防抖动连发",
        "ed.saveFail": "保存失败：{e}",
        "ed.validateFail": "校验失败",
        "ed.fixSuffix": "（保存前请修正）",

        "run.title": "记录",
        "run.onlySessions": "仅看会话",
        "run.empty": "暂无记录",
        "run.filter": "任务",
        "run.filterAll": "全部任务",
        "run.th.time": "时间",
        "run.th.task": "任务",
        "run.th.status": "状态",
        "run.th.ms": "耗时",
        "run.th.detail": "详情",
        "run.retry": "·重试",
        "run.delivered": "已送达",
        "run.deliverFail": "送达失败",
        "run.ccOk": "IM 已送达",
        "run.ccFail": "IM 送达失败：{e}",
        "run.mailOk": "邮件已送达",
        "run.mailFail": "邮件送达失败：{e}",
        "ses.title": "已发会话",
        "ses.empty": "暂无会话记录",
        "ses.open": "打开会话",

        "dlg.title": "定时任务与计划",
        "dlg.triggerTip": "点击切换运行时暂停（env 门控不变）",
        "dlg.triggerOn": "● 触发开",
        "dlg.triggerOff": "● 已暂停",
        "dlg.history": "历史",
        "dlg.closeTip": "关闭 (ESC)",
        "dlg.empty": "暂无任务——右上角新建，或在对话里让 AI「每天早上9点总结 git 提交」",
        "dlg.emptyActive": "没有进行中的任务",
        "dlg.emptyPaused": "没有已暂停的任务",
        "dlg.emptyDone": "没有已处理的任务",
        "dlg.badge.ai": "AI 计划",
        "dlg.badge.aiTip": "AI 计划：可编辑、复制、查看会话与运行历史",
        "dlg.badge.aiOnceTip": "AI 计划 · 一次性（可编辑、可复制）",
        "dlg.badge.aiRepeatTip": "AI 计划 · 定期（可编辑、可复制）",
        "dlg.badge.ext": "扩展任务",
        "dlg.badge.extTip": "扩展任务：由已安装扩展声明注册，只读",
        "dlg.approveTip": "批准该 AI 创建的计划生效",
        "dlg.approve": "批准",
        "dlg.run": "执行",
        "dlg.pause": "暂停",
        "dlg.enable": "启用",
        "dlg.sessions": "会话",
        "dlg.edit": "编辑",
        "dlg.copy": "复制",
        "dlg.delete": "删除",
        "dlg.delConfirm": "删除计划「{name}」？",
        "dlg.next": "下次",
        "dlg.last": "上次",
        "dlg.never": "未跑",
        "dlg.ranCount": "已跑 {n} 次",
        "dlg.trigOnly": "事件触发",
        "dlg.trig.fs-watch": "文件变化 ×{n}",
        "dlg.trig.process-exit": "命令退出",
        "dlg.trig.webhook": "Webhook",
        "dlg.trigHookTip": "外部系统回调触发；URL/token 在编辑弹窗复制",
        "dlg.trigExitTip": "aiti-cmd 终端命令退出时触发",
        "dlg.dailyTip": "今日已自动执行/每日上限",
        "dlg.daily": "日预算 {n}/{cap}",
        "dlg.tzTip": "cron 按此时区计算",
        "dlg.mode": "模式 {m}",
        "dlg.selfEditTip": "最近一次自我优化：{note}",
        "dlg.ccTip": "结果送达 IM：{p}",
        "dlg.mailTip": "结果送达邮箱：{m}",
        "dlg.notify.title": "定时任务 · {name}",
        "dlg.notify.ok": "执行完成",
        "dlg.notify.fail": "执行失败",

        "sb.tasks": "任务",
        "sb.triggerOnTip": "运行时触发已开启（点击暂停）",
        "sb.triggerOffTip": "运行时触发已暂停（点击开启）",
      },
      en: {
        "feat.agentTools.enabled.desc": "Injects the schedule_task tool into sessions (off by default; enable temporarily via the AI helper 🤖 or the extension manager)",
        "ext.displayName": "AI Schedule",
        "feat.agentTools.enabled": "AI tool (scheduling)",
        "sh.app.label": "Tasks",
        "sh.app.title": "Tasks: timed tasks & plan management",
        "sh.title": "Schedule syntax",
        "sh.titleAttr": "Schedule syntax help",
        "sh.cronHead": "cron expression: 5 fields (min hour day month weekday); optionally 6 fields with leading seconds",
        "sh.k.min": "minute",
        "sh.k.hour": "hour",
        "sh.k.day": "day",
        "sh.k.month": "month",
        "sh.k.dow": "weekday",
        "sh.f.min": "0-59",
        "sh.f.hour": "0-23",
        "sh.f.day": "1-31",
        "sh.f.month": "1-12",
        "sh.f.dow": "0-7 (0 and 7 = Sunday)",
        "sh.symbols": "Symbols: * any · , list · - range · / step",
        "sh.examples": "Examples:",
        "sh.ex.9am": "daily 09:00",
        "sh.ex.5m": "every 5 minutes",
        "sh.ex.twice": "daily 06:30 and 18:30",
        "sh.ex.workday": "weekdays (Mon-Fri) 09:00",
        "sh.ex.weekend": "Sat & Sun 10:00",
        "sh.others": "Others: 30m / 2h / 90s interval · +30m / +2h or ISO time once",
        "sh.multi": "Multiple lines = multiple schedules: one per line, runs when any fires (mix cron / interval / once, e.g. different weekday & weekend times)",
        "sh.placeholder": "One schedule per line\ncron \"0 9 * * *\" · interval \"30m\"/\"2h\" · once \"+30m\"",
        "sh.textareaTitle": "One schedule per line (e.g. weekday 0 9 * * 1-5, weekend 0 10 * * 0,6) — any fires the task; validated on blur",

        "ui.loading": "Loading…",
        "ui.noMatch": "No match",
        "ui.cancel": "Cancel",
        "ui.save": "Save",
        "ui.saving": "Saving…",
        "ui.close": "Close",
        "ui.refresh": "Refresh",

        "dlg.today": "Today {hm}",
        "time.ago": "{v} ago",
        "st.pendingOff": "Pending (trigger off)",
        "st.pendingApproval": "Needs approval",
        "st.disabled": "Disabled",
        "st.done": "Processed",
        "st.paused": "Paused",
        "st.running": "Running…",
        "st.enabled": "Enabled",
        "flt.active": "Active",
        "flt.paused": "Paused",
        "flt.done": "Processed",

        "tz.other": "Other",
        "tz.defaultLocal": "Default (local{tz})",
        "tz.search": "Search time zone, e.g. shanghai / york / utc",
        "tz.current": "{v} (current)",
        "tz.noMatch": "No match — press Enter to use custom value \"{q}\"",
        "tz.useCustom": "↵ Use custom value \"{q}\"",

        "seg.sec": "sec",
        "seg.min": "min",
        "seg.hour": "hour",
        "seg.day": "day",
        "seg.mon": "mon",
        "seg.dow": "dow",
        "err.step": "Step / must be a positive integer",
        "err.empty": "Empty field",
        "err.range": "Value must be within {min}-{max}",
        "err.segCount": "Expected 5 fields (min hour day mon dow) or 6 (leading sec), got {n}",
        "err.seg": "Field {n} ({seg}): {msg}",
        "err.line": "Line {n}: {msg}",

        "md.ok": "Available",
        "md.rl": "Rate-limited (429)",
        "md.err": "Unavailable",
        "md.unprobed": "Not probed",
        "mp.loadErr": "Failed to load models",
        "mp.defaultWith": "Default ({m})",
        "mp.default": "Default (system model)",
        "mp.clearTip": "Clear (use default model)",
        "mp.search": "Search models (name / id / provider)",
        "mp.stale": "{v} (current, no longer listed)",
        "mp.noMatch": "No matching models",
        "mp.none": "No available models (enable in models.json)",

        "cc.projects": "Projects (cc-connect)",
        "cc.projErr": "Failed to load projects",
        "cc.sessErr": "Failed to load sessions",
        "cc.none": "No projects — check that cc-connect is running",
        "cc.sessions": "Sessions{p} (cc-connect-known sessions only)",
        "cc.pickFirst": "← Pick a project first",
        "cc.empty": "No sessions in this project",

        "ed.edit": "Edit plan · {name}",
        "ed.new": "New plan",
        "ed.copyTitle": "Copy task · {name}",
        "ed.copySave": "Create copy",
        "ed.copyExpiredHint": "The original one-shot has expired - set a new run time",
        "ed.copyAttachHint": "Attachments are not carried over by a copy",
        "ed.tab.form": "Settings",
        "ed.sec.basic": "Basics",
        "ed.sec.content": "Content",
        "ed.sec.run": "Execution",
        "ed.sec.deliver": "Delivery & notifications",
        "ed.name": "Name",
        "ed.namePh": "e.g. Daily 9am project report",
        "ed.sched": "Schedule",
        "ed.once": "One-shot (runs once at the set time, then stops)",
        "ed.oncePast": "One-shot time is in the past — pick a future time",
        "ed.required": "Required",
        "ed.schedOrTrig": "Schedule (or pick an event trigger)",
        "ed.needFields": "Still needed: {fields}",
        "ed.listSep": ", ",
        "ed.chip.5m": "Every 5 min",
        "ed.chip.hourly": "Hourly",
        "ed.chip.daily9": "Daily 9:00",
        "ed.chip.weekday18": "Weekdays 18:00",
        "ed.chip.30m": "30 min",
        "ed.chip.once1h": "Once +1h",
        "ed.prompt": "Prompt",
        "ed.promptPh": "Goal + acceptance criteria (full instructions for the scheduled AI run)",
        "ed.memory": "Memory",
        "ed.memoryPh": "Facts, definitions, data sources, pitfalls that survive across runs (injected every run)",
        "ed.memoryHint": "Durable facts only; no per-run temporary state",
        "ed.selfEvolve": "Self-manage",
        "ed.selfEvolveTip": "Let the run improve its own prompt/memory (never enable, approval, delivery or schedule)",
        "ed.fav": "Prompts",
        "ed.cmd": "Commands",
        "ed.doc": "Docs",
        "ed.insertTip": "Insert at prompt cursor",
        "ed.searchFav": "Search prompts (name/content/tags)",
        "ed.searchCmd": "Search commands (placeholders inserted as-is)",
        "ed.searchDoc": "Search doc center (server-side FTS)",
        "ed.mode": "Mode",
        "ed.mode.auto": "auto (inject live session, else new session)",
        "ed.mode.invokeAI": "invokeAI (lightweight Q&A, no tools)",
        "ed.mode.session": "session (always a new full-feature session)",
        "ed.cwd": "CWD",
        "ed.cwdPh": "Optional; defaults to the session cwd at creation",
        "ed.model": "Model",
        "ed.maxRuns": "Run cap",
        "ed.maxRunsPh": "Optional; stop after N total runs",
        "ed.dailyCap": "Daily cap",
        "ed.dailyCapPh": "Optional; at most N auto runs per day",
        "ed.tz": "Time zone",
        "ed.cc": "Deliver to IM",
        "ed.ccNone": "Not sent (pick a cc-connect channel)",
        "ed.clear": "Clear",
        "ed.mail": "Deliver to email",
        "ed.mailPh": "Optional, comma-separated, e.g. a@x.com, b@y.com (sent via aiti-mail)",
        "ed.sendOn": "Send condition",
        "ed.sendOn.all": "All",
        "ed.sendOn.ok": "Success only",
        "ed.sendOn.error": "Failures only",
        "ed.autoNote": "Note: in auto mode with a live session, what gets delivered is an \"injected\" notice, not the task result (results are produced asynchronously by the live session) — for real results pick invokeAI or session (always new) mode",
        "ed.notify": "Notify",
        "ed.notifyLabel": "Browser notification on completion",
        "ed.records": "Run records",
        "ed.recordsEmpty": "No runs yet",
        "ed.edits": "Edit history",
        "ed.editsEmpty": "No edits yet",
        "ed.openHistory": "Open full history",
        "ed.source.self": "self",
        "ed.source.user": "user",
        "ed.trig": "Event trigger",
        "ed.trig.none": "None (time schedule only)",
        "ed.trig.fs": "File change (fs-watch)",
        "ed.trig.exit": "Command exit (process-exit)",
        "ed.trig.hook": "Webhook (external callback)",
        "ed.trig.pathsPh": "One absolute path per line, e.g. /home/me/project/dist",
        "ed.trig.debouncePh": "Debounce ms (default 300)",
        "ed.trig.cooldownPh": "Cooldown sec (default per type)",
        "ed.trig.cmdPh": "Command substring filter (empty = any command exit)",
        "ed.trig.copy": "Copy URL",
        "ed.trig.hookSaveFirst": "The token URL is generated after saving (copy it in the edit dialog)",
        "ed.trig.note": "Note: each trigger runs once in the plan's execution mode (counts toward the daily budget / maxRuns); it can coexist with a schedule; cooldown guards against fs storms",
        "ed.saveFail": "Save failed: {e}",
        "ed.validateFail": "Validation failed",
        "ed.fixSuffix": " (fix before saving)",

        "run.title": "Records",
        "run.onlySessions": "Sessions only",
        "run.empty": "No records yet",
        "run.filter": "Task",
        "run.filterAll": "All tasks",
        "run.th.time": "Time",
        "run.th.task": "Task",
        "run.th.status": "Status",
        "run.th.ms": "Duration",
        "run.th.detail": "Detail",
        "run.retry": "·retry",
        "run.delivered": "Delivered",
        "run.deliverFail": "Delivery failed",
        "run.ccOk": "IM delivered",
        "run.ccFail": "IM delivery failed: {e}",
        "run.mailOk": "Email delivered",
        "run.mailFail": "Email delivery failed: {e}",
        "ses.title": "Sent sessions",
        "ses.empty": "No sessions recorded yet",
        "ses.open": "Open session",

        "dlg.title": "Timed tasks & plans",
        "dlg.triggerTip": "Click to toggle runtime pause (env gating unchanged)",
        "dlg.triggerOn": "● Trigger on",
        "dlg.triggerOff": "● Paused",
        "dlg.history": "History",
        "dlg.closeTip": "Close (ESC)",
        "dlg.empty": "No tasks yet — create one top-right, or ask the AI in chat to \"summarize git commits every morning at 9am\"",
        "dlg.emptyActive": "No active tasks",
        "dlg.emptyPaused": "No paused tasks",
        "dlg.emptyDone": "No processed tasks",
        "dlg.badge.ai": "AI plan",
        "dlg.badge.aiTip": "AI plan: editable and copyable, with sessions and run history",
        "dlg.badge.aiOnceTip": "AI plan · one-shot (editable, copyable)",
        "dlg.badge.aiRepeatTip": "AI plan · recurring (editable, copyable)",
        "dlg.badge.ext": "Ext task",
        "dlg.badge.extTip": "Extension task: registered by an installed extension, read-only",
        "dlg.approveTip": "Approve this AI-created plan",
        "dlg.approve": "Approve",
        "dlg.run": "Run",
        "dlg.pause": "Pause",
        "dlg.enable": "Enable",
        "dlg.sessions": "Sessions",
        "dlg.edit": "Edit",
        "dlg.copy": "Copy",
        "dlg.delete": "Delete",
        "dlg.delConfirm": "Delete plan \"{name}\"?",
        "dlg.next": "Next",
        "dlg.last": "Last",
        "dlg.never": "Never ran",
        "dlg.ranCount": "Ran {n}×",
        "dlg.trigOnly": "event-triggered",
        "dlg.trig.fs-watch": "fs-watch ×{n}",
        "dlg.trig.process-exit": "process-exit",
        "dlg.trig.webhook": "Webhook",
        "dlg.trigHookTip": "Fired by external webhook callback; copy the URL/token in the edit dialog",
        "dlg.trigExitTip": "Fired when an aiti-cmd terminal command exits",
        "dlg.dailyTip": "Auto runs today / daily cap",
        "dlg.daily": "Budget {n}/{cap}",
        "dlg.tzTip": "cron evaluated in this time zone",
        "dlg.mode": "Mode {m}",
        "dlg.selfEditTip": "Last self-optimization: {note}",
        "dlg.ccTip": "Result delivered to IM: {p}",
        "dlg.mailTip": "Result delivered to email: {m}",
        "dlg.notify.title": "Scheduled task · {name}",
        "dlg.notify.ok": "Completed",
        "dlg.notify.fail": "Failed",

        "sb.tasks": "Tasks",
        "sb.triggerOnTip": "Runtime trigger on (click to pause)",
        "sb.triggerOffTip": "Runtime trigger paused (click to enable)",
      },
    },
  },

  server: {
    startup(ctx: any) {
      g.__aitiAiScheduleInvokeAI = ctx.invokeAI || null;
      const configDir = resolveDataDir(ctx.configDir);
      engine = new Engine(configDir, { emit }, makeOutbound(configDir, {
        // 送达备注就地补记到对应 RunRecord（ccSent/mailSent，不新增记录行）
        onNote: (runId, note) => engine?.store.patchRun(runId, note),
      }));
      // §2.5 聚合：收集所有扩展声明的 schedules
      const reg = g.__piWebExt;
      const all = reg && typeof reg.all === "function" ? reg.all() : [];
      engine.registerHooks(all.map((e: any) => ({ id: e?.id, configDir: e?.configDir, schedules: e?.ext?.schedules })));
      engine.start();
      // Event triggers (borrow plan §2.3): fs-watch watches only plan-declared paths (event-driven, zero polling);
      // process-exit reuses aiti-cmd's on-exit service; webhook route lives in the api below
      triggers = new TriggerManager({
        fireTrigger: (planId, source) => engine!.fireTrigger(planId, source),
        isPathAllowed: (p) => {
          try { return !!(ctx as any)?.core?.fileAccess?.isAllowed?.(p); }
          catch { return true; } // fileAccess absent (tests / old core) → do not block
        },
      });
      try {
        const svc = (ctx as any)?.services?.get?.("aiti-cmd.on-exit");
        if (svc) triggers.attachCmdExitService(svc);
      } catch { /* aiti-cmd not loaded: process-exit trigger re-attaches on next sync */ }
      triggers.sync(engine.store.plans);

      console.log("[aiti-ai-schedule] 就绪 · configDir=" + engine.store.dir);
    },
    shutdown() {
      triggers?.stop();
      triggers = null;
      engine?.stop();
    },

    async api(req: any, ctx: any) {
      if (!engine) return json({ ok: false, error: "engine not ready" }, 503);
      const p = ctx.path || [];
      const url = new URL(req.url);

      // ---- hook 任务（§2.5，兼容旧 API）----
      if (req.method === "GET" && p[0] === "schedules" && p.length === 1) {
        return json({ ok: true, active: engine.triggerEnabled(), tasks: engine.listEntries().filter((t) => t.kind === "hook") });
      }
      if (req.method === "GET" && p[0] === "schedules" && p[1] === "log") {
        return json({ ok: true, runs: engine.store.recentRuns(50) });
      }
      if (req.method === "POST" && p[0] === "schedules" && p[2] === "run") {
        const e = engine.runNow("hook:" + p[1]);
        return e ? json({ ok: true, id: p[1], status: "started" }) : json({ ok: false, error: "task not found: " + p[1] }, 404);
      }

      // ---- 运行历史 ----
      if (req.method === "GET" && p[0] === "runs") {
        const limit = Math.min(500, Number(url.searchParams.get("limit")) || 100);
        const targetId = url.searchParams.get("targetId") || undefined;
        return json({ ok: true, runs: engine.store.recentRuns(limit, targetId) });
      }

      // ---- Self-management (a run reads/evolves its own task; token-bound, narrow fields) ----
      if (p[0] === "self") {
        if (req.method === "GET") {
          const r = handleSelfGet(engine, url.searchParams.get("token") || "", {
            runs: url.searchParams.get("runs") ? Number(url.searchParams.get("runs")) : undefined,
            edits: url.searchParams.get("edits") ? Number(url.searchParams.get("edits")) : undefined,
          });
          return json(r.body, r.status);
        }
        if (req.method === "POST") {
          const r = handleSelfPost(engine, await req.json().catch(() => null));
          return json(r.body, r.status);
        }
        return json({ ok: false, error: "method not allowed" }, 405);
      }

      // ---- Sent sessions (task → session relation): index file + runs backfill, deduped by sessionId ----
      if (req.method === "GET" && p[0] === "sessions" && p.length === 1) {
        const taskId = url.searchParams.get("taskId") || "";
        const limit = Math.min(1000, Number(url.searchParams.get("limit")) || 200);
        // Filter first, then dedupe: a session steered by two tasks must still show up under each of them
        const match = (id: string) => !taskId || id === taskId || id === "plan:" + taskId || id === "hook:" + taskId;
        const map = new Map<string, any>();
        const add = (s: any) => { if (s?.sessionId && match(String(s.targetId || "")) && !map.has(s.sessionId)) map.set(s.sessionId, s); };
        for (const s of engine.store.recentSentSessions(1000)) add(s);
        // Older sessions that predate the index but are still inside the (truncated) runs history
        for (const r of engine.store.recentRuns(500)) if (r.sessionId) add({ sessionId: r.sessionId, targetId: r.targetId, name: r.name, at: r.at, status: r.status, mode: r.mode });
        const list = [...map.values()].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit);
        return json({ ok: true, sessions: list });
      }

      // ---- cc-connect 代理（集成方案 §4.4：必须走代理——外网 https 下浏览器直连 9820 是
      //      mixed content 被拦，且 token 不能下发前端；client 只调同源扩展 API）----
      if (p[0] === "cc" && req.method === "GET") {
        const cfg: CcConfig = resolveCcConfig(engine.store.dir);
        const fwd = async (path: string) => {
          try {
            const r = await fetch(cfg.baseUrl + path, {
              headers: { ...(cfg.token ? { authorization: "Bearer " + cfg.token } : {}) },
              signal: AbortSignal.timeout(CC_TIMEOUT_MS),
            });
            const d: any = await r.json().catch(() => null);
            if (!r.ok) return json({ ok: false, error: "cc-connect HTTP " + r.status + ": " + JSON.stringify(d).slice(0, 200) }, 502);
            return json({ ok: true, ...(d?.data || d) }); // cc-connect 形态 {data:{...},ok:true} → 摊平
          } catch (e: any) {
            return json({ ok: false, error: "cc-connect 不可达（" + cfg.baseUrl + "）：" + String(e?.message || e) }, 502);
          }
        };
        if (p[1] === "projects" && p.length === 2) return fwd("/api/v1/projects");
        if (p[1] === "sessions" && p.length === 3 && url.searchParams.get("project")) {
          return fwd("/api/v1/projects/" + encodeURIComponent(url.searchParams.get("project")!) + "/sessions");
        }
        return json({ ok: false, error: "not found" }, 404);
      }

      // ---- 启停配置 ----
      if (p[0] === "config") {
        if (req.method === "GET") return json({ ok: true, config: engine.loadConfig(), envEnabled: !!process.env.AITI_AI_SCHEDULE_ENABLED?.match(/^(1|true|yes|on)$/i), active: engine.triggerEnabled() });
        if (req.method === "POST") {
          const body = await req.json().catch(() => null);
          const cur = engine.loadConfig();
          // Bare POST (dock header ‖ button, dialog status text) toggles the runtime switch;
          // an explicit { set: {...} } applies exactly those keys.
          const set = body?.set && typeof body.set === "object" ? body.set : { enabled: cur.enabled === false };
          engine.saveConfig({ ...cur, ...set });
          return json({ ok: true, config: engine.loadConfig(), active: engine.triggerEnabled() });
        }
      }

      // ---- Webhook trigger (borrow plan §2.3): /webhook/<planId>?token=…; GET/POST both fine ----
      // Active while the plan is enabled; disabled plans return 404. Token mismatch is always 403 (no existence leak).
      if (p[0] === "webhook" && p.length === 2) {
        const plan = engine.store.getPlan(p[1]!);
        const trig = plan?.trigger;
        const bodyToken = req.method === "POST" ? (await req.json().catch(() => ({} as any)))?.token : null;
        const token = url.searchParams.get("token") || bodyToken;
        if (!plan || !plan.enabled || trig?.type !== "webhook") return json({ ok: false, error: "not found" }, 404);
        if (!token || String(token) !== trig.token) return json({ ok: false, error: "forbidden" }, 403);
        const r = triggers?.fireWebhook(plan.id) ?? { ok: false, reason: "engine-not-ready" };
        return json({ ok: true, fired: r.ok === true, reason: r.reason });
      }

      // ---- Plans CRUD（方案 §6/§7 数据面）----
      if (p[0] === "plans") {
        // GET /plans —— 列表（含 hook 任务一起返回，UI 一屏管理）
        if (req.method === "GET" && p.length === 1) {
          return json({ ok: true, plans: engine.listEntries() });
        }
        // POST /plans —— 新建
        if (req.method === "POST" && p.length === 1) {
          const b = await req.json().catch(() => null);
          const err = validatePlanInput(b);
          if (err) return json({ ok: false, error: err }, 400);
          const delivery = sanitizeDelivery(b);
          const trigger = sanitizeTrigger(b);
          const images = sanitizePlanImages(b.images);
          const files = sanitizePlanFiles(b.files);
          const plan: Plan = {
            id: "p_" + randomUUID().slice(0, 8),
            name: String(b.name).slice(0, 100),
            schedule: b.schedule,
            prompt: String(b.prompt || ""),
            cwd: b.cwd ? String(b.cwd) : undefined,
            model: b.model ? String(b.model) : undefined,
            backend: b.backend ? String(b.backend) : undefined,
            detach: typeof b.detach === "boolean" ? b.detach : undefined,
            fireAndForget: b.fireAndForget === true,
            mode: ["session", "invokeAI", "auto"].includes(b.mode) ? b.mode : "auto",
            enabled: b.enabled !== false,
            autoApprove: b.autoApprove === true,
            maxRuns: b.maxRuns ? Number(b.maxRuns) : undefined,
            dailyCap: b.dailyCap ? Number(b.dailyCap) : undefined,
            timezone: (b.timezone || b.tz) ? String(b.timezone || b.tz).trim() : undefined,
            notify: b.notify === true,
            memory: typeof b.memory === "string" ? b.memory.slice(0, MEMORY_MAX) : undefined,
            selfEvolve: b.selfEvolve !== false,
            ...(trigger !== undefined ? { trigger } : {}),
            ...(images ? { images } : {}),
            ...(files ? { files } : {}),
            ...delivery,
            createdAt: new Date().toISOString(),
            createdBy: b.createdBy === "agent" ? "agent" : "user",
          };
          engine.store.plans.push(plan);
          engine.store.savePlans();
          engine.upsertPlanEntry(plan);
          triggers?.sync(engine.store.plans);
          emit("plans", {});
          return json({ ok: true, plan: publicPlan(plan) });
        }
        // POST /plans/validate —— 失焦即时校验（前端 blur 调用；与保存校验同一权威逻辑）
        if (req.method === "POST" && p[1] === "validate" && p.length === 2) {
          const b = await req.json().catch(() => null);
          const tErr = validateTriggerInput(b?.trigger);
          if (tErr) return json({ ok: false, error: tErr }, 400);
          const hasTrigger = !!sanitizeTrigger(b ?? {});
          const schedEmpty = b?.schedule === undefined || b?.schedule === null || b?.schedule === ""
            || (Array.isArray(b?.schedule) && b.schedule.length === 0);
          if (schedEmpty && hasTrigger) return json({ ok: true }); // trigger-only plans may omit schedule
          const sErr = validateSchedule(b?.schedule);
          return sErr ? json({ ok: false, error: sErr }, 400) : json({ ok: true });
        }
        const planId = p[1];
        const plan = planId ? engine.store.getPlan(planId) : null;
        // Plan edit history (prompt/memory/name/schedule; user + self edits in one stream)
        if (req.method === "GET" && plan && p[2] === "history" && p.length === 3) {
          const limit = Math.min(100, Number(url.searchParams.get("limit")) || 20);
          return json({ ok: true, entries: engine.store.recentPlanHistory(limit, plan.id) });
        }
        if (planId && !plan && p[2] !== "run") return json({ ok: false, error: "plan not found: " + planId }, 404);
        // PUT /plans/:id —— 编辑
        if (req.method === "PUT" && plan && p.length === 2) {
          const b = await req.json().catch(() => null);
          // 权限：agent 创建且未批准的计划，编辑不得携带启停/审批字段（防绕过待确认）
          if (plan.createdBy === "agent" && !plan.autoApprove && b && typeof b === "object") {
            delete b.enabled; delete b.autoApprove;
          }
          const beforeSnap = planSnapshot(plan);
          const merged = { ...plan, ...b, id: plan.id };
          // Keeping an already-expired one-shot schedule is not an invalid edit: the plan
          // is a manually runnable template. A changed schedule is still validated strictly.
          const scheduleUntouched = !b || b.schedule === undefined || sameScheduleForEdit(b.schedule, plan.schedule);
          const err = validatePlanInput(merged, { allowExpiredOnce: scheduleUntouched });
          if (err) return json({ ok: false, error: err }, 400);
          const putTrigger = sanitizeTrigger(merged); // merged without a trigger field = undefined (keep current); explicit null/none = clear
          // The schedule UI serializes anchored specs back to plain text; keep the stored
          // anchored schedule when the round-tripped expression is semantically unchanged.
          const oldFp = scheduleFingerprint(plan.schedule);
          const keepAnchoredSchedule = b?.schedule !== undefined && oldFp !== null && oldFp === scheduleFingerprint(b.schedule);
          Object.assign(plan, {
            name: String(merged.name).slice(0, 100), schedule: keepAnchoredSchedule ? plan.schedule : merged.schedule, prompt: String(merged.prompt || ""),
            cwd: merged.cwd ? String(merged.cwd) : undefined, model: merged.model ? String(merged.model) : undefined,
            backend: merged.backend ? String(merged.backend) : undefined,
            detach: typeof merged.detach === "boolean" ? merged.detach : undefined,
            fireAndForget: merged.fireAndForget === true,
            mode: ["session", "invokeAI", "auto"].includes(merged.mode) ? merged.mode : "auto",
            enabled: merged.enabled !== false, autoApprove: merged.autoApprove === true,
            maxRuns: merged.maxRuns ? Number(merged.maxRuns) : undefined,
            dailyCap: merged.dailyCap ? Number(merged.dailyCap) : undefined,
            timezone: (merged.timezone || merged.tz) ? String(merged.timezone || merged.tz).trim() : undefined,
            notify: merged.notify === true,
            memory: typeof merged.memory === "string" ? merged.memory.slice(0, MEMORY_MAX) : undefined,
            selfEvolve: merged.selfEvolve !== false,
            ...(putTrigger !== undefined ? { trigger: putTrigger } : {}),
            images: b?.images !== undefined ? sanitizePlanImages(b.images) : plan.images,
            files: b?.files !== undefined ? sanitizePlanFiles(b.files) : plan.files,
            ...sanitizeDelivery(b), // 白名单合并：缺省 undefined 即保持原值（旧计划兼容，方案 §4.2）
          });
          engine.store.savePlans();
          engine.upsertPlanEntry(plan);
          triggers?.sync(engine.store.plans);
          logPlanEdit(engine, plan.id, beforeSnap, planSnapshot(plan), "user");
          emit("plans", {});
          return json({ ok: true, plan: publicPlan(plan) });
        }
        // DELETE /plans/:id
        if (req.method === "DELETE" && plan && p.length === 2) {
          engine.store.plans = engine.store.plans.filter((x) => x.id !== planId);
          engine.store.savePlans();
          engine.removePlan(planId!);
          triggers?.sync(engine.store.plans);
          emit("plans", {});
          return json({ ok: true });
        }
        // POST /plans/:id/run | enable | disable | approve
        if (req.method === "POST" && plan && p.length === 3) {
          if (p[2] === "run") { engine.runNow("plan:" + planId); return json({ ok: true, status: "started" }); }
          if (p[2] === "enable" || p[2] === "approve") {
            // 权限：agent 创建且未批准的计划必须先经人工批准（enable 不能替代 approve）
            if (plan.createdBy === "agent" && !plan.autoApprove && p[2] === "enable") {
              return json({ ok: false, error: "该计划由 AI 创建且未批准——请先在 ⏰任务 管理页「✓ 批准」后再启用" }, 403);
            }
            plan.enabled = true; plan.autoApprove = plan.autoApprove || p[2] === "approve";
            engine.store.savePlans(); engine.upsertPlanEntry(plan); triggers?.sync(engine.store.plans); emit("plans", {});
            return json({ ok: true, plan });
          }
          if (p[2] === "disable") {
            plan.enabled = false;
            engine.store.savePlans(); engine.upsertPlanEntry(plan); triggers?.sync(engine.store.plans); emit("plans", {});
            return json({ ok: true, plan });
          }
        }
      }

      return json({ ok: false, error: "not found" }, 404);
    },

    /** agent 会话接线（方案 §5 session 模式）：维护活会话 steer 句柄 + onAgentSettled 回执 */
    agent: {
      onAgentSession(info: any) {
        if (!engine || !info?.sessionId || typeof info.steer !== "function") return;
        engine.liveSessions.set(String(info.sessionId), {
          cwd: String(info.cwd || ""),
          steer: (t: string) => info.steer(t),
          startedAt: Date.now(),
        });
      },
      onAgentSessionEnd(info: { sessionId: string }) {
        engine?.liveSessions.delete(info?.sessionId);
      },
      onAgentSettled(info: { sessionId: string; text?: string }) {
        engine?.settle(info?.sessionId, String(info?.text || ""));
      },
    agentTools(info: { sessionId: string; cwd: string }) {
      // 门控由 core 统一判定（feature agentTools.enabled + per-session enableExtTools），此处无条件返回
      return [{
        name: "schedule_task",
        description: SCHEDULE_TASK_DESC + "\n\n权限边界：你创建的计划默认停用待用户批准；你不能启用/批准任何计划——创建后务必提示用户去 ⏰任务 页「✓ 批准」。",
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["add", "list", "get", "update", "disable", "remove", "run-now"], description: "操作（启用/批准不在工具能力内——需用户在 ⏰任务 管理页操作）" },
            id: { type: "string", description: "计划 id（list/get/update/disable/remove/run-now 用；先 list 拿到）" },
            name: { type: "string", description: "计划名（add/update）" },
            schedule: { type: ["string", "array"], items: { type: "string" }, description: '调度：cron 表达式字符串、"30m"/"+30m" 间隔/一次性、ISO 时间；多调度=数组（如 ["0 9 * * 1-5","0 10 * * 0,6"]，任一到达即执行；每元素与单值同格式）。配置了 trigger 时可省略' },
            trigger: { type: "object", description: '事件触发（可选，与 schedule 二选一或并用）：{type:"fs-watch",paths:["/绝对路径",...]} 文件变化触发 / {type:"process-exit",cmd:"命令子串"} 终端命令退出触发 / {type:"webhook"} 创建后从管理页复制 webhook URL；均可选 cooldownSec 防抖冷却' },
            prompt: { type: "string", description: "目标+验收标准的完整提示词（add/update）" },
            memory: { type: "string", description: "任务记忆：跨运行的事实/口径/数据源/踩坑（≤8KB；每次执行注入；add/update）" },
            selfEvolve: { type: "boolean", description: "允许任务运行中优化自己的 prompt/memory（缺省 true；add/update）" },
            mode: { type: "string", enum: ["auto", "invokeAI", "session"], description: "执行模式（缺省 auto）" },
            model: { type: "string", description: "可选模型（provider/modelId）" },
            cwd: { type: "string", description: "可选工作目录（缺省当前会话 cwd）" },
            notify: { type: "boolean", description: "完成后浏览器通知" },
            ccProject: { type: "string", description: "结果送达：cc-connect 项目名（与 ccSessionKey 一起给才生效）" },
            ccSessionKey: { type: "string", description: "结果送达：cc-connect 会话 key（先在 ⏰任务 编辑页通道选择器查看，只接受已存在的会话）" },
            mailTo: { type: "string", description: "结果送达：邮箱（逗号分隔可多个）；结果经 aiti-mail 发送" },
            sendOn: { type: "string", enum: ["all", "ok", "error"], description: "送达条件：all=成功失败都发（默认）/ ok=仅成功 / error=仅失败" },
            maxRuns: { type: "number", description: "最多执行 N 次后自停" },
            enabled: { type: "boolean", description: "是否启用" },
          },
          required: ["action"],
        },
        async execute(args: any) {
          if (!engine) return { ok: false, error: "engine not ready" };
          const a = String(args.action || "");
          const origin = process.env.AITI_AI_SCHEDULE_API_ORIGIN || "http://127.0.0.1:" + (process.env.PORT || "3000");
          const basePath = process.env.PI_WEB_BASE_PATH || "";
          const base = origin + basePath + "/api/extensions/aiti-ai-schedule";
          const call = async (path: string, method: string, body?: any) => {
            const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
            return r.json().catch(() => ({ ok: false, error: "bad json from " + path }));
          };
          try {
            if (a === "list") {
              const d = await call("/plans", "GET");
              return { ok: true, plans: (d.plans || []).filter((x: any) => x.kind === "ai").map(({ key, kind, prompt, ...rest }: any) => rest) };
            }
            if (a === "get") {
              const d = await call("/plans", "GET");
              const hit = (d.plans || []).find((x: any) => x.id === args.id || x.key === "plan:" + args.id);
              return hit ? { ok: true, plan: hit } : { ok: false, error: "not found: " + args.id };
            }
            if (a === "add") {
              const hasTrig = args.trigger && typeof args.trigger === "object";
              if (!args.name || (args.schedule === undefined && !hasTrig) || !args.prompt) return { ok: false, error: "add 需要 name + prompt +（schedule 或 trigger 二者其一）" };
              const d = await call("/plans", "POST", {
                name: args.name, schedule: args.schedule, prompt: args.prompt,
                ...(args.memory !== undefined ? { memory: args.memory } : {}),
                ...(args.selfEvolve !== undefined ? { selfEvolve: args.selfEvolve } : {}),
                mode: args.mode || "auto", model: args.model, cwd: args.cwd || info.cwd,
                notify: args.notify === true, maxRuns: args.maxRuns, enabled: false, autoApprove: false,
                createdBy: "agent",
                ...(args.trigger !== undefined ? { trigger: args.trigger } : {}),
                ...(args.ccProject && args.ccSessionKey ? { cc: { project: args.ccProject, sessionKey: args.ccSessionKey } } : {}),
                ...(args.mailTo !== undefined ? { mailTo: args.mailTo } : {}),
                ...(args.sendOn !== undefined ? { sendOn: args.sendOn } : {}),
              });
              if (!d.ok) return d;
              return { ok: true, plan: { id: d.plan.id, name: d.plan.name, trigger: d.plan.trigger ?? null }, note: "已创建（待确认生效）——请告知用户在 ⏰任务 管理页批准后才会自动执行" + (d.plan.trigger?.type === "webhook" ? "；webhook URL 在管理页编辑弹窗复制" : "") };
            }
            if (a === "update") {
              if (!args.id) return { ok: false, error: "update 需要 id" };
              const { id, action, ccProject, ccSessionKey, ...patch } = args;
              // cc 两参数 → 白名单形态 {cc:{project,sessionKey}}（任一缺省/为空 = 清除送达）
              if (ccProject !== undefined || ccSessionKey !== undefined) {
                patch.cc = ccProject && ccSessionKey ? { project: String(ccProject), sessionKey: String(ccSessionKey) } : null;
              }
              return await call("/plans/" + encodeURIComponent(args.id), "PUT", patch);
            }
            if (a === "enable" || a === "approve") {
              // 权限边界：批准必须由人在管理页完成
              return { ok: false, error: "启用/批准需用户在 ⏰任务 管理页操作——请提示用户去批准，而不是调用本工具" };
            }
            if (a === "disable") return await call("/plans/" + encodeURIComponent(args.id) + "/disable", "POST");
            if (a === "remove") return await call("/plans/" + encodeURIComponent(args.id), "DELETE");
            if (a === "run-now") return await call("/plans/" + encodeURIComponent(args.id) + "/run", "POST");
            return { ok: false, error: "未知 action: " + a };
          } catch (e: any) {
            return { ok: false, error: String(e?.message || e) };
          }
        },
      }];
    },
    },
  },
};

// ---- 送达字段白名单（集成方案 §4.2）----
// 只认 cc / mailTo / sendOn 三个键；请求体缺省 → 返回空对象（PUT 合并语义=保持原值）。
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Strip attachment payloads from API responses (list/detail views stay small; PUT preserves stored copies). */
function publicPlan(plan: Plan): Plan {
  const copy = { ...plan };
  delete copy.images;
  delete copy.files;
  return copy;
}

const MAX_PLAN_ATTACHMENTS = 10;
const MAX_PLAN_ATTACHMENT_CHARS = Math.ceil((10 * 1024 * 1024 * 4) / 3) + 4;

/** Whitelist image attachments (prompt wire shape; base64 payload shared with the host). */
function sanitizePlanImages(raw: unknown): PlanImageAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: PlanImageAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (typeof o.data !== "string" || !o.data || o.data.length > MAX_PLAN_ATTACHMENT_CHARS) continue;
    if (typeof o.mimeType !== "string" || !o.mimeType.startsWith("image/")) continue;
    out.push({ type: "image", data: o.data, mimeType: o.mimeType });
    if (out.length >= MAX_PLAN_ATTACHMENTS) break;
  }
  return out.length ? out : undefined;
}

/** Whitelist non-image file attachments (data URI payload, mime type and optional name). */
function sanitizePlanFiles(raw: unknown): PlanFileAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: PlanFileAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (typeof o.data !== "string" || !o.data || o.data.length > MAX_PLAN_ATTACHMENT_CHARS) continue;
    if (typeof o.mimeType !== "string" || !o.mimeType) continue;
    if (o.filename !== undefined && typeof o.filename !== "string") continue;
    out.push({
      data: o.data,
      mimeType: o.mimeType,
      ...(typeof o.filename === "string" && o.filename ? { filename: o.filename.slice(0, 200) } : {}),
    });
    if (out.length >= MAX_PLAN_ATTACHMENTS) break;
  }
  return out.length ? out : undefined;
}

function sanitizeDelivery(b: any): Pick<Plan, "cc" | "mailTo" | "sendOn"> {
  const out: Pick<Plan, "cc" | "mailTo" | "sendOn"> = {};
  if (!b || typeof b !== "object") return out;
  if (b.cc !== undefined) {
    out.cc = b.cc && typeof b.cc === "object"
      && typeof b.cc.project === "string" && b.cc.project.trim()
      && typeof b.cc.sessionKey === "string" && b.cc.sessionKey.trim()
      ? { project: b.cc.project.trim(), sessionKey: b.cc.sessionKey.trim() }
      : null; // 非法形态一律丢弃（=不发）
  }
  if (b.mailTo !== undefined) {
    if (b.mailTo === null) out.mailTo = null;
    else {
      const list = String(b.mailTo).split(/[,，;；\n]/)
        .map((s: string) => s.trim())
        .filter(Boolean)
        .map((piece: string) => {
          const m = piece.match(/<\s*([^<>\s]+)\s*>/); // 容忍 Name <addr> 形态
          return (m ? m[1] : piece).trim();
        })
        .filter((addr: string) => EMAIL_RE.test(addr));
      out.mailTo = list.length ? list.join(",") : null; // 全非法 → 不发
    }
  }
  if (b.sendOn !== undefined) {
    out.sendOn = ["ok", "error", "all"].includes(b.sendOn) ? b.sendOn : "all";
  }
  return out;
}

/** Schedule fingerprint ignoring startAt/tz so a plain-text UI round-trip still matches the original anchored spec. */
function scheduleFingerprint(raw: unknown): string | null {
  const specs = parseSchedules(raw);
  if (!specs) return null;
  return JSON.stringify(specs.map((s) => {
    const core: Record<string, unknown> = { ...(s as unknown as Record<string, unknown>) };
    delete core.startAt;
    delete core.tz;
    return core;
  }));
}

/**
 * Whether two schedule values are the same for edit purposes: identical specs, or a
 * once time that the edit form round-tripped (it renders seconds, so milliseconds are lost).
 */
function sameScheduleForEdit(a: unknown, b: unknown): boolean {
  const fa = scheduleFingerprint(a), fb = scheduleFingerprint(b);
  if (fa === null || fb === null) return false;
  if (fa === fb) return true;
  const sa = parseSchedules(a), sb = parseSchedules(b);
  return !!sa && !!sb && sa.length === sb.length
    && sa.every((x, i) => x.type === "once" && sb[i].type === "once" && Math.abs(x.at - sb[i].at) < 1000);
}

/**
 * schedule 独立校验（保存校验与失焦即时校验共用同一权威逻辑，防两端漂移）。
 * 支持单值（字符串/对象）与多值（数组/多行）；parseSchedules 只归一形态，
 * 非法 cron（如 "99 99 ..."）要靠 nextRunAt 实算才能暴露。
 * 返回 null=通过，否则返回完整错误描述（含「schedule 」前缀）。
 */
function validateSchedule(raw: unknown, opts: { allowExpiredOnce?: boolean } = {}): string | null {
  const specs = parseSchedules(raw);
  if (!specs) return "schedule 无法解析：" + JSON.stringify(raw).slice(0, 80) + "（cron 示例 \"0 9 * * *\"；间隔 \"30m\"；一次性 \"+30m\"；多调度用数组/多行）";
  for (const spec of specs) {
    const next = nextRunAt(spec, Date.now());
    if (spec.type === "once") {
      // An expired one-shot is a terminal state, not an invalid input: PUT may keep it
      // while editing other fields (the plan stays manually runnable).
      if (next === null && !opts.allowExpiredOnce) return "schedule once 时间已过期：" + new Date(spec.at).toISOString();
    } else if (next === null || !Number.isFinite(next)) {
      return "schedule 无法解析：" + JSON.stringify(raw).slice(0, 80) + "（无任何可触发的未来时点）";
    }
  }
  return null;
}

function validatePlanInput(b: any, opts: { allowExpiredOnce?: boolean } = {}): string | null {  if (!b || typeof b !== "object") return "请求体必须是 JSON 对象";
  if (!b.name || !String(b.name).trim()) return "name 必填";
  const tErr = validateTriggerInput(b.trigger);
  if (tErr) return tErr;
  const schedEmpty = b.schedule === undefined || b.schedule === null || b.schedule === ""
    || (Array.isArray(b.schedule) && b.schedule.length === 0);
  // borrow plan §2.3: schedule is optional when a trigger is configured
  if (schedEmpty && !sanitizeTrigger(b)) return "schedule 必填（cron 表达式 / 间隔 \"30m\" / 一次性 \"+30m\"），或配置事件触发 trigger；多调度用数组/多行";
  if (!b.prompt || !String(b.prompt).trim()) return "prompt 必填（目标+验收标准的完整提示词）";
  if (!schedEmpty) {
    const sErr = validateSchedule(b.schedule, opts);
    if (sErr) return sErr;
  }
  // timezone：IANA 名校验
  const tz = b.timezone || b.tz;
  if (tz) {
    try { new Intl.DateTimeFormat("en-US", { timeZone: String(tz) }); }
    catch { return "timezone 非法（需 IANA 名称，如 Asia/Shanghai）：" + String(tz); }
  }
  if (b.dailyCap !== undefined && b.dailyCap !== null && (!(Number(b.dailyCap) >= 1))) return "dailyCap 需为 ≥1 的整数";
  return null;
}

// ---- trigger whitelist (borrow plan §2.3) ----

/** trigger shape validation (human-readable errors); null/none/absent = no trigger, valid. */
function validateTriggerInput(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "" || raw === "none") return null;
  if (typeof raw !== "object") return "trigger 必须是对象或 null";
  const t = raw as Record<string, any>;
  if (t.type === "fs-watch") {
    const list = Array.isArray(t.paths) ? t.paths : (typeof t.paths === "string" ? t.paths.split("\n") : []);
    const paths = list.map((s: any) => String(s).trim()).filter(Boolean);
    if (!paths.length) return "trigger.fs-watch 需至少一个绝对路径（paths 数组或多行字符串）";
    // Platform-absolute (POSIX "/…", Windows "C:\\…") — startsWith("/") would reject every Windows path.
    if (paths.some((s: string) => !pathIsAbsolute(s))) return "trigger.fs-watch paths 必须是绝对路径";
    if (paths.length > 20) return "trigger.fs-watch 最多 20 个路径";
    return null;
  }
  if (t.type === "process-exit") return null; // cmd substring filter is optional
  if (t.type === "webhook") return null;      // token is generated/kept by sanitizeTrigger
  if (t.type === "none") return null;
  return "未知 trigger.type（支持 fs-watch / process-exit / webhook / none）";
}

/** trigger whitelist: undefined = keep current (PUT merge), null = clear, otherwise normalized shape. */
function sanitizeTrigger(b: any): PlanTrigger | null | undefined {
  if (!b || typeof b !== "object") return undefined;
  const raw = b.trigger;
  if (raw === undefined) return undefined;
  if (raw === null || raw === "" || raw === "none" || (typeof raw === "object" && raw.type === "none")) return null;
  if (typeof raw !== "object") return null;
  const t = raw as Record<string, any>;
  const cd = Number(t.cooldownSec);
  // explicit 0 = cooldown off; undefined = engine applies per-type default (fs-watch 5s / process-exit 2s)
  const cooldown = Number.isFinite(cd) && cd >= 0 ? Math.floor(cd) : undefined;
  if (t.type === "fs-watch") {
    const list = Array.isArray(t.paths) ? t.paths : (typeof t.paths === "string" ? t.paths.split("\n") : []);
    const paths = [...new Set(list.map((s: any) => String(s).trim()).filter((s: string) => pathIsAbsolute(s)))].slice(0, 20);
    if (!paths.length) return null;
    const out: PlanTrigger = { type: "fs-watch", paths, cooldownSec: cooldown };
    const events = Array.isArray(t.events) ? t.events.filter((e: any) => e === "change" || e === "rename") : [];
    if (events.length) (out as any).events = events;
    if (Number.isFinite(Number(t.debounceMs))) (out as any).debounceMs = Math.max(50, Math.min(10_000, Math.floor(Number(t.debounceMs))));
    return out;
  }
  if (t.type === "process-exit") {
    return { type: "process-exit", cmd: t.cmd ? String(t.cmd).trim().slice(0, 200) || undefined : undefined, cooldownSec: cooldown };
  }
  if (t.type === "webhook") {
    // token: keep when valid (PUT must not break external callers); invalid/absent generates a new one
    const token = typeof t.token === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(t.token) ? t.token : randomUUID().replace(/-/g, "").slice(0, 24);
    return { type: "webhook", token, cooldownSec: cooldown };
  }
  return null;
}
