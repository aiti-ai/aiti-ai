/**
 * schedule-app.tsx —— ⏰调度 管理弹窗（JSX 版，方案 §7）
 *
 * 入口：顶栏 ⏰ 线图按钮（toolbar 槽）→ 弹窗（pages 槽渲染，data-ext-float 规范面板）。
 * 其他扩展委托：window.__aitiAiScheduleOpen(prefill?) 预填新建（prompt 收藏/cmd 行内 ⏰）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiUrl, extSvc, t } from "./host-shim";
// dock v3（P3 批）：显隐收口展示状态机 + 右栏停靠 face；v4 对齐分组：+ 左栏区块 face（上对齐组）
import { usePresent, DockBody, openFloat, closePanel, seedDockDefault, isSidebarDockState, sidebarZoneOf } from "@aiti-ai/ext-shared/ext-float-dock";
// dock 头工具条 v3（方案 pi-web-dock-header-toolbar-plan §2.3/§2.5）：face 声明按钮、
// 内容实现命令 + 汇报状态；未挂载时点击自动展开并排队补跑。
import {
  useDockCommands, useDockHeaderState, useDockHeaderStateOf, requestDockCommand, writeBlockCollapsed,
} from "@aiti-ai/ext-shared/ext-float-dock";
import type { DockHeaderAction } from "@aiti-ai/ext-shared/ext-float-dock";
import { uiAlert, uiConfirm } from "@aiti-ai/ext-shared/ui-dialogs";
import { extItemText, primeExtRegistry, onExtRegistryReady, currentUiLocale, extIcon } from "@aiti-ai/ext-shared/ext-display-names";

// ---------- Hook-task display name (cross-extension i18n) ----------
// Declarative hook tasks registered by other extensions carry "i18n:<key>" names, resolved against
// the DECLARING extension's own manifest ui.i18n table (shared resolver; same protocol as the host
// translateExtItemText). Legacy plain names — and historical run records already stored with the
// old Chinese text — pass through untouched.
function taskDisplayName(targetId: string | undefined, rawName: string): string {
  if (!rawName || !rawName.startsWith("i18n:")) return rawName;
  const bare = rawName.slice("i18n:".length);
  if (!targetId || !targetId.startsWith("hook:")) return bare;
  const rest = targetId.slice("hook:".length);
  const extId = rest.slice(0, rest.indexOf(":"));
  return extId ? extItemText(extId, rawName, currentUiLocale()) : bare;
}

/** 面板 itemKey（= rightFileDock 注册复合 id "aiti-ai-schedule:panel"） */
export const SCHED_KEY = "aiti-ai-schedule:panel";

const API = (p: string) => apiUrl("/api/extensions/aiti-ai-schedule" + p);

// ---------- 线图 icon（与系统内建 lucide 线条风格一致） ----------
const ICONS: Record<string, string[]> = {
  clock: ["M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z", "M12 7v5l3 3"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  maximize: ["M8 3H5a2 2 0 0 0-2 2v3", "M16 3h3a2 2 0 0 1 2 2v3", "M21 16v3a2 2 0 0 1-2 2h-3", "M3 16v3a2 2 0 0 0 2 2h3"],
  restore: ["M8 3v3a2 2 0 0 1-2 2H3", "M21 8h-3a2 2 0 0 1-2-2V3", "M3 16v3a2 2 0 0 0 2 2h3", "M16 21v-3a2 2 0 0 1 2-2h3"],
  history: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5", "M12 7v5l4 2"],
  plus: ["M5 12h14", "M12 5v14"],
  refresh: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
  check: ["M20 6 9 17l-5-5"],
  play: ["M8 5v14l11-7z"],
  pause: ["M9 4v16", "M15 4v16"],
  chat: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  bolt: ["M13 2 3 14h7l-1 8 10-12h-7l1-8z"],
  globe: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M3 12h18", "M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18z"],
  mail: ["M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z", "m22 6-10 7L2 6"],
  note: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6", "M8 13h8", "M8 17h5"],
  pencil: ["M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"],
  folder: ["M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"],
  alert: ["M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z", "M12 9v4", "M12 17h.01"],
  chevronDown: ["m6 9 6 6 6-6"],
  chevronRight: ["m9 18 6-6-6-6"],
  alarm: ["M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "M12 9v4l2 2", "M5 3 2 6", "m22 6-3-3", "M6.38 18.7 4 21", "M17.64 18.67 20 21"],
  repeat: ["m17 2 4 4-4 4", "M3 11v-1a4 4 0 0 1 4-4h14", "m7 22-4-4 4-4", "M21 13v1a4 4 0 0 1-4 4H3"],
  box: ["M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z", "m3.3 7 8.7 5 8.7-5", "M12 22V12"],
};
function Ic({ size, paths }: { size: number; paths: string[] }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {paths.map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}
/** One muted meta item: line icon + text, aligned on a single row. */
function MetaItem({ icon, title, children }: { icon?: string[]; title?: string; children?: any }) {
  return (
    <span title={title} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      {icon && <Ic size={12} paths={icon} />}{children}
    </span>
  );
}
/** Task-kind glyph in a fixed 14px slot (one icon per card, titles align across kinds):
 *  AI plan = alarm for a one-shot / repeat for recurring; extension task = the declaring
 *  extension's own icon (masked, so it takes the same muted color as the line icons). */
function KindIcon({ task }: { task: any }) {
  const isAi = task.kind === "ai";
  const once = isAi && scheduleIsOnce(task.rawSchedule);
  const extId = isAi ? "" : String(task.id || "").split(":")[0];
  const extIco = extId ? extIcon(extId) : undefined;
  const extIcoUrl = extIco && /[./]/.test(extIco) ? apiUrl("/api/extensions/" + encodeURIComponent(extId) + "/assets/" + extIco) : null;
  return (
    <span title={isAi ? t(once ? "dlg.badge.aiOnceTip" : "dlg.badge.aiRepeatTip") : t("dlg.badge.extTip")}
      style={{ width: 15, height: 15, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, alignSelf: "flex-start", marginTop: 2, color: "var(--text-muted)" }}>
      {isAi ? <Ic size={13} paths={once ? ICONS.alarm : ICONS.repeat} />
        : extIcoUrl ? <span style={{ width: 13, height: 13, background: "currentColor", WebkitMask: `url("${extIcoUrl}") center / contain no-repeat`, mask: `url("${extIcoUrl}") center / contain no-repeat` }} />
        : <Ic size={13} paths={ICONS.box} />}
    </span>
  );
}

// ---------- 小工具 ----------
async function loadPlans(): Promise<any[]> {
  const r = await fetch(API("/plans"));
  const d = await r.json();
  return d.plans || [];
}
function fmtTime(ts?: number | null): string {
  if (!ts || ts === Number.MAX_SAFE_INTEGER) return "—";
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  const hm = d.toTimeString().slice(0, 5);
  return sameDay ? t("dlg.today", { hm }) : `${d.getMonth() + 1}/${d.getDate()} ` + hm;
}
function relTime(ts?: number | null): string {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60e3) return t("time.ago", { v: Math.max(1, Math.round(diff / 1e3)) + "s" });
  if (diff < 3600e3) return t("time.ago", { v: Math.round(diff / 60e3) + "m" });
  if (diff < 86400e3) return t("time.ago", { v: Math.round(diff / 3600e3) + "h" });
  return t("time.ago", { v: Math.round(diff / 86400e3) + "d" });
}
function statusBadge(task: any): [string, string] {
  if (task.running) return [t("st.running"), "var(--accent, #3b82f6)"];
  if (!task.triggerEnabled && task.enabled) return [t("st.pendingOff"), "var(--warn, #f59e0b)"];
  if (!task.enabled) {
    if (task.autoApprove === false) return [t("st.pendingApproval"), "var(--warn, #f59e0b)"];
    // Finished one-shots / maxRuns-exhausted plans are "processed", not "disabled"
    if (task.done) return [t("st.done"), "var(--text-muted)"];
    // AI plans are paused by the user (or auto-paused after failures); hook tasks come disabled from their extension
    return task.kind === "ai" ? [t("st.paused"), "var(--text-muted)"] : [t("st.disabled"), "var(--text-muted)"];
  }
  return [t("st.enabled"), "var(--ok, #10b981)"];
}
/** Active view keeps actionable items: enabled tasks + AI plans awaiting approval.
 *  Everything else lands in the paused view (paused, failed-paused, trigger-only off) or the done view (exhausted). */
function isActionable(task: any): boolean {
  return task.enabled === true || (task.kind === "ai" && task.autoApprove === false && task.enabled === false);
}
function scheduleHuman(t: any): string { return Array.isArray(t.schedule) ? t.schedule.join(" · ") : String(t.schedule); }
/** All specs are one-shot (string "+30m" / ISO date, or {type:"once"}). */
function scheduleIsOnce(raw: any): boolean {
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length) return false;
  return list.every((one) => (one && typeof one === "object" && one.type === "once")
    || (typeof one === "string" && (/^\+\s*\d+\s*[smhd]$/i.test(one.trim()) || /^\d{4}-\d{2}-\d{2}/.test(one.trim()))));
}
/** A copied one-shot whose time has passed cannot be saved as-is: the copy form starts with an empty schedule. */
function onceScheduleExpired(task: any): boolean {
  if (!scheduleIsOnce(task?.rawSchedule)) return false;
  return task?.done === true || task?.nextRunAt === Number.MAX_SAFE_INTEGER
    || (typeof task?.nextRunAt === "number" && task.nextRunAt < Date.now());
}
/** Open a session in the host SPA (AppShell listens on this event). Standalone bridge = no channel, ignore. */
function openSessionById(id: string) {
  try { window.dispatchEvent(new CustomEvent("pi-web:open-session", { detail: { id } })); } catch { /* non-DOM env */ }
}
const btnStyle = (bg: string, color: string): React.CSSProperties => ({
  padding: "4px 10px", borderRadius: 8, fontSize: 11.5, cursor: "pointer", lineHeight: 1.3,
  background: bg, border: "1px solid var(--border)", color, fontFamily: "inherit",
});
// 头部按钮：icon 与文字必须水平并列——显式 inline-flex + 不换行 + 不被 flex 压缩
const headBtn = (bg: string, color: string): React.CSSProperties => ({
  ...btnStyle(bg, color), display: "inline-flex", alignItems: "center", gap: 4,
  whiteSpace: "nowrap", flexShrink: 0,
});
const inputStyle: React.CSSProperties = {
  padding: "4px 8px", borderRadius: 6, fontSize: 12.5, borderWidth: 1, borderStyle: "solid", borderColor: "var(--border)",
  background: "var(--bg)", color: "var(--text)", width: "100%", boxSizing: "border-box",
};

// ---------- IANA 时区列表（带 GMT 偏移，供下拉选择） ----------
const TIMEZONE_OPTIONS: { value: string; label: string }[] = (() => {
  let supported: string[] | undefined;
  try {
    supported = (Intl as any).supportedValuesOf?.("timeZone") as string[] | undefined;
  } catch { /* 老环境不认 timeZone key */ }
  if (!Array.isArray(supported) || supported.length === 0) return [];
  const now = Date.now();
  return supported.map((tz) => {
    let offset = "";
    try {
      // 必须按目标时区格式化，否则全是本机偏移
      const dtf = new Intl.DateTimeFormat("en", { timeZone: tz, timeZoneName: "shortOffset" });
      const part = dtf.formatToParts(now).find((p) => p.type === "timeZoneName");
      offset = part?.value || "";
    } catch { /* 忽略个别解析失败 */ }
    return { value: tz, label: offset && offset !== tz ? `${tz} (${offset})` : tz };
  });
})();
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
// i18n: group names (IANA names without "/" go into "Other") change with the UI language — lazy
// evaluation (module-top evaluation runs before ctx injection, so no precomputing)
const tzGroupOf = (value: string): string => (value.includes("/") ? value.slice(0, value.indexOf("/")) : t("tz.other"));
const tzGroups = (): string[] => [...new Set(TIMEZONE_OPTIONS.map((o) => tzGroupOf(o.value)))].sort();

// ---------- 时区选择器：搜索 + 按区域分组的树形下拉 ----------
function TimezonePicker({ value, onChange }: { value: string; onChange: (tz: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [rect, setRect] = useState<{ top?: number; left: number; width: number; bottom?: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const measure = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // 下方空间不足（面板约 260px 高）则向上翻
    const flip = r.bottom + 264 > window.innerHeight && r.top > 264;
    setRect(flip ? { bottom: window.innerHeight - r.top + 4, left: r.left, width: Math.max(r.width, 280) }
      : { top: r.bottom + 4, left: r.left, width: Math.max(r.width, 280) });
  }, []);

  // 点外部关闭（触发框 + 面板都不在内才关；面板已 portal 到 fixed 定位、不在 wrap 内）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!wrapRef.current?.contains(t) && !panelRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // 打开时测量定位；滚动/缩窗跟随重算（fixed 定位不随祖先滚动）
  useEffect(() => {
    if (!open) return;
    measure();
    const opts = { capture: true } as AddEventListenerOptions;
    window.addEventListener("scroll", measure, opts);
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, opts);
      window.removeEventListener("resize", measure);
    };
  }, [open, measure]);

  // 打开时：默认只展开本机/当前值所在区域，其余折叠
  useEffect(() => {
    if (!open) return;
    const keep = [LOCAL_TZ.split("/")[0], value.split("/")[0]].filter(Boolean);
    setCollapsed(new Set(tzGroups().filter((g) => !keep.includes(g))));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const q = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const map = new Map<string, { value: string; leaf: string; suffix: string }[]>();
    for (const o of TIMEZONE_OPTIONS) {
      if (q && !o.value.toLowerCase().includes(q)) continue;
      const slash = o.value.indexOf("/");
      const group = tzGroupOf(o.value);
      const leaf = slash === -1 ? o.value : o.value.slice(slash + 1);
      if (!map.has(group)) map.set(group, []);
      map.get(group)!.push({ value: o.value, leaf, suffix: o.label.slice(o.value.length) });
    }
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }, [q]);

  const hasExact = q.length > 0 && TIMEZONE_OPTIONS.some((o) => o.value.toLowerCase() === q);
  const pick = (tz: string) => { onChange(tz); setOpen(false); setQuery(""); };
  const curLabel = value
    ? TIMEZONE_OPTIONS.find((o) => o.value === value)?.label || value
    : t("tz.defaultLocal", { tz: LOCAL_TZ ? ` · ${LOCAL_TZ}` : "" });

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <style>{`.tz-row:hover{background:var(--bg-hover)}`}</style>
      <div role="button" tabIndex={0}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (e.key === "Enter") setOpen(!open); }}
        style={{ ...inputStyle, cursor: "pointer", display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{curLabel}</span>
        <span style={{ color: "var(--text-muted)", flexShrink: 0, display: "inline-flex" }}><Ic size={12} paths={open ? ICONS.chevronDown : ICONS.chevronRight} /></span>
      </div>
      {open && rect && (
        <div ref={panelRef} style={{ position: "fixed", zIndex: 2147483300,
          top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width,
          background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6,
          boxShadow: "0 8px 24px rgba(0,0,0,.3)" }}>
          <input autoFocus placeholder={t("tz.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { setOpen(false); return; }
              if (e.key !== "Enter") return;
              if (hasExact) {
                pick(TIMEZONE_OPTIONS.find((o) => o.value.toLowerCase() === q)!.value);
              } else if (q) {
                pick(query.trim()); // 自定义 IANA 名兜底
              }
            }}
            style={{ ...inputStyle, border: "none", borderBottom: "1px solid var(--border)", borderRadius: "6px 6px 0 0" }} />
          <div style={{ maxHeight: 220, overflowY: "auto" }}>
            {/* 首项：缺省 */}
            <div className="tz-row" onClick={() => pick("")}
              style={{ padding: "4px 8px", fontSize: 12, cursor: "pointer", color: "var(--text-muted)", fontWeight: !value ? 600 : undefined }}>
              {t("tz.defaultLocal", { tz: LOCAL_TZ ? ` · ${LOCAL_TZ}` : "" })}
            </div>
            {/* 编辑旧任务存了列表外的值——保底展示 */}
            {value && !TIMEZONE_OPTIONS.some((o) => o.value === value) && (
              <div className="tz-row" onClick={() => pick(value)}
                style={{ padding: "4px 8px", fontSize: 12, cursor: "pointer", fontWeight: 600 }}>
                {t("tz.current", { v: value })}
              </div>
            )}
            {groups.map(([group, items]) => {
              const isOpen = q.length > 0 || !collapsed.has(group);
              return (
                <div key={group}>
                  <div className="tz-row" onClick={() => setCollapsed((s) => { const n = new Set(s); isOpen ? n.add(group) : n.delete(group); return n; })}
                    style={{ padding: "4px 8px", fontSize: 11.5, fontWeight: 600, cursor: "pointer",
                      color: "var(--text-muted)", display: "flex", gap: 4, alignItems: "center",
                      borderTop: "1px solid var(--border)" }}>
                    <span style={{ fontSize: 9 }}>{isOpen ? "▾" : "▸"}</span>
                    <span style={{ flex: 1 }}>{group}</span>
                    <span style={{ opacity: 0.6 }}>{items.length}</span>
                  </div>
                  {isOpen && items.map((it) => (
                    <div key={it.value} className="tz-row" onClick={() => pick(it.value)}
                      style={{ padding: "4px 8px 4px 22px", fontSize: 12, cursor: "pointer",
                        fontWeight: value === it.value ? 600 : undefined }}>
                      {it.leaf}<span style={{ color: "var(--text-muted)", marginLeft: 6 }}>{it.suffix}</span>
                    </div>
                  ))}
                </div>
              );
            })}
            {groups.length === 0 && (
              <div style={{ padding: "8px", fontSize: 12, color: "var(--text-muted)" }}>
                {t("tz.noMatch", { q: query.trim() })}
              </div>
            )}
          </div>
          {!hasExact && q.length > 0 && (
            <div className="tz-row" onClick={() => pick(query.trim())}
              style={{ padding: "5px 8px", fontSize: 11.5, cursor: "pointer", color: "var(--text-muted)",
                borderTop: "1px solid var(--border)", borderRadius: "0 0 6px 6px" }}>
              {t("tz.useCustom", { q: query.trim() })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- 调度输入即时校验工具（本地逐行镜像 parseSchedules/parseCron 语义；服务端 /plans/validate 权威兜底） ----------
const SCHED_DOW_ALIAS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
// i18n: schedule segment names change with the UI language — lazy lookup (module-top evaluation runs before ctx injection)
const SEG_KEYS = ["sec", "min", "hour", "day", "mon", "dow"] as const;
const segLabel = (i: number): string => t("seg." + (SEG_KEYS[i] ?? "sec"));
function schedDowNum(v: string): number {
  const t = v.trim().toLowerCase();
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return SCHED_DOW_ALIAS[t.slice(0, 3)] ?? NaN;
}
function schedFieldOk(field: string, min: number, max: number): string | null {
  for (const part of field.split(",")) {
    let p = part.trim();
    let step = 1;
    const slash = p.indexOf("/");
    if (slash >= 0) {
      step = parseInt(p.slice(slash + 1), 10);
      if (!Number.isFinite(step) || step <= 0) return t("err.step");
      p = p.slice(0, slash);
    }
    if (!p) return t("err.empty");
    if (p === "*") continue;
    let lo: number, hi: number;
    const dash = p.indexOf("-");
    if (dash >= 0) { lo = schedDowNum(p.slice(0, dash)); hi = schedDowNum(p.slice(dash + 1)); }
    else { lo = hi = schedDowNum(p); if (slash >= 0) hi = max; } // "5/" = 从 5 起步进
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < min || hi > max || lo > hi) {
      return t("err.range", { min, max });
    }
  }
  return null;
}
/** 单行调度本地校验：null=通过，否则返回错误描述（与服务端 parseSchedule 语义对齐） */
function validateSchedRow(row: string): string | null {
  const s = row.trim();
  if (!s) return null;                        // 空行忽略
  if (/^\+\s*\d+\s*[smhd]$/i.test(s)) return null; // 相对一次性 +30m/+2h
  if (/^\d+\s*[smhd]?$/i.test(s)) return null;      // 间隔 30m/2h/90s
  if (schedIsIso(s)) return null;                     // ISO 一次性 2026-09-10 09:00:00
  const seg = s.split(/\s+/);
  if (seg.length !== 5 && seg.length !== 6) return t("err.segCount", { n: seg.length });
  const six = seg.length === 6;
  const ranges: [number, number][] = six ? [[0, 59], [0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] : [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  for (let i = 0; i < seg.length; i++) {
    const e = schedFieldOk(seg[i], ranges[i][0], ranges[i][1]);
    if (e) return t("err.seg", { n: i + 1, seg: segLabel(i + (six ? 0 : 1)), msg: e });
  }
  return null;
}
/** 一次性 ISO 时间（严格形态，与服务端 parseSchedule 对齐）：2026-09-10 / 2026-09-10 09:00:00 等 */
function schedIsIso(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}([T ]\d{2}(:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(s.trim());
}
// i18n: one-shot picker — explicit checkbox + datetime input write an absolute ISO schedule into the textarea
const ONCE_REL_RE = /^\+\s*(\d+)\s*([smhd])$/i;
/** One-shot text forms: relative "+30m" or absolute ISO datetime. */
function isOnceSchedText(s: string): boolean { return ONCE_REL_RE.test(s.trim()) || schedIsIso(s); }
/** datetime-local value (minutes precision) for an epoch ms. */
function toLocalInputValue(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** Prefill the one-shot picker from a raw schedule (ISO → its time; "+30m" → now+offset; else empty). */
function initialOnceAtValue(raw: unknown): string {
  const txt = scheduleToText(raw);
  if (schedIsIso(txt)) return txt.trim().replace(" ", "T").slice(0, 16);
  const rel = ONCE_REL_RE.exec(txt.trim());
  if (rel) {
    const mult: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
    return toLocalInputValue(Date.now() + Number(rel[1]) * mult[rel[2].toLowerCase()]);
  }
  return "";
}
/** rawSchedule 归一还原为多行文本（对象形态 → 可读字符串，杜绝 String(对象) 出现 "[object Object]"） */
function scheduleToText(raw: unknown): string {
  if (Array.isArray(raw)) return raw.map((x) => scheduleToText(x)).filter(Boolean).join("\n");
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const o = raw as any;
    if (typeof o.expr === "string") return o.expr;                                        // {type:"cron",expr} / {expr}
    const sec = o.everySec || o.intervalSec;
    if (sec !== undefined && sec !== null && sec !== "") return String(sec) + "s";        // {type:"interval",everySec} / {everySec}
    if (o.type === "once" || o.at !== undefined) {                                        // {type:"once",at} / {at}
      const at = typeof o.at === "number" ? o.at : Date.parse(String(o.at));
      if (Number.isFinite(at)) {
        const d = new Date(at);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      }
      return String(o.at);
    }
  }
  return String(raw ?? "");
}

// ---------- 调度语法帮助浮层（调度行 ? 按钮：点外关闭 + 上下翻转，说明 cron/多行） ----------
const SH_ROW: React.CSSProperties = { display: "flex", gap: 8, alignItems: "center" };
const SH_K: React.CSSProperties = { width: 78, flexShrink: 0, fontFamily: "monospace", background: "var(--bg-subtle, rgba(0,0,0,.05))", borderRadius: 4, padding: "0 6px", textAlign: "center", color: "var(--text)" };
const SH_V: React.CSSProperties = { flex: 1, color: "var(--text-muted)" };
function SchedHelp() {
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<{ top?: number; left: number; bottom?: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const measure = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const flip = r.bottom + 380 > window.innerHeight && r.top > 380;
    setRect(flip ? { bottom: window.innerHeight - r.top + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 460)) }
      : { top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 460)) });
  }, []);

  // 点外部关闭（触发按钮 + 面板都不在内才关；面板 fixed 定位不在按钮内）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!btnRef.current?.contains(t) && !panelRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  // 打开时测量定位；滚动/缩窗跟随重算
  useEffect(() => {
    if (!open) return;
    measure();
    const opts = { capture: true } as AddEventListenerOptions;
    window.addEventListener("scroll", measure, opts);
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, opts);
      window.removeEventListener("resize", measure);
    };
  }, [open, measure]);

  return (
    <>
      <button ref={btnRef} type="button" title={t("sh.titleAttr")}
        onClick={() => setOpen(!open)}
        style={{ width: 20, height: 20, borderRadius: 999, border: "1px solid var(--border)",
          background: "var(--bg-subtle, transparent)", color: "var(--text-muted)", cursor: "pointer",
          fontSize: 11.5, lineHeight: 1, padding: 0, flexShrink: 0, marginTop: 1 }}>?</button>
      {open && rect && (
        <div ref={panelRef} style={{ position: "fixed", zIndex: 2147483300,
          top: rect.top, bottom: rect.bottom, left: rect.left, width: 476, maxWidth: "92vw",
          background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6,
          boxShadow: "0 8px 24px rgba(0,0,0,.3)", padding: 10, fontSize: 12, lineHeight: 1.55,
          display: "flex", flexDirection: "column", gap: 6, color: "var(--text)" }}>
          <div style={{ fontWeight: 600, fontSize: 12.5 }}>{t("sh.title")}</div>
          <div style={{ color: "var(--text-muted)" }}>
            {t("sh.cronHead")}
            <div style={SH_ROW}><span style={SH_K}>{t("sh.k.min")}</span><span style={SH_V}>{t("sh.f.min")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>{t("sh.k.hour")}</span><span style={SH_V}>{t("sh.f.hour")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>{t("sh.k.day")}</span><span style={SH_V}>{t("sh.f.day")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>{t("sh.k.month")}</span><span style={SH_V}>{t("sh.f.month")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>{t("sh.k.dow")}</span><span style={SH_V}>{t("sh.f.dow")}</span></div>
            <div style={{ marginTop: 2 }}>{t("sh.symbols")}</div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ color: "var(--text-muted)" }}>{t("sh.examples")}</span>
            <div style={SH_ROW}><span style={SH_K}>0 9 * * *</span><span style={SH_V}>{t("sh.ex.9am")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>*/5 * * * *</span><span style={SH_V}>{t("sh.ex.5m")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>30 6,18 * * *</span><span style={SH_V}>{t("sh.ex.twice")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>0 9 * * 1-5</span><span style={SH_V}>{t("sh.ex.workday")}</span></div>
            <div style={SH_ROW}><span style={SH_K}>0 10 * * 0,6</span><span style={SH_V}>{t("sh.ex.weekend")}</span></div>
          </div>
          <div style={{ color: "var(--text-muted)" }}>{t("sh.others")}</div>
          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 6, color: "var(--text-muted)" }}>{t("sh.multi")}</div>
        </div>
      )}
    </>
  );
}

// ---------- 模型下拉选择器（对齐 pi-web ModelSelector「新建 session 同款」：provider 分组 + 搜索过滤 + 缺省/默认模型 + 可用性提示点） ----------
// i18n: availability hint-point copy changes with the UI language — lazy key-table lookup (module-top evaluation runs before ctx injection)
const AVAIL_DOT: Record<string, [string, string]> = {
  ok: ["var(--ok, #10b981)", "md.ok"],
  rl: ["var(--warn, #f59e0b)", "md.rl"],
  err: ["var(--danger, #ef4444)", "md.err"],
  unprobed: ["#9ca3af", "md.unprobed"],
};
function ModelDot({ avail }: { avail?: string }) {
  if (!avail || !AVAIL_DOT[avail]) return null;
  const [color, tipKey] = AVAIL_DOT[avail];
  return <span title={t(tipKey)} style={{ width: 7, height: 7, borderRadius: 999, background: color, flexShrink: 0, display: "inline-block" }} />;
}

function ModelPicker({ value, onChange, cwd }: { value: string; onChange: (v: string) => void; cwd?: string }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [list, setList] = useState<{ id: string; name: string; provider: string; avail?: string }[] | null>(null);
  const [defaultModel, setDefaultModel] = useState<string>("");
  const [err, setErr] = useState("");
  const [rect, setRect] = useState<{ top?: number; left: number; width: number; bottom?: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const loadedCwdRef = useRef<string | null>(null);

  const measure = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const flip = r.bottom + 304 > window.innerHeight && r.top > 304;
    setRect(flip ? { bottom: window.innerHeight - r.top + 4, left: r.left, width: Math.max(r.width, 340) }
      : { top: r.bottom + 4, left: r.left, width: Math.max(r.width, 340) });
  }, []);

  // 打开时按 cwd 拉模型列表（pi-web 前台 POST /api/models，返回全量 modelList 含 provider/name/avail；同 cwd 缓存，换 cwd 重拉）
  useEffect(() => {
    if (!open) return;
    const key = cwd ?? "";
    if (list !== null && loadedCwdRef.current === key) return;
    let alive = true;
    setErr("");
    fetch(apiUrl("/api/models"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(key ? { cwd: key } : {}),
    }).then((r) => r.json()).then((d) => {
      if (!alive) return;
      if (Array.isArray(d.modelList)) {
        setList(d.modelList.map((m: any) => ({ id: m.id, name: m.name, provider: m.provider, avail: m.avail })));
        setDefaultModel(d.defaultModel ? `${d.defaultModel.provider}/${d.defaultModel.modelId}` : "");
        loadedCwdRef.current = key;
      } else {
        setErr(String(d.error || t("mp.loadErr")));
      }
    }).catch((e) => { if (alive) setErr(String(e?.message || e)); });
    return () => { alive = false; };
  }, [open, cwd, list]);

  // 点外部关闭（触发框 + 面板都不在内才关；面板 fixed 定位不在 wrap 内）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!wrapRef.current?.contains(t) && !panelRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  // 打开时测量定位；滚动/缩窗跟随重算
  useEffect(() => {
    if (!open) return;
    measure();
    const opts = { capture: true } as AddEventListenerOptions;
    window.addEventListener("scroll", measure, opts);
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, opts);
      window.removeEventListener("resize", measure);
    };
  }, [open, measure]);

  const q = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const map = new Map<string, { id: string; name: string; provider: string; avail?: string }[]>();
    for (const m of list || []) {
      if (q && !`${m.name}\u0000${m.id}\u0000${m.provider}`.toLowerCase().includes(q)) continue;
      if (!map.has(m.provider)) map.set(m.provider, []);
      map.get(m.provider)!.push(m);
    }
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }, [list, q]);
  const showSearch = (list?.length ?? 0) > 8;

  // 同名模型出现在多个 provider（如多个 provider 都列同名 id）——名称后追加 provider 小字防点错（对齐 ModelSelector ambiguous 标注）
  const ambiguous = useMemo(() => {
    const byName = new Map<string, Set<string>>();
    for (const m of list || []) {
      if (!byName.has(m.name)) byName.set(m.name, new Set());
      byName.get(m.name)!.add(m.provider);
    }
    const out = new Set<string>();
    for (const [n, ps] of byName) if (ps.size > 1) out.add(n);
    return out;
  }, [list]);

  const pick = (v: string) => { onChange(v); setOpen(false); setQuery(""); };
  const cur = list?.find((m) => `${m.provider}/${m.id}` === value);
  const labelOf = (m: { id: string; name: string; provider: string }) => (m.name && m.name !== m.id ? m.name : m.id);
  const defaults = defaultModel ? t("mp.defaultWith", { m: defaultModel }) : t("mp.default");

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <style>{`.mp-row:hover{background:var(--bg-hover)}`}</style>
      <div role="button" tabIndex={0}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === "ArrowDown") setOpen(true); }}
        title={value || defaults}
        style={{ ...inputStyle, cursor: "pointer", display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {value ? (cur ? labelOf(cur) : value) : defaults}
        </span>
        {value && (
          <span title={t("mp.clearTip")} onClick={(e) => { e.stopPropagation(); onChange(""); }}
            style={{ color: "var(--text-muted)", flexShrink: 0, cursor: "pointer", fontSize: 11, lineHeight: 1, display: "inline-flex" }}><Ic size={11} paths={ICONS.x} /></span>
        )}
        <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>{open ? "▾" : "▸"}</span>
      </div>
      {open && rect && (
        <div ref={panelRef} style={{ position: "fixed", zIndex: 2147483300,
          top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width,
          background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6,
          boxShadow: "0 8px 24px rgba(0,0,0,.3)", display: "flex", flexDirection: "column" }}>
          {showSearch && (
            <input autoFocus placeholder={t("mp.search")} value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}
              style={{ ...inputStyle, border: "none", borderBottom: "1px solid var(--border)", borderRadius: "6px 6px 0 0", flexShrink: 0 }} />
          )}
          <div style={{ maxHeight: 264, overflowY: "auto" }}>
            {list === null && !err && <div style={{ padding: 8, fontSize: 12, color: "var(--text-muted)" }}>{t("ui.loading")}</div>}
            {err && <div style={{ padding: 8, fontSize: 12, color: "var(--danger, #ef4444)" }}>{err}</div>}
            {list !== null && (
              <>
                <div className="mp-row" onClick={() => pick("")}
                  style={{ padding: "5px 8px", fontSize: 12, cursor: "pointer", color: "var(--text-muted)",
                    fontWeight: !value ? 600 : undefined }}>
                  {defaults}
                </div>
                {value && !cur && (
                  <div className="mp-row" onClick={() => pick(value)} title={value}
                    style={{ padding: "5px 8px", fontSize: 12, cursor: "pointer", fontWeight: 600, borderTop: "1px solid var(--border)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {t("mp.stale", { v: value })}
                  </div>
                )}
                {groups.map(([provider, items]) => (
                  <div key={provider}>
                    <div style={{ padding: "4px 8px", fontSize: 11, fontWeight: 600, color: "var(--text-muted)", borderTop: "1px solid var(--border)" }}>
                      {provider}
                    </div>
                    {items.map((m) => (
                      <div key={`${m.provider}/${m.id}`} className="mp-row" onClick={() => pick(`${m.provider}/${m.id}`)}
                        title={`${m.provider}/${m.id}`}
                        style={{ padding: "3px 8px 3px 16px", fontSize: 12, cursor: "pointer", display: "flex", alignItems: "center", gap: 6,
                          fontWeight: value === `${m.provider}/${m.id}` ? 600 : undefined }}>
                        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {labelOf(m)}
                          {ambiguous.has(m.name) && <span style={{ color: "var(--text-muted)", fontSize: 10, fontWeight: 400 }}> · {m.provider}</span>}
                        </span>
                        {m.name !== m.id && (
                          <span style={{ color: "var(--text-muted)", fontSize: 10.5, flexShrink: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "40%" }}>{m.id}</span>
                        )}
                        <ModelDot avail={m.avail} />
                      </div>
                    ))}
                  </div>
                ))}
                {groups.length === 0 && (
                  <div style={{ padding: 8, fontSize: 12, color: "var(--text-muted)" }}>
                    {q ? t("mp.noMatch") : t("mp.none")}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- 搜索选择浮层（引用区通用；交互模式与 TimezonePicker 同款：fixed 定位 + 点外关闭 + 上下翻转） ----------
export interface PickerItem { key: string; main: string; sub?: string; title?: string }

function RefPicker({ anchor, placeholder, loadItems, onPick, onClose }: {
  anchor: React.RefObject<HTMLElement | null>;
  placeholder: string;
  loadItems: (q: string) => Promise<PickerItem[]>;
  onPick: (it: PickerItem) => void;
  onClose: () => void;
}) {
  const [rect, setRect] = useState<{ top?: number; left: number; bottom?: number } | null>(null);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<PickerItem[] | null>(null);
  const [err, setErr] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);

  const measure = useCallback(() => {
    const el = anchor.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // 浮层宽 420、最大高约 300：下方空间不足则向上翻
    const flip = r.bottom + 304 > window.innerHeight && r.top > 304;
    setRect(flip ? { bottom: window.innerHeight - r.top + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 436)) }
      : { top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 436)) });
  }, [anchor]);

  // 点外关闭 / 滚动缩窗跟随
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!panelRef.current?.contains(t) && !anchor.current?.contains(t)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [onClose, anchor]);
  useEffect(() => {
    measure();
    const opts = { capture: true } as AddEventListenerOptions;
    window.addEventListener("scroll", measure, opts);
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, opts);
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  // 防抖加载（doc-center 走服务端 FTS；prompts/cmd 本地过滤也走同接口）
  useEffect(() => {
    let alive = true;
    setErr("");
    const t = setTimeout(() => {
      loadItems(query).then((its) => { if (alive) setItems(its); })
        .catch((e) => { if (alive) { setItems([]); setErr(String(e?.message || e)); } });
    }, 180);
    return () => { alive = false; clearTimeout(t); };
  }, [query, loadItems]);

  const pick = (it: PickerItem) => { onPick(it); onClose(); };
  return (
    <div ref={panelRef} style={{ position: "fixed", zIndex: 2147483300,
      top: rect?.top, bottom: rect?.bottom, left: rect?.left ?? 8, width: 420, maxWidth: "92vw",
      background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6,
      boxShadow: "0 8px 24px rgba(0,0,0,.3)", display: "flex", flexDirection: "column" }}>
      <style>{`.ref-row:hover{background:var(--bg-hover)}`}</style>
      <input autoFocus placeholder={placeholder} value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") { onClose(); return; }
          if (e.key === "Enter" && items && items.length > 0) pick(items[0]);
        }}
        style={{ ...inputStyle, border: "none", borderBottom: "1px solid var(--border)", borderRadius: "6px 6px 0 0", flexShrink: 0 }} />
      <div style={{ maxHeight: 264, overflowY: "auto" }}>
        {items === null && <div style={{ padding: 8, fontSize: 12, color: "var(--text-muted)" }}>{t("ui.loading")}</div>}
        {err && items !== null && items.length === 0 && <div style={{ padding: 8, fontSize: 12, color: "var(--danger, #ef4444)" }}>{err}</div>}
        {!err && items !== null && items.length === 0 && (
          <div style={{ padding: 8, fontSize: 12, color: "var(--text-muted)" }}>{t("ui.noMatch")}</div>
        )}
        {items !== null && items.map((it) => (
          <div key={it.key} className="ref-row" onClick={() => pick(it)}
            title={it.title || it.main}
            style={{ padding: "5px 8px", fontSize: 12, cursor: "pointer", display: "flex", flexDirection: "column", gap: 1 }}>
            <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.main}</span>
            {it.sub && <span style={{ fontSize: 10.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.sub}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- cc-connect 通道两级选择器（集成方案 §4.4：数据源走同源 /cc/* 代理，禁直连 9820） ----------
function CcChannelPicker({ anchor, onPick, onClose }: {
  anchor: React.RefObject<HTMLElement | null>;
  onPick: (project: string, sessionKey: string, label: string) => void;
  onClose: () => void;
}) {
  const [rect, setRect] = useState<{ top?: number; left: number; bottom?: number } | null>(null);
  const [projects, setProjects] = useState<any[] | null>(null);
  const [project, setProject] = useState("");
  const [sessions, setSessions] = useState<any[] | null>(null);
  const [err, setErr] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);

  const measure = useCallback(() => {
    const el = anchor.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const flip = r.bottom + 320 > window.innerHeight && r.top > 320;
    setRect(flip ? { bottom: window.innerHeight - r.top + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 492)) }
      : { top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 492)) });
  }, [anchor]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!panelRef.current?.contains(t) && !anchor.current?.contains(t)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [onClose, anchor]);
  useEffect(() => {
    measure();
    const opts = { capture: true } as AddEventListenerOptions;
    window.addEventListener("scroll", measure, opts);
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, opts);
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  useEffect(() => {
    fetch(API("/cc/projects")).then((r) => r.json()).then((d) => {
      if (d.ok) setProjects(d.projects || []);
      else setErr(String(d.error || t("cc.projErr")));
    }).catch((e) => setErr(String(e?.message || e)));
  }, []);
  useEffect(() => {
    if (!project) return;
    setSessions(null);
    // `project` is a cc-connect project identifier (e.g. "aiti-ai"), not a local filesystem
    // path; the request is proxied to the cc-connect service, not the filesystem.  url-path-ok-next
    fetch(API("/cc/sessions?project=" + encodeURIComponent(project))).then((r) => r.json()).then((d) => {
      if (d.ok) setSessions(d.sessions || []);
      else setErr(String(d.error || t("cc.sessErr")));
    }).catch((e) => setErr(String(e?.message || e)));
  }, [project]);

  const projBtn = (name: string) => ({
    padding: "2px 10px", borderRadius: 999, fontSize: 11.5, cursor: "pointer",
    border: "1px solid " + (project === name ? "#3b82f6" : "var(--border)"),
    background: project === name ? "rgba(59,130,246,.12)" : "transparent",
    color: project === name ? "#60a5fa" : "var(--text-muted)",
  });
  const sessionLabel = (s: any) => [s.platform, s.user_name, s.chat_name].filter(Boolean).join(" · ");
  return (
    <div ref={panelRef} style={{ position: "fixed", zIndex: 2147483300,
      top: rect?.top, bottom: rect?.bottom, left: rect?.left ?? 8, width: 480, maxWidth: "92vw",
      background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6,
      boxShadow: "0 8px 24px rgba(0,0,0,.3)", display: "flex", flexDirection: "column", gap: 6, padding: 8 }}>
      <style>{`.ref-row:hover{background:var(--bg-hover)}`}</style>
      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("cc.projects")}</div>
      {err && <div style={{ fontSize: 11.5, color: "var(--danger, #ef4444)" }}>{err}</div>}
      {projects === null && !err && <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("ui.loading")}</div>}
      {projects !== null && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {projects.map((p: any) => (
            <button key={p.name} style={projBtn(p.name)} onClick={() => setProject(p.name)}>
              {p.name}{p.sessions_count ? ` (${p.sessions_count})` : ""}
            </button>
          ))}
          {projects.length === 0 && <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{t("cc.none")}</span>}
        </div>
      )}
      <div style={{ fontSize: 11, color: "var(--text-muted)", borderTop: "1px solid var(--border)", paddingTop: 6 }}>
        {t("cc.sessions", { p: project ? " · " + project : "" })}
      </div>
      <div style={{ maxHeight: 210, overflowY: "auto" }}>
        {!project && <div style={{ padding: 4, fontSize: 12, color: "var(--text-muted)" }}>{t("cc.pickFirst")}</div>}
        {project && sessions === null && <div style={{ padding: 4, fontSize: 12, color: "var(--text-muted)" }}>{t("ui.loading")}</div>}
        {project && sessions !== null && sessions.length === 0 && (
          <div style={{ padding: 4, fontSize: 12, color: "var(--text-muted)" }}>{t("cc.empty")}</div>
        )}
        {project && sessions !== null && sessions.map((s: any) => (
          <div key={s.session_key} className="ref-row"
            onClick={() => onPick(project, s.session_key, sessionLabel(s))}
            title={s.session_key}
            style={{ padding: "5px 8px", fontSize: 12, cursor: "pointer", display: "flex", flexDirection: "column", gap: 1, borderBottom: "1px solid var(--border)" }}>
            <span style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden" }}>
              {s.active && <span style={{ width: 6, height: 6, borderRadius: 999, background: "var(--ok, #10b981)", flexShrink: 0 }} />}
              <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{sessionLabel(s)}</span>
            </span>
            {s.last_message?.content && (
              <span style={{ fontSize: 10.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {String(s.last_message.content).slice(0, 80)}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- 编辑表单（新建/编辑共用；initial 来自列表条目或预填） ----------
function EditForm({ initial, onDone, onOpenHistory }: { initial: any; onDone: (saved: boolean) => void; onOpenHistory?: () => void }) {
  // __copy = prefill from an existing task but POST a new plan (no id, no history tabs).
  const isCopy = initial?.__copy === true;
  const isEdit = !isCopy && !!initial?.id && initial?.kind === "ai";
  const expiredOnce = isCopy && onceScheduleExpired(initial);
  const [name, setName] = useState<string>(initial?.name || "");
  const [sched, setSched] = useState<string>(expiredOnce ? "" : scheduleToText(initial?.rawSchedule ?? ""));
  const [schedErr, setSchedErr] = useState<string>("");
  // Explicit one-shot mode: checkbox + datetime picker write an absolute ISO schedule into the textarea.
  const [onceMode, setOnceMode] = useState<boolean>(() => expiredOnce || isOnceSchedText(sched));
  const [onceAt, setOnceAt] = useState<string>(() => (expiredOnce ? "" : initialOnceAtValue(initial?.rawSchedule)));
  /** Write the picked time into the schedule textarea as an absolute ISO one-shot; past times flag an error. */
  const applyOnceAt = (v: string) => {
    setOnceAt(v);
    if (!v) return;
    const ms = new Date(v).getTime();
    if (!Number.isFinite(ms)) return;
    setSched(toLocalInputValue(ms).replace("T", " "));
    setSchedErr(ms <= Date.now() ? t("ed.oncePast") : "");
  };
  const toggleOnce = (on: boolean) => {
    setOnceMode(on);
    if (on) applyOnceAt(onceAt || toLocalInputValue(Date.now() + 36e5));
    else if (isOnceSchedText(sched)) { setSched(""); setSchedErr(""); }
  };
  const schedTimer = useRef<any>(null);
  // 失焦即时校验：本地逐行给即时反馈（含行号），本地全过再调服务端权威兜底（防抖）
  const checkSched = useCallback(() => {
    const lines = sched.split("\n").map((x) => x.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const e = validateSchedRow(lines[i]);
      if (e) { setSchedErr(t("err.line", { n: i + 1, msg: e })); return; }
    }
    if (lines.length === 0) { setSchedErr(""); return; }
    clearTimeout(schedTimer.current);
    schedTimer.current = setTimeout(async () => {
      try {
        const r = await fetch(API("/plans/validate"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ schedule: lines.length === 1 ? lines[0] : lines }),
        });
        const d = await r.json();
        setSchedErr(d.ok ? "" : String(d.error || t("ed.validateFail")) + t("ed.fixSuffix"));
      } catch { /* 网络异常静默——保存时服务端仍会兜底 */ }
    }, 300);
  }, [sched]);
  const [prompt, setPrompt] = useState<string>(initial?.prompt || "");
  const [mode, setMode] = useState<string>(initial?.mode || "auto");
  const [cwd, setCwd] = useState<string>(initial?.cwd || "");
  const [model, setModel] = useState<string>(initial?.model || "");
  const [notify, setNotify] = useState<boolean>(initial?.notify === true);
  // Task memory / self-management (run context §3.1): memory is injected into every run, the
  // switch only controls the self-management token (a run may rewrite prompt/memory).
  const [memory, setMemory] = useState<string>(initial?.memory || "");
  const [selfEvolve, setSelfEvolve] = useState<boolean>(initial?.selfEvolve !== false);
  const [maxRuns, setMaxRuns] = useState<string>(initial?.maxRuns ? String(initial.maxRuns) : "");
  const [dailyCap, setDailyCap] = useState<string>(initial?.dailyCap ? String(initial.dailyCap) : "");
  const [timezone, setTimezone] = useState<string>(initial?.timezone || "");
  // 引用区（集成方案 §4.1）：📌 收藏 / ⚡ 命令 / 📄 文档 搜索选择浮层
  const [picker, setPicker] = useState<null | "prompt" | "cmd" | "doc">(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const refBtnRef = useRef<HTMLDivElement>(null);
  const ccBtnRef = useRef<HTMLDivElement>(null);
  const promptsCache = useRef<any[] | null>(null);
  const cmdsCache = useRef<any[] | null>(null);
  // 结果送达（集成方案 §4.2）：cc 两级选择 + 邮箱 + 发送条件
  const [ccProject, setCcProject] = useState<string>(initial?.cc?.project || "");
  const [ccSessionKey, setCcSessionKey] = useState<string>(initial?.cc?.sessionKey || "");
  const [ccLabel, setCcLabel] = useState<string>("");
  const [ccOpen, setCcOpen] = useState(false);
  const [mailTo, setMailTo] = useState<string>(initial?.mailTo || "");
  const [sendOn, setSendOn] = useState<string>(initial?.sendOn || "all");
  // Event trigger (borrow plan §2.3): can coexist with schedule; schedule optional when trigger is set
  const trig0 = initial?.trigger || null;
  const [trigType, setTrigType] = useState<string>(trig0?.type || "none");
  const [trigPaths, setTrigPaths] = useState<string>(Array.isArray(trig0?.paths) ? trig0.paths.join("\n") : "");
  const [trigCmd, setTrigCmd] = useState<string>(trig0?.cmd || "");
  const [trigDebounce, setTrigDebounce] = useState<string>(trig0?.debounceMs ? String(trig0.debounceMs) : "");
  const [trigCooldown, setTrigCooldown] = useState<string>(trig0?.cooldownSec !== undefined && trig0?.cooldownSec !== null ? String(trig0.cooldownSec) : "");
  const [busy, setBusy] = useState(false);
  // Existing AI plans split history into its own tabs (keeps the settings form short).
  const [tab, setTab] = useState<"form" | "runs" | "edits">("form");
  // Read-only run/edit records for an existing plan (visible while editing; the full panel has filtering).
  const [records, setRecords] = useState<any[] | null>(null);
  const [edits, setEdits] = useState<any[] | null>(null);
  useEffect(() => {
    if (!initial?.id || initial?.kind !== "ai" || initial?.__copy) return;
    let alive = true;
    fetch(API("/runs?targetId=" + encodeURIComponent("plan:" + initial.id) + "&limit=20"))
      .then((r) => r.json()).then((d) => { if (alive) setRecords(d.runs || []); }).catch(() => { if (alive) setRecords([]); });
    fetch(API("/plans/" + encodeURIComponent(initial.id) + "/history?limit=10"))
      .then((r) => r.json()).then((d) => { if (alive) setEdits(d.entries || []); }).catch(() => { if (alive) setEdits([]); });
    return () => { alive = false; };
  }, [initial?.id, initial?.kind, initial?.__copy]);

  // ---- 引用插入（光标处；插入后补一个空格）----
  function insertAtCursor(text: string) {
    const el = promptRef.current;
    if (!el || !prompt) { setPrompt((p) => (p || "") + text + " "); return; }
    const s = el.selectionStart ?? prompt.length;
    const e = el.selectionEnd ?? s;
    setPrompt(prompt.slice(0, s) + text + prompt.slice(e));
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = s + text.length; });
  }
  const loadPrompts = useCallback(async (q: string): Promise<PickerItem[]> => {
    if (!promptsCache.current) {
      const d = await fetch(apiUrl("/api/extensions/aiti-prompts/prompts")).then((r) => r.json());
      promptsCache.current = d.prompts || [];
    }
    const lq = q.trim().toLowerCase();
    return (promptsCache.current || [])
      .filter((p: any) => !lq || p.name?.toLowerCase().includes(lq) || p.text?.toLowerCase().includes(lq) || (p.tags || []).some((t: string) => t.toLowerCase().includes(lq)))
      .map((p: any) => ({ key: p.id, main: p.name, sub: String(p.text || "").split("\n")[0].slice(0, 80), title: p.text }));
  }, []);
  const loadCmds = useCallback(async (q: string): Promise<PickerItem[]> => {
    if (!cmdsCache.current) {
      const d = await fetch(apiUrl("/api/extensions/aiti-cmd/commands")).then((r) => r.json());
      cmdsCache.current = d.commands || [];
    }
    const lq = q.trim().toLowerCase();
    return (cmdsCache.current || [])
      .filter((c: any) => !lq || c.name?.toLowerCase().includes(lq) || c.cmd?.toLowerCase().includes(lq) || (c.tags || []).some((t: string) => t.toLowerCase().includes(lq)))
      .map((c: any) => ({ key: c.id, main: c.name, sub: "$ " + c.cmd, title: c.cmd }));
  }, []);
  const loadDocs = useCallback(async (q: string): Promise<PickerItem[]> => {
    const d = await fetch(apiUrl("/api/extensions/aiti-doc-center/docs?q=" + encodeURIComponent(q) + "&limit=20")).then((r) => r.json());
    return (d.items || []).map((it: any) => ({
      key: it.id, main: it.title || it.relpath,
      sub: (it.root + "/" + it.relpath) + ((it.tags || []).length ? " · " + it.tags.join(",") : ""),
      title: it.root + "/" + it.relpath,
    }));
  }, []);
  const pickRef = (kind: "prompt" | "cmd" | "doc") => (it: PickerItem) => {
    if (kind === "prompt") {
      const text = it.title || it.main;
      if (!prompt.trim()) setPrompt(text);
      else insertAtCursor(text);
      fetch(apiUrl("/api/extensions/aiti-prompts/prompts/" + encodeURIComponent(it.key) + "/touch"), { method: "POST" }).catch(() => { /* 计数失败不阻断 */ });
    } else if (kind === "cmd") {
      // 命令以「$ cmd」追加到提示词末尾（{xxx} 占位符原样保留，AI 执行时理解并填参）
      setPrompt((p) => p.replace(/\s+$/, "") + (p.trim() ? "\n" : "") + "$ " + it.title);
    } else {
      insertAtCursor("@" + it.title);
    }
  };

  async function save() {
    setBusy(true);
    try {
      // 多调度：每行一个，非空行 → 数组；单行 → 字符串（向后兼容存储形态）
      const schedLines = sched.split("\n").map((x) => x.trim()).filter(Boolean);
      const body: any = { name, schedule: schedLines.length === 1 ? schedLines[0] : schedLines, prompt, mode, notify, memory, selfEvolve };
      // A copy is a new plan: carry the fields this form does not expose, otherwise the
      // POST defaults would silently drop them. Runtime state (runs, last status) is never copied.
      if (isCopy) {
        if (initial.backend) body.backend = initial.backend;
        if (typeof initial.detach === "boolean") body.detach = initial.detach;
        if (initial.fireAndForget === true) body.fireAndForget = true;
        if (initial.autoApprove === true) body.autoApprove = true;
      }
      // Event trigger: none = clear (null); other types carry whitelisted fields (token generated/kept server-side)
      const cool = trigCooldown.trim() !== "" && Number(trigCooldown) >= 0 ? { cooldownSec: Number(trigCooldown) } : {};
      body.trigger = trigType === "none" ? null
        : trigType === "fs-watch" ? {
          type: "fs-watch", paths: trigPaths.split("\n").map((s) => s.trim()).filter(Boolean),
          ...(trigDebounce ? { debounceMs: Number(trigDebounce) } : {}), ...cool,
        }
        : trigType === "process-exit" ? { type: "process-exit", ...(trigCmd.trim() ? { cmd: trigCmd.trim() } : {}), ...cool }
        : trigType === "webhook" ? { type: "webhook", ...cool }
        : undefined;
      if (cwd.trim()) body.cwd = cwd.trim();
      if (model.trim()) body.model = model.trim();
      if (maxRuns) body.maxRuns = Number(maxRuns);
      if (dailyCap) body.dailyCap = Number(dailyCap);
      if (timezone.trim()) body.timezone = timezone.trim();
      // 结果送达（§4.2）：总是回传（null=清除），服务端白名单校验
      body.cc = ccSessionKey && ccProject ? { project: ccProject, sessionKey: ccSessionKey } : null;
      body.mailTo = mailTo.trim() || null;
      if (body.cc || body.mailTo) body.sendOn = sendOn;
      const r = await fetch(API("/plans" + (isEdit ? "/" + initial.id : "")), {
        method: isEdit ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (!d.ok) void uiAlert({ message: t("ed.saveFail", { e: d.error || r.status }), kind: "error" });
      onDone(!!d.ok);
    } finally { setBusy(false); }
  }

  const row = (label: any, el: any, full?: boolean) => (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, minWidth: 0, ...(full ? { gridColumn: "1 / -1" } : null) }}>
      <span style={{ color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 4, lineHeight: 1.3 }}>{label}</span>
      {el}
    </div>
  );
  // Required-field marker: the label carries a red asterisk so an empty required input is never a mystery.
  const reqMark = <span aria-label={t("ed.required")} title={t("ed.required")} style={{ color: "var(--danger, #ef4444)" }}>*</span>;
  // Two columns on wide panels, one on narrow: short fields (mode/tz/cwd/model/caps) pair up,
  // long ones (name/schedule/prompt/memory/trigger) span the full row.
  const gridStyle: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: "10px 14px" };
  const section = (title: string, children: any) => (
    <div>
      <div style={{ fontSize: 12, fontWeight: 600, margin: "0 0 8px" }}>{title}</div>
      {children}
    </div>
  );
  // What still blocks saving (the Save button is disabled without explanation otherwise).
  const missing: string[] = [];
  if (!name.trim()) missing.push(t("ed.name"));
  if (!sched.trim() && trigType === "none") missing.push(t("ed.schedOrTrig"));
  if (!prompt.trim()) missing.push(t("ed.prompt"));
  const saveHint = [
    missing.length ? t("ed.needFields", { fields: missing.join(t("ed.listSep")) }) : "",
    schedErr ? t("ed.validateFail") + t("ed.fixSuffix") : "",
  ].filter(Boolean).join(" · ");
  const canSave = !busy && missing.length === 0 && !schedErr;

  return (
    // Float panel (data-ext-float): the mask layer stays for the no-aiti-float fallback;
    // aiti-float neutralizes it and takes over drag/resize/maximize/small-screen full.
    <div data-ext-float="1" data-ext-float-key="aiti-ai-schedule:edit"
      data-ext-float-w={900} data-ext-float-h={680} data-ext-float-min-w={520} data-ext-float-min-h={380}
      data-ext-float-full="1"
      style={{
        display: "flex", flexDirection: "column", width: "min(900px, 94vw)", height: "min(680px, 88vh)",
        background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)",
        border: "1px solid var(--border,#e0e0e0)", borderRadius: 12,
        boxShadow: "0 8px 32px rgba(0,0,0,.25)", overflow: "hidden", fontFamily: "inherit",
      }}>
      {/* Title bar = aiti-float drag handle; ✕ is the last interactive element (the maximize
          button is injected right before it by aiti-float). */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 16px", borderBottom: "1px solid var(--border,#e0e0e0)", background: "var(--bg-subtle,#f5f5f5)", flexShrink: 0 }}>
        <Ic size={14} paths={ICONS.clock} />
        <span style={{ fontSize: 13.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {isCopy ? t("ed.copyTitle", { name: initial.name }) : initial?.id ? t("ed.edit", { name: initial.name }) : t("ed.new")}
        </span>
        <span style={{ flex: 1 }} />
        <button type="button" onClick={() => onDone(false)} aria-label={t("ui.close")} title={t("ui.close")}
          style={{ ...headBtn("transparent", "var(--text-muted)"), padding: "2px 6px" }}>
          <Ic size={13} paths={ICONS.x} />
        </button>
      </div>

      {isEdit && (
        <div style={{ display: "flex", gap: 4, padding: "6px 14px 0", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
          {([["form", t("ed.tab.form")], ["runs", t("ed.records")], ["edits", t("ed.edits")]] as [("form" | "runs" | "edits"), string][]).map(([v, label]) => (
            <button key={v} onClick={() => setTab(v)} aria-pressed={tab === v}
              style={{ padding: "4px 12px", border: "none", borderBottom: tab === v ? "2px solid var(--accent, #3b82f6)" : "2px solid transparent", background: "transparent", cursor: "pointer", fontSize: 12, fontFamily: "inherit", color: tab === v ? "var(--text)" : "var(--text-muted)", fontWeight: tab === v ? 600 : 400 }}>
              {label}{v === "runs" && records ? ` ${records.length}` : v === "edits" && edits ? ` ${edits.length}` : ""}
            </button>
          ))}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 16px", display: "flex", flexDirection: "column", gap: 14 }}>
        {isCopy && (expiredOnce || (initial?.attachmentCount || 0) > 0) && (
          <div style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 11, color: "var(--text-muted)" }}>
            {expiredOnce && <span>{t("ed.copyExpiredHint")}</span>}
            {(initial?.attachmentCount || 0) > 0 && <span>{t("ed.copyAttachHint")}</span>}
          </div>
        )}
        <div style={{ display: tab === "form" ? "flex" : "none", flexDirection: "column", gap: 14, minHeight: 0 }}>
        {section(t("ed.sec.basic"), (
          <div style={gridStyle}>
            {row(<>{t("ed.name")}{reqMark}</>, <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("ed.namePh")} style={inputStyle} />, true)}
            {row((
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                {t("ed.sched")}{trigType === "none" && reqMark}<SchedHelp />
              </span>
            ), (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <textarea value={sched} onChange={(e) => { setSched(e.target.value); setSchedErr(""); }} onBlur={checkSched} rows={2}
                  placeholder={t("sh.placeholder")}
                  title={t("sh.textareaTitle")}
                  style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit", ...(schedErr ? { borderColor: "var(--danger, #ef4444)" } : {}) }} />
                {schedErr && <div style={{ fontSize: 11, color: "var(--danger, #ef4444)", lineHeight: 1.4 }}><Ic size={11} paths={ICONS.alert} /> {schedErr}</div>}
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5, cursor: "pointer", color: "var(--text)" }}>
                    <input type="checkbox" checked={onceMode} onChange={(e) => toggleOnce(e.target.checked)} />
                    {t("ed.once")}
                  </label>
                  {onceMode && (
                    <input type="datetime-local" value={onceAt} min={toLocalInputValue(Date.now())} step={60}
                      onChange={(e) => applyOnceAt(e.target.value)}
                      style={{ ...inputStyle, width: "auto", flex: "0 0 auto", fontSize: 11.5 }} />
                  )}
                </div>
                {!onceMode && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {[[t("ed.chip.5m"), "*/5 * * * *"], [t("ed.chip.hourly"), "0 * * * *"], [t("ed.chip.daily9"), "0 9 * * *"], [t("ed.chip.weekday18"), "0 18 * * 1-5"], [t("ed.chip.30m"), "30m"], [t("ed.chip.once1h"), "+1h"]].map(([label, val]) => (
                      <button key={val} style={btnStyle("var(--bg-hover)", "var(--text-muted)")} onClick={() => {
                        if (String(val).startsWith("+")) { setOnceMode(true); applyOnceAt(toLocalInputValue(Date.now() + 36e5)); }
                        else { setSched(val); setSchedErr(""); }
                      }}>{label}</button>
                    ))}
                  </div>
                )}
              </div>
            ), true)}
            {row(t("ed.trig"), (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <select value={trigType} onChange={(e) => setTrigType(e.target.value)} style={inputStyle}>
                  <option value="none">{t("ed.trig.none")}</option>
                  <option value="fs-watch">{t("ed.trig.fs")}</option>
                  <option value="process-exit">{t("ed.trig.exit")}</option>
                  <option value="webhook">{t("ed.trig.hook")}</option>
                </select>
                {trigType === "fs-watch" && (
                  <>
                    <textarea value={trigPaths} onChange={(e) => setTrigPaths(e.target.value)} rows={2}
                      placeholder={t("ed.trig.pathsPh")} title={t("ed.trig.pathsPh")}
                      style={{ ...inputStyle, resize: "vertical", fontFamily: "var(--font-mono)", fontSize: 11 }} />
                    <div style={{ display: "flex", gap: 6 }}>
                      <input value={trigDebounce} onChange={(e) => setTrigDebounce(e.target.value.replace(/\D/g, ""))}
                        placeholder={t("ed.trig.debouncePh")} style={{ ...inputStyle, flex: 1 }} />
                      <input value={trigCooldown} onChange={(e) => setTrigCooldown(e.target.value.replace(/[^\d]/g, ""))}
                        placeholder={t("ed.trig.cooldownPh")} style={{ ...inputStyle, flex: 1 }} />
                    </div>
                  </>
                )}
                {trigType === "process-exit" && (
                  <>
                    <input value={trigCmd} onChange={(e) => setTrigCmd(e.target.value)} placeholder={t("ed.trig.cmdPh")}
                      style={{ ...inputStyle, fontFamily: "var(--font-mono)" }} />
                    <input value={trigCooldown} onChange={(e) => setTrigCooldown(e.target.value.replace(/[^\d]/g, ""))}
                      placeholder={t("ed.trig.cooldownPh")} style={inputStyle} />
                  </>
                )}
                {trigType === "webhook" && (isEdit && initial?.trigger?.type === "webhook" && initial?.trigger?.token ? (
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input readOnly value={(() => {
                      try { return location.origin + apiUrl(API("/webhook/" + initial.id)) + "?token=" + initial.trigger.token; }
                      catch { return API("/webhook/" + initial.id) + "?token=" + initial.trigger.token; }
                    })()} onFocus={(e) => e.currentTarget.select()} style={{ ...inputStyle, flex: 1, fontSize: 10.5, fontFamily: "var(--font-mono)" }} />
                    <button style={btnStyle("var(--bg-hover)", "var(--text)")} onClick={() => {
                      const url = (() => { try { return location.origin + apiUrl(API("/webhook/" + initial.id)) + "?token=" + initial.trigger.token; } catch { return API("/webhook/" + initial.id) + "?token=" + initial.trigger.token; } })();
                      void navigator.clipboard?.writeText(url).catch(() => {});
                    }}>{t("ed.trig.copy")}</button>
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("ed.trig.hookSaveFirst")}</div>
                ))}
                {trigType !== "none" && <div style={{ fontSize: 10.5, color: "var(--text-muted)", lineHeight: 1.4 }}>{t("ed.trig.note")}</div>}
              </div>
            ), true)}
          </div>
        ))}

        {section(t("ed.sec.content"), (
          <div style={gridStyle}>
            {row(<>{t("ed.prompt")}{reqMark}</>, (
              <div>
                <textarea ref={promptRef} value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={5}
                  placeholder={t("ed.promptPh")}
                  style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit" }} />
                <div ref={refBtnRef} style={{ display: "flex", gap: 6, marginTop: 4, alignItems: "center", flexWrap: "wrap" }}>
                  <button style={btnStyle("var(--bg-hover)", "var(--text-muted)")} onClick={() => setPicker(picker === "prompt" ? null : "prompt")}>{t("ed.fav")}</button>
                  <button style={btnStyle("var(--bg-hover)", "var(--text-muted)")} onClick={() => setPicker(picker === "cmd" ? null : "cmd")}>{t("ed.cmd")}</button>
                  <button style={btnStyle("var(--bg-hover)", "var(--text-muted)")} onClick={() => setPicker(picker === "doc" ? null : "doc")}>{t("ed.doc")}</button>
                  <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{t("ed.insertTip")}</span>
                </div>
                {picker && (
                  <RefPicker anchor={refBtnRef}
                    placeholder={picker === "prompt" ? t("ed.searchFav") : picker === "cmd" ? t("ed.searchCmd") : t("ed.searchDoc")}
                    loadItems={picker === "prompt" ? loadPrompts : picker === "cmd" ? loadCmds : loadDocs}
                    onPick={pickRef(picker)}
                    onClose={() => setPicker(null)} />
                )}
              </div>
            ), true)}
            {row(t("ed.memory"), (
              <div>
                <textarea value={memory} onChange={(e) => setMemory(e.target.value)} rows={3} maxLength={16384}
                  placeholder={t("ed.memoryPh")}
                  style={{ ...inputStyle, resize: "vertical", fontFamily: "var(--font-mono)", fontSize: 11.5 }} />
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5, color: "var(--text-muted)", marginTop: 2 }}>
                  <span>{t("ed.memoryHint")}</span><span>{memory.length}/16384</span>
                </div>
              </div>
            ), true)}
          </div>
        ))}

        {section(t("ed.sec.run"), (
          <div style={gridStyle}>
            {row(t("ed.mode"), (
              <select value={mode} onChange={(e) => setMode(e.target.value)} style={inputStyle}>
                <option value="auto">{t("ed.mode.auto")}</option>
                <option value="invokeAI">{t("ed.mode.invokeAI")}</option>
                <option value="session">{t("ed.mode.session")}</option>
              </select>
            ))}
            {row(t("ed.tz"), <TimezonePicker value={timezone} onChange={setTimezone} />)}
            {row(t("ed.cwd"), <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder={t("ed.cwdPh")} style={inputStyle} />)}
            {row(t("ed.model"), <ModelPicker value={model} onChange={setModel} cwd={cwd.trim()} />)}
            {row(t("ed.maxRuns"), <input value={maxRuns} onChange={(e) => setMaxRuns(e.target.value.replace(/\D/g, ""))} placeholder={t("ed.maxRunsPh")} style={inputStyle} />)}
            {row(t("ed.dailyCap"), <input value={dailyCap} onChange={(e) => setDailyCap(e.target.value.replace(/\D/g, ""))} placeholder={t("ed.dailyCapPh")} style={inputStyle} />)}
            {row(t("ed.selfEvolve"), (
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer" }}>
                <input type="checkbox" checked={selfEvolve} onChange={(e) => setSelfEvolve(e.target.checked)} />
                {t("ed.selfEvolveTip")}
              </label>
            ), true)}
          </div>
        ))}

        {section(t("ed.sec.deliver"), (
          <div style={gridStyle}>
            {row(t("ed.cc"), (
              <div style={{ position: "relative" }}>
                <div role="button" tabIndex={0} ref={ccBtnRef}
                  onClick={() => setCcOpen(!ccOpen)}
                  onKeyDown={(e) => { if (e.key === "Enter") setCcOpen(!ccOpen); }}
                  style={{ ...inputStyle, cursor: "pointer", display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: ccSessionKey ? undefined : "var(--text-muted)" }}>
                    {ccSessionKey ? `${ccProject} · ${ccLabel || ccSessionKey.slice(0, 28) + "…"}` : t("ed.ccNone")}
                  </span>
                  {ccSessionKey && (
                    <span role="button" title={t("ed.clear")}
                      onClick={(e) => { e.stopPropagation(); setCcProject(""); setCcSessionKey(""); setCcLabel(""); }}
                      style={{ color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, display: "inline-flex" }}><Ic size={11} paths={ICONS.x} /></span>
                  )}
                  <span style={{ color: "var(--text-muted)", flexShrink: 0, display: "inline-flex" }}><Ic size={12} paths={ccOpen ? ICONS.chevronDown : ICONS.chevronRight} /></span>
                </div>
                {ccOpen && (
                  <CcChannelPicker anchor={ccBtnRef} onClose={() => setCcOpen(false)}
                    onPick={(p, k, label) => { setCcProject(p); setCcSessionKey(k); setCcLabel(label); setCcOpen(false); }} />
                )}
              </div>
            ))}
            {row(t("ed.mail"), <input value={mailTo} onChange={(e) => setMailTo(e.target.value)}
              placeholder={t("ed.mailPh")} style={inputStyle} />)}
            {(ccSessionKey || mailTo.trim()) && row(t("ed.sendOn"), (
              <div style={{ display: "flex", gap: 6 }}>
                {[["all", t("ed.sendOn.all")], ["ok", t("ed.sendOn.ok")], ["error", t("ed.sendOn.error")]].map(([v, label]) => (
                  <button key={v} style={btnStyle(sendOn === v ? "color-mix(in srgb, var(--accent, #3b82f6) 15%, transparent)" : "var(--bg-hover)", sendOn === v ? "var(--accent, #3b82f6)" : "var(--text-muted)")}
                    onClick={() => setSendOn(v)}>{label}</button>
                ))}
              </div>
            ))}
            {row(t("ed.notify"), (
              <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, cursor: "pointer" }}>
                <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> {t("ed.notifyLabel")}
              </label>
            ))}
            {(ccSessionKey || mailTo.trim()) && mode === "auto" && (
              <div style={{ gridColumn: "1 / -1", fontSize: 11, color: "var(--text-muted)" }}>
                {t("ed.autoNote")}
              </div>
            )}
          </div>
        ))}

        </div>

        {tab === "runs" && (
          <div>
            {onOpenHistory && (
              <div style={{ marginBottom: 6 }}>
                <button style={btnStyle("transparent", "#60a5fa")} onClick={onOpenHistory}>{t("ed.openHistory")}</button>
              </div>
            )}
            {records === null ? <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("ui.loading")}</div>
              : records.length === 0 ? <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("ed.recordsEmpty")}</div>
              : (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  {records.map((r) => (
                    <div key={r.id} style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 11, color: "var(--text-muted)" }}>
                      <span style={{ flexShrink: 0 }}>{new Date(r.at).toLocaleString()}</span>
                      <span style={{ flexShrink: 0, color: r.status === "ok" ? "var(--ok, #10b981)" : r.status === "error" ? "var(--danger, #ef4444)" : r.status === "missed" ? "var(--warn, #f59e0b)" : "inherit" }}>{r.status}</span>
                      {r.ms != null && <span style={{ flexShrink: 0 }}>{r.ms}ms</span>}
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.error || r.text || ""}>{r.error || r.text || ""}</span>
                      {r.sessionId && (
                        <button onClick={() => openSessionById(r.sessionId)} title={t("ses.open")}
                          style={{ background: "none", border: "none", cursor: "pointer", padding: 0, color: "var(--text-muted)", display: "inline-flex", flexShrink: 0 }}><Ic size={12} paths={ICONS.chat} /></button>
                      )}
                    </div>
                  ))}
                </div>
              )}
          </div>
        )}

        {tab === "edits" && (
          <div>
            {edits === null ? <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("ui.loading")}</div>
              : edits.length === 0 ? <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("ed.editsEmpty")}</div>
              : (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  {edits.map((e, i) => (
                    <div key={i} style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 11, color: "var(--text-muted)" }}>
                      <span style={{ flexShrink: 0 }}>{new Date(e.at).toLocaleString()}</span>
                      <span style={{ flexShrink: 0 }}>{e.source === "self" ? t("ed.source.self") : e.source === "user" ? t("ed.source.user") : e.source}</span>
                      <span style={{ flexShrink: 0 }}>{Object.keys(e.after || {}).join(", ")}</span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={e.note || ""}>{e.note || ""}</span>
                    </div>
                  ))}
                </div>
              )}
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end", padding: "12px 16px", borderTop: "1px solid var(--border)", flexShrink: 0 }}>
        {!canSave && !busy && saveHint && (
          <span style={{ marginRight: "auto", fontSize: 11, color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0 }}>
            <Ic size={11} paths={ICONS.alert} /><span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{saveHint}</span>
          </span>
        )}
        <button style={btnStyle("transparent", "var(--text-muted)")} onClick={() => onDone(false)}>{t("ui.cancel")}</button>
        <button disabled={!canSave} title={!canSave && saveHint ? saveHint : undefined}
          style={{ ...btnStyle("var(--accent, #3b82f6)", "var(--accent-contrast, #fff)"), borderColor: "transparent", opacity: canSave ? 1 : 0.5 }}
          onClick={save}>{busy ? t("ui.saving") : isCopy ? t("ed.copySave") : t("ui.save")}</button>
      </div>
    </div>
  );
}

// ---------- 运行历史（弹窗体内覆盖层） ----------
const tdStyle: React.CSSProperties = { padding: "4px 8px", borderBottom: "1px solid var(--border)", verticalAlign: "top" };
/** Runs and opened sessions share one list: a run row carries the execution detail, a session
 *  row fills in sessions older than the (size-truncated) run log. */
function RunsPanel({ initialTaskKey = "", onClose }: { initialTaskKey?: string; onClose: () => void }) {
  const [taskKey, setTaskKey] = useState(initialTaskKey);
  const [tasks, setTasks] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[] | null>(null);
  const [sessions, setSessions] = useState<any[]>([]);
  const [onlySessions, setOnlySessions] = useState(false);
  useEffect(() => { loadPlans().then(setTasks).catch(() => setTasks([])); }, []);
  useEffect(() => {
    setRuns(null); setSessions([]);
    const runQuery = taskKey ? "&targetId=" + encodeURIComponent(taskKey) : "";
    const sesQuery = taskKey ? "&taskId=" + encodeURIComponent(taskKey) : "";
    Promise.all([
      fetch(API("/runs?limit=150" + runQuery)).then((r) => r.json()).then((d) => d.runs || []).catch(() => []),
      fetch(API("/sessions?limit=300" + sesQuery)).then((r) => r.json()).then((d) => d.sessions || []).catch(() => []),
    ]).then(([rs, ss]) => { setRuns(rs); setSessions(ss); });
  }, [taskKey]);
  // Merge by sessionId: runs keep their detail; sessions only in the durable index become extra rows.
  const rows = useMemo(() => {
    if (runs === null) return null;
    const have = new Set(runs.map((r) => r.sessionId).filter(Boolean));
    const extra = sessions.filter((s) => s.sessionId && !have.has(s.sessionId)).map((s) => ({
      id: "sess:" + s.sessionId, targetId: s.targetId, name: s.name, at: s.at, status: s.status,
      sessionId: s.sessionId, sessionOnly: true,
    }));
    return [...runs, ...extra].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }, [runs, sessions]);
  const sessionCount = rows ? rows.filter((r) => r.sessionId).length : 0;
  const shown = rows ? (onlySessions ? rows.filter((r) => r.sessionId) : rows) : null;
  return (
    <div style={{ position: "absolute", inset: 0, background: "var(--bg,#fff)", zIndex: 20, overflowY: "auto", padding: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 8, flexWrap: "wrap" }}>
        <div style={{ fontSize: 13, fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}><Ic size={13} paths={ICONS.history} />{t("run.title")}</div>
        <select value={taskKey} onChange={(e) => setTaskKey(e.target.value)} title={t("run.filter")}
          style={{ ...inputStyle, flex: 1, maxWidth: 280, fontSize: 11.5 }}>
          <option value="">{t("run.filterAll")}</option>
          {tasks.map((x) => <option key={x.key} value={x.key}>{taskDisplayName(x.key, x.name)}</option>)}
        </select>
        <button onClick={() => setOnlySessions((v) => !v)} aria-pressed={onlySessions}
          style={btnStyle(onlySessions ? "color-mix(in srgb, var(--accent, #3b82f6) 15%, transparent)" : "var(--bg-hover)", onlySessions ? "var(--accent, #3b82f6)" : "var(--text-muted)")}>
          {t("run.onlySessions")}{rows ? ` (${sessionCount})` : ""}
        </button>
        <button onClick={onClose} aria-label={t("ui.close")} title={t("ui.close")}
          style={{ background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", lineHeight: 1, padding: "2px 6px", flexShrink: 0, display: "inline-flex" }}><Ic size={13} paths={ICONS.x} /></button>
      </div>
      {shown === null ? <div style={{ color: "var(--text-muted)", fontSize: 12 }}>{t("ui.loading")}</div> : shown.length === 0 ? (
        <div style={{ padding: "24px 0", textAlign: "center", color: "var(--text-muted)", fontSize: 12.5 }}>{t("run.empty")}</div>
      ) : (
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
          <thead>
            <tr>{[t("run.th.time"), t("run.th.task"), t("run.th.status"), t("run.th.ms"), t("run.th.detail")].map((th) => (
              <th key={th} style={{ textAlign: "left", padding: "4px 8px", borderBottom: "1px solid var(--border)", color: "var(--text-muted)" }}>{th}</th>
            ))}</tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              // 送达备注（集成方案 §4.5）：ccSent/mailSent = "ok" | "error: …"
              const ccOk = r.ccSent === "ok";
              const mailOk = r.mailSent === "ok";
              return (
                <tr key={r.id}>
                  <td style={{ ...tdStyle, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }} title={r.at}>{new Date(r.at).toLocaleString()}</td>
                  <td style={tdStyle}>{taskDisplayName(r.targetId, r.name)}</td>
                  <td style={{ ...tdStyle, color: r.status === "ok" ? "var(--ok, #10b981)" : r.status === "error" ? "var(--danger, #ef4444)" : r.status === "missed" ? "var(--warn, #f59e0b)" : "inherit" }}>
                    {r.status}{r.retry ? t("run.retry") : ""}
                  </td>
                  <td style={tdStyle}>{r.ms != null ? r.ms + "ms" : ""}</td>
                  <td style={{ ...tdStyle, maxWidth: 380, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    title={r.error || r.text || ""}>
                    {r.error ? <><Ic size={11} paths={ICONS.alert} /> {r.error}</> : (r.text || (r.sessionOnly ? String(r.sessionId).slice(0, 8) + "…" : ""))}
                    {r.sessionId && (
                      <button onClick={() => openSessionById(r.sessionId)} title={t("ses.open")}
                        style={{ background: "none", border: "none", cursor: "pointer", padding: "0 2px", marginLeft: 4, display: "inline-flex", color: "var(--text-muted)" }}><Ic size={12} paths={ICONS.chat} /></button>
                    )}
                    {r.ccSent && (
                      <span style={{ color: ccOk ? "var(--ok, #10b981)" : "var(--danger, #ef4444)", marginLeft: 6 }}
                        title={ccOk ? t("run.ccOk") : t("run.ccFail", { e: r.ccSent })}>{ccOk ? t("run.delivered") : t("run.deliverFail")}</span>
                    )}
                    {r.mailSent && (
                      <span style={{ color: mailOk ? "var(--ok, #10b981)" : "var(--danger, #ef4444)", marginLeft: 6 }}
                        title={mailOk ? t("run.mailOk") : t("run.mailFail", { e: r.mailSent })}>{mailOk ? t("run.delivered") : t("run.deliverFail")}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---------- 弹窗主体（data-ext-float 规范面板：aiti-float 接管拖拽/缩放/小屏全屏） ----------
function ScheduleDialog({ onClose, initialEditing, embedded, dockItemKey }: { onClose: () => void; initialEditing?: any; embedded?: boolean; dockItemKey?: string }) {
  // 最大化按钮由 aiti-float 自动注入（⛶/❐，小屏全屏态自动隐藏）——不再自备
  const [tasks, setTasks] = useState<any[] | null>(null);
  // Cross-extension i18n registry (hook-task names): prime once at mount; re-render when the
  // manifest cache lands (async fetch) so "i18n:" hook names resolve in the current locale.
  const [, setRegistryTick] = useState(0);
  useEffect(() => {
    primeExtRegistry(apiUrl);
    return onExtRegistryReady(() => setRegistryTick((x) => x + 1));
  }, []);
  const [editing, setEditing] = useState<any | undefined>(initialEditing); // undefined=关 | null=新建 | object=预填/编辑
  const [showRuns, setShowRuns] = useState(false);
  const [runsTaskKey, setRunsTaskKey] = useState("");
  const [taskView, setTaskView] = useState<"active" | "paused" | "done">("active"); // list filter (active by default)
  const [config, setConfig] = useState<any>(null);
  const [refreshDone, setRefreshDone] = useState(false);
  const liveRef = useRef(true);
  const doneTimerRef = useRef<number | null>(null);
  /** 头行刷新按钮绿勾 2s（与文件夹区块同款语义）。 */
  const markRefreshDone = useCallback(() => {
    setRefreshDone(true);
    if (doneTimerRef.current) window.clearTimeout(doneTimerRef.current);
    doneTimerRef.current = window.setTimeout(() => setRefreshDone(false), 2000);
  }, []);
  useEffect(() => () => { if (doneTimerRef.current) window.clearTimeout(doneTimerRef.current); }, []);

  const refresh = useCallback(async () => {
    try {
      const [ts, cfg] = await Promise.all([loadPlans(), fetch(API("/config")).then((r) => r.json())]);
      if (!liveRef.current) { console.warn("[aiti-ai-schedule] refresh 后到（unmounted），丢弃"); return; }
      console.log("[aiti-ai-schedule] refresh ok · tasks=", ts.length);
      setTasks(ts); setConfig(cfg);
    } catch (e) {
      console.warn("[aiti-ai-schedule] refresh 失败:", e);
      if (liveRef.current) setTasks([]);
    }
  }, []);
  useEffect(() => {
    liveRef.current = true; // StrictMode 双挂载：cleanup 置 false 后需复位
    refresh();
    // SSE 实时刷新（禁轮询）+ 浏览器通知：单连接双职责
    if (typeof Notification !== "undefined" && Notification.permission === "default") Notification.requestPermission();
    // 通知正文（总线帧与旧 SSE 帧同构：{status,name,error,targetId,...}）
    const notifyRun = (m: any) => {
      try {
        if (m.type === "run" && m.notify && typeof Notification !== "undefined" && Notification.permission === "granted") {
          const ok = m.status === "ok";
          new Notification((ok ? "✅ " : "❌ ") + t("dlg.notify.title", { name: taskDisplayName(m.targetId, String(m.name || "")) }), {
            body: ok ? t("dlg.notify.ok") : String(m.error || t("dlg.notify.fail")).slice(0, 120), tag: m.targetId,
          });
        }
      } catch { /* 非 JSON 帧 */ }
    };
    // 事件总线 topics 唯一（2026-09-09 拍板）：白名单 sched:*（服务端 SSE 层过滤，帧前缀通配）；
    // 禁止任何兜底——全帧订阅/core route/自建 SSE 均已删除（兜底 = 保留复杂度 = 保留错误之源）。
    // topics 服务缺席（event-bus 未启用）→ 不订阅，列表靠打开时 refresh() 一次性拉取。
    // { hidden: "keep" }: sched frames raise browser notifications while the page is hidden, so
    // the bus must not be released then (every other subscription is releasable; see the hidden
    // release policy in the aiti-event-bus client).
    type TopicsSubscriber = (h: (f: any) => void, types: string[], onStatus?: any, onHeartbeat?: any, options?: { hidden?: "keep" | "release" }) => { off: () => void };
    const topicsSvc = extSvc<TopicsSubscriber | undefined>("aiti-event-bus.subscribe-topics");
    let busOff: (() => void) | null = null;
    if (topicsSvc) {
      busOff = topicsSvc((f: any) => {
        if (!f || typeof f.type !== "string" || !f.type.startsWith("sched:")) return;
        refresh();
        notifyRun({ ...f, type: f.type.slice(6) });
      }, ["sched:*"], undefined, undefined, { hidden: "keep" }).off;
    }
    return () => { liveRef.current = false; busOff?.(); };
  }, [refresh]);

  async function act(path: string, method = "POST") {
    await fetch(API(path), { method, headers: { "content-type": "application/json" } });
    refresh();
  }

  // ── dock 头工具条 v3：仅左栏区块 face 传 dockItemKey（内容实现命令 + 汇报状态）──
  // 按钮定义由 face 声明（未挂载也可见）；未挂载时点击由 store 展开区块并排队补跑。
  const dockKey = typeof dockItemKey === "string" && dockItemKey ? dockItemKey : undefined;
  const dockHoist = Boolean(dockKey);
  useDockCommands(dockKey, dockKey ? {
    plus: () => {
      try { writeBlockCollapsed(dockKey, false); } catch { /* ignore */ }
      setEditing(null); // null = 新建计划
    },
    refresh: () => { void refresh().then(markRefreshDone); },
    history: () => {
      try { writeBlockCollapsed(dockKey, false); } catch { /* ignore */ }
      setShowRuns(true);
    },
    trigger: () => { void act("/config"); }, // 运行时触发开关（env 门控不变）
  } : null);
  useDockHeaderState(dockKey, dockKey ? { showRuns, refreshDone, triggerActive: config?.active === true } : null);

  const dlgRoot: React.CSSProperties = embedded
    ? { position: "relative", width: "100%", height: "100%", flex: 1, minHeight: 0,
        display: "flex", flexDirection: "column",
        background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)", fontFamily: "inherit", overflow: "hidden" }
    : {
    position: "fixed", right: 18, bottom: 70, width: 920, maxWidth: "94vw", maxHeight: "80vh",
    display: "flex", flexDirection: "column", zIndex: 2147483101,
    background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)",
    border: "1px solid var(--border,#e0e0e0)", borderRadius: 16,
    boxShadow: "0 16px 64px rgba(0,0,0,.25)", fontFamily: "inherit", overflow: "hidden",
  };
  const head: React.CSSProperties = {
    display: "flex", alignItems: "center", gap: 8, padding: "10px 14px",
    borderBottom: "1px solid var(--border,#e0e0e0)", background: "var(--bg-subtle,#f5f5f5)", flexShrink: 0,
    // 左栏区块（v4）：窄容器 ~260px——标题/状态/按钮放不下换行，不挤成一字一行
    flexWrap: "wrap", rowGap: 6,
  };
  const body: React.CSSProperties = { position: "relative", flex: 1, minHeight: 0, overflowY: "auto", padding: 12 };

  return (
    // 浮窗壳声明（v4 对齐分组）：data-ext-float-key 缺失时 aiti-float 不接管此面板
    // （无拖拽持久化/不注入 ⇱——浮窗切出来后没有任何回去左栏/右栏的入口，用户反馈
    // 2026-09-16）；data-ext-float-dock 声明双位 + 默认左栏，⇱ 菜单据此渲染。
    <div {...(embedded ? {} : {
      "data-ext-float": "1", "data-ext-float-key": SCHED_KEY,
      "data-ext-float-w": 920, "data-ext-float-h": 620, "data-ext-float-full": "1",
      "data-ext-float-dock": `${sidebarZoneOf(SCHED_KEY)} right-panel`,
      "data-ext-float-dock-default": sidebarZoneOf(SCHED_KEY),
    })} style={dlgRoot}>
      {/* 标题栏（首子元素 = aiti-float 拖拽把手）。dock 区块模式（dockItemKey）整行移除——
          按钮与触发开关全部上提 dock 头行（头工具条 v3 §2.8 单行化，与文件夹区块同款）。 */}
      {!dockHoist && (
      <div style={head}>
        <span style={{ fontWeight: 700, fontSize: 14, display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Ic size={15} paths={ICONS.clock} />{t("dlg.title")}
        </span>
        {config && (
          <span style={{ fontSize: 11.5, color: config.active ? "var(--ok, #10b981)" : "var(--warn, #f59e0b)", cursor: "pointer", marginLeft: 4 }}
            onClick={() => act("/config")} title={t("dlg.triggerTip")}>
            {config.active ? t("dlg.triggerOn") : t("dlg.triggerOff")}
          </span>
        )}
        <span style={{ flex: 1 }} />
        <button style={headBtn("transparent", "var(--text-muted)")} onClick={() => { setRunsTaskKey(""); setShowRuns(true); }} title={t("run.title")}>
          <Ic size={13} paths={ICONS.history} /> {t("run.title")}
        </button>
        <button style={{ ...headBtn("var(--accent, #3b82f6)", "var(--accent-contrast, #fff)") }} onClick={() => setEditing(null)} title={t("ed.new")}>
          <Ic size={12} paths={ICONS.plus} /> {t("ed.new")}
        </button>
        {!embedded && (
          <button style={btnStyle("transparent", "var(--text-muted)")} onClick={onClose} aria-label={t("ui.close")} title={t("dlg.closeTip")}>
            <Ic size={12} paths={ICONS.x} />
          </button>
        )}
      </div>
      )}

      {/* 弹窗体 */}
      <div style={body}>
        {tasks === null && <div style={{ padding: 24, color: "var(--text-muted)" }}>{t("ui.loading")}</div>}
        {tasks !== null && tasks.length === 0 && (
          <div style={{ padding: "40px 0", textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
            {t("dlg.empty")}
          </div>
        )}
        {tasks !== null && tasks.length > 0 && (() => {
          const actionable = tasks.filter(isActionable);
          const done = tasks.filter((x) => !isActionable(x) && x.done === true);
          const paused = tasks.filter((x) => !isActionable(x) && x.done !== true);
          const shown = taskView === "done" ? done : taskView === "paused" ? paused : actionable;
          const tabs: ["active" | "paused" | "done", string, number][] = [
            ["active", t("flt.active"), actionable.length],
            ["paused", t("flt.paused"), paused.length],
            ["done", t("flt.done"), done.length],
          ];
          return (
            <>
              {/* Active / paused / processed switch (active only by default) */}
              <div style={{ display: "flex", gap: 4, padding: 3, borderRadius: 10, background: "var(--bg-subtle, #f5f5f5)", alignSelf: "flex-start", marginBottom: 8 }}>
                {tabs.map(([v, label, n]) => (
                  <button key={v} onClick={() => setTaskView(v)} aria-pressed={taskView === v}
                    style={{ padding: "5px 12px", borderRadius: 7, border: "none", cursor: "pointer", fontSize: 12, fontFamily: "inherit",
                      background: taskView === v ? "var(--bg, #fff)" : "transparent",
                      color: taskView === v ? "var(--text, #1a1a1a)" : "var(--text-muted)",
                      fontWeight: taskView === v ? 600 : 400,
                      boxShadow: taskView === v ? "0 0 0 1px var(--border)" : "none" }}>
                    {label} {n}
                  </button>
                ))}
              </div>
              {shown.length === 0 && (
                <div style={{ padding: "24px 0", textAlign: "center", color: "var(--text-muted)", fontSize: 12.5 }}>
                  {taskView === "done" ? t("dlg.emptyDone") : taskView === "paused" ? t("dlg.emptyPaused") : t("dlg.emptyActive")}
                </div>
              )}
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {shown.map((task) => {
              const [badgeText, badgeColor] = statusBadge(task);
              const isAi = task.kind === "ai";
              return (
                <div key={task.key} style={{ border: "1px solid var(--border)", borderRadius: 12, padding: "12px 16px", opacity: task.enabled ? 1 : 0.55 }}>
                  {/* Title + status dot on the left, actions right-aligned on the same line when they
                      fit (Run last); each group wraps as a unit on narrow panels. */}
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "flex-start", gap: 6, flex: "1 1 220px", minWidth: 0 }}>
                      <KindIcon task={task} />
                      <strong style={{ minWidth: 0, fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>{taskDisplayName(task.key, task.name)}</strong>
                      <span role="img" aria-label={badgeText} title={badgeText}
                        style={{ width: 6, height: 6, borderRadius: "50%", background: badgeColor, flexShrink: 0, marginTop: 6 }} />
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 6, marginLeft: "auto" }}>
                      {isAi && task.autoApprove === false && task.enabled === false && (
                        <button style={btnStyle("color-mix(in srgb, var(--ok, #10b981) 15%, transparent)", "var(--ok, #10b981)")} onClick={() => act("/plans/" + task.id + "/approve")} title={t("dlg.approveTip")}>{t("dlg.approve")}</button>
                      )}
                      {/* no pause/enable on processed tasks: an exhausted plan has no future slot to resume */}
                      {isAi && !task.done && <button style={btnStyle("transparent", "var(--text-muted)")} onClick={() => act("/plans/" + task.id + "/" + (task.enabled ? "disable" : "enable"))}>{task.enabled ? t("dlg.pause") : t("dlg.enable")}</button>}
                      <button style={btnStyle("transparent", "var(--text-muted)")} onClick={() => { setRunsTaskKey(task.key); setShowRuns(true); }}>{t("run.title")}</button>
                      {isAi && <button style={btnStyle("transparent", "var(--text-muted)")} onClick={() => setEditing(task)}>{t("dlg.edit")}</button>}
                      {isAi && <button style={btnStyle("transparent", "var(--text-muted)")} onClick={() => setEditing({ ...task, __copy: true })}>{t("dlg.copy")}</button>}
                      {isAi && <button style={btnStyle("transparent", "var(--danger, #ef4444)")} onClick={async () => { if (await uiConfirm({ message: t("dlg.delConfirm", { name: task.name }), danger: true })) act("/plans/" + task.id, "DELETE"); }}>{t("dlg.delete")}</button>}
                      <button style={{ ...btnStyle("var(--accent, #3b82f6)", "var(--accent-contrast, #fff)"), display: "inline-flex", alignItems: "center", gap: 4, borderColor: "transparent" }}
                        onClick={() => act(isAi ? "/plans/" + task.id + "/run" : "/schedules/" + encodeURIComponent(task.id) + "/run")}
                        disabled={task.running}>{task.running ? "…" : <><Ic size={11} paths={ICONS.play} /> {t("dlg.run")}</>}</button>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 12, marginTop: 8, fontSize: 11.5, color: "var(--text-muted)", flexWrap: "wrap", alignItems: "center" }}>
                    <MetaItem icon={ICONS.clock}>{scheduleHuman(task) || (task.trigger?.type ? t("dlg.trigOnly") : "—")}</MetaItem>
                    {isAi && task.trigger?.type && (
                      <MetaItem icon={ICONS.bolt} title={task.trigger.type === "fs-watch" ? (task.trigger.paths || []).join("\n") : task.trigger.type === "webhook" ? t("dlg.trigHookTip") : t("dlg.trigExitTip")}>
                        {t("dlg.trig." + task.trigger.type, { n: (task.trigger.paths || []).length })}
                      </MetaItem>
                    )}
                    <span>{t("dlg.next")} {!task.enabled ? "—" : fmtTime(task.nextRunAt)}</span>
                    <span>{t("dlg.last")} {task.lastRunAt ? fmtTime(task.lastRunAt) + " (" + relTime(task.lastRunAt) + ")" : t("dlg.never")}</span>
                    <span>{t("dlg.ranCount", { n: task.runCount || 0 })}{task.maxRuns ? "/" + task.maxRuns : ""}</span>
                    {isAi && task.dailyCap && <span title={t("dlg.dailyTip")}>{t("dlg.daily", { n: task.todayCount || 0, cap: task.dailyCap })}</span>}
                    {isAi && task.timezone && <MetaItem icon={ICONS.globe} title={t("dlg.tzTip")}>{task.timezone}</MetaItem>}
                    {isAi && <span>{t("dlg.mode", { m: task.mode })}</span>}
                    {isAi && task.cc && <MetaItem icon={ICONS.chat} title={t("dlg.ccTip", { p: task.cc.project + " · " + task.cc.sessionKey })} />}
                    {isAi && task.mailTo && <MetaItem icon={ICONS.mail} title={t("dlg.mailTip", { m: task.mailTo })} />}
                    {isAi && task.memory && <MetaItem icon={ICONS.note} title={task.memory.slice(0, 300)} />}
                    {isAi && task.lastSelfEditAt && <MetaItem icon={ICONS.pencil} title={t("dlg.selfEditTip", { note: task.lastSelfEditNote || "" })} />}
                    {task.model && <span>{task.model}</span>}
                    {task.cwd && <MetaItem icon={ICONS.folder} title={task.cwd}>{task.cwd.split("/").slice(-1)[0] || task.cwd}</MetaItem>}
                  </div>
                </div>
              );
                })}
              </div>
            </>
          );
        })()}
        {showRuns && <RunsPanel initialTaskKey={runsTaskKey} onClose={() => { setShowRuns(false); setRunsTaskKey(""); }} />}
      </div>

      {/* New/edit overlay above the dialog body; the panel itself opts into aiti-float */}
      {editing !== undefined && (
        <div style={{ position: "fixed", inset: 0, zIndex: 2147483200, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center" }}
          onClick={(e) => { if (e.target === e.currentTarget) setEditing(undefined); }}>
          <EditForm initial={editing || null} onDone={(saved) => { setEditing(undefined); if (saved) refresh(); }}
            onOpenHistory={() => { const k = editing?.key; setEditing(undefined); setRunsTaskKey(k || ""); setShowRuns(true); }} />
        </div>
      )}
    </div>
  );
}

// ---------- 插槽组件 ----------
/** dock v3（P3 批）：双面 face 参数化——pages 槽=float 浮窗，rightFileDock=右栏 tab；
 *  只有激活面渲染/订阅（事件入口保持对外事件名不变）。
 *  v4 对齐分组：+ sidebarExplorerDock 槽=左栏区块 face（gate = sidebar 族任意落位；
 *  任务（定时任务）=核心区块上对齐，session-manager 编排器负责物化后显式 dock 入栈）。 */
export function SchedulePageSlot() { return renderScheduleSlot("float"); }
export function ScheduleDockRight() { return renderScheduleSlot("dock"); }
export function ScheduleDockSidebar() { return renderScheduleSlot("sidebar"); }

function renderScheduleSlot(face?: string) {
  const st = usePresent(SCHED_KEY);
  // 头行按钮状态（内容经 store 上报；hook 必须在早退前调用）
  const hs = useDockHeaderStateOf(SCHED_KEY);
  const open = face === "float" ? st === "floating"
    : face === "sidebar" ? isSidebarDockState(st)
    : st === "docked:right-panel";
  const floating = face === "float";
  const setOpen = (v: boolean) => { if (v) openFloat(SCHED_KEY); else closePanel(SCHED_KEY); };
  const [prefill, setPrefill] = useState<any>(undefined);
  useEffect(() => {
    const l = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      setOpen(true);
      setPrefill(detail && typeof detail === "object" ? detail : undefined);
    };
    window.addEventListener("aiti-ai-schedule:open", l);
    return () => window.removeEventListener("aiti-ai-schedule:open", l);
  }, []);
  useEffect(() => {
    if (!open || !floating) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, floating]);
  if (!open) return null;
  const initial = prefill
    ? { name: String(prefill.name || ""), prompt: String(prefill.prompt || ""), cwd: prefill.cwd || "", mode: prefill.mode || "auto", rawSchedule: "" }
    : undefined;
  const dialog = <ScheduleDialog key={initial ? "prefill:" + initial.name : "blank"} onClose={() => { setOpen(false); setPrefill(undefined); }} initialEditing={initial} embedded={!floating} dockItemKey={face === "sidebar" ? SCHED_KEY : undefined} />;
  if (floating) return dialog;
  // 左栏区块 face（v4 对齐分组 + 头工具条 v3）：统一头行 = 标题 + 业务按钮 + ⇱ detach + ⋮
  // （位置组已收编进 ⇱；⋮ 仅区块操作）。按钮由本 face 声明，动作经 store 派发到内容命令。
  if (face === "sidebar") {
    const triggerActive = hs.triggerActive === true;
    const actions: DockHeaderAction[] = [
      { id: "plus", title: t("ed.new"), icon: <Ic size={12} paths={ICONS.plus} />, visibility: "always", onClick: () => { requestDockCommand(SCHED_KEY, "plus"); } },
      { id: "refresh", title: t("ui.refresh"), icon: hs.refreshDone === true ? <Ic size={12} paths={ICONS.check} /> : <Ic size={12} paths={ICONS.refresh} />, done: hs.refreshDone === true, visibility: "always", onClick: () => { requestDockCommand(SCHED_KEY, "refresh"); } },
      { id: "history", title: t("run.title"), icon: <Ic size={12} paths={ICONS.history} />, active: hs.showRuns === true, visibility: "always", onClick: () => { requestDockCommand(SCHED_KEY, "history"); } },
      { id: "trigger", title: triggerActive ? t("sb.triggerOnTip") : t("sb.triggerOffTip"), icon: <Ic size={12} paths={triggerActive ? ICONS.pause : ICONS.play} />, active: triggerActive, visibility: "always", onClick: () => { requestDockCommand(SCHED_KEY, "trigger"); } },
    ];
    return (
      <DockBody itemKey={SCHED_KEY} title={t("sb.tasks")} icon="clock" chrome="section" kind="dockable"
        zones={[sidebarZoneOf(SCHED_KEY), "right-panel"]} defaultZone={sidebarZoneOf(SCHED_KEY)}
        headerActions={actions}>
        {dialog}
      </DockBody>
    );
  }
  return (
    <DockBody itemKey={SCHED_KEY} zone="right-panel" title={t("sb.tasks")} chrome="tab" zones={[sidebarZoneOf(SCHED_KEY), "right-panel"]} defaultZone={sidebarZoneOf(SCHED_KEY)}>
      {dialog}
    </DockBody>
  );
}
