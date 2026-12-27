/**
 * gates-editor — structured editor for a step's guard/expect check lists.
 *
 * Shares the runner/checks.mjs vocabulary: browser kinds (text/selector/gone/
 * count/attribute/title/url/fn/idle/script) and desktop kinds (window/script).
 * Every item can carry timeoutMs/onFail/retry; `checks:"off"` marks the step as
 * a manual exception to the global implicit-gate policy.
 */
import { useEffect, useState } from "react";

const BROWSER_KINDS = ["text", "selector", "gone", "count", "attribute", "title", "url", "fn", "idle", "script", "status"];
const DESKTOP_KINDS = ["window", "script", "status"];
const ONFAIL = ["abort", "ai-fix", "skip-step", "skip-segment", "mark", "retry"];
const SELECTOR_STATES = ["visible", "attached", "hidden", "detached", "enabled", "disabled", "stable"];
const WINDOW_STATES = ["exists", "absent", "focused", "title", "geometry"];
const COUNT_OPS = ["==", ">=", "<=", ">", "<"];

const input: Record<string, string | number> = {
  padding: "4px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", fontSize: 12, minWidth: 0, width: "100%", boxSizing: "border-box",
};
const row: Record<string, string | number> = { display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" };
const muted: Record<string, string | number> = { color: "var(--text-muted)", fontSize: 10.5 };
const btn: Record<string, string | number> = {
  padding: "2px 7px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 11, lineHeight: 1.3,
};
const card: Record<string, string | number> = { border: "1px solid var(--border)", borderRadius: 8, padding: 5, display: "flex", flexDirection: "column", gap: 4 };

function num(v: string): number | undefined {
  if (v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** JSON textarea that only commits valid JSON (keeps invalid text local). */
function JsonField({ value, onCommit, placeholder }: { value: unknown; onCommit: (v: unknown) => void; placeholder?: string }) {
  const [text, setText] = useState(value === undefined ? "" : JSON.stringify(value, null, 2));
  const [bad, setBad] = useState(false);
  useEffect(() => { setText(value === undefined ? "" : JSON.stringify(value, null, 2)); setBad(false); }, [JSON.stringify(value)]);
  return (
    <textarea
      style={{ ...input, height: 44, resize: "vertical", borderColor: bad ? "#dc2626" : undefined }}
      placeholder={placeholder || "JSON"}
      value={text}
      onChange={(e) => {
        const next = e.target.value;
        setText(next);
        if (!next.trim()) { setBad(false); onCommit(undefined); return; }
        try { onCommit(JSON.parse(next)); setBad(false); } catch { setBad(true); }
      }}
    />
  );
}

function GateItem(props: { item: Record<string, any>; index: number; surface: "browser" | "desktop"; onChange: (next: Record<string, any>) => void; onRemove: () => void }) {
  const { item, index, surface } = props;
  const kinds = surface === "desktop" ? DESKTOP_KINDS : BROWSER_KINDS;
  const kind = String(item?.kind || kinds[0]);
  const set = (patch: Record<string, unknown>) => props.onChange({ ...item, ...patch });
  const unset = (key: string) => { const next = { ...item }; delete next[key]; props.onChange(next); };
  const textAny = Array.isArray(item.any) && item.any.length ? item.any.join(", ") : String(item.text ?? "");
  return (
    <div style={card}>
      <div style={row}>
        <span style={{ ...muted, minWidth: 22 }}>#{index + 1}</span>
        <select style={{ ...input, width: 110 }} value={kind} onChange={(e) => {
          const k = e.target.value;
          const fresh: Record<string, any> = { kind: k };
          if (k === "selector" || k === "gone" || k === "count" || k === "attribute") fresh.selector = String(item.selector || "");
          if (k === "text") fresh.text = String(item.text || "");
          if (k === "window") { fresh.title = String(item.title || ""); fresh.state = "exists"; }
          if (k === "script") fresh.module = String(item.module || "scripts/checks.mjs");
          if (item.onFail) fresh.onFail = item.onFail;
          if (item.timeoutMs) fresh.timeoutMs = item.timeoutMs;
          props.onChange(fresh);
        }}>
          {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <input style={{ ...input, width: 68 }} type="number" min={500} max={120000} placeholder="timeout" title="timeoutMs（默认 10000）"
          value={item.timeoutMs ?? ""} onChange={(e) => { const n = num(e.target.value); if (n === undefined) unset("timeoutMs"); else set({ timeoutMs: n }); }} />
        <select style={{ ...input, width: 92 }} value={String(item.onFail || "abort")} title="失败后的策略" onChange={(e) => set({ onFail: e.target.value })}>
          {ONFAIL.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        <button type="button" style={{ ...btn, color: "#dc2626" }} title="删除该项" onClick={props.onRemove}>✕</button>
      </div>

      {(kind === "selector" || kind === "gone" || kind === "count" || kind === "attribute") && (
        <div style={row}>
          <input style={{ ...input, flex: 1, minWidth: 140 }} placeholder="selector（CSS / text= / role=）" value={String(item.selector || "")} onChange={(e) => set({ selector: e.target.value })} />
          {kind === "selector" && (
            <select style={{ ...input, width: 96 }} value={String(item.state || "visible")} onChange={(e) => set({ state: e.target.value })}>
              {SELECTOR_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          )}
          {kind === "count" && (
            <>
              <select style={{ ...input, width: 64 }} value={String(item.op || "==")} onChange={(e) => set({ op: e.target.value })}>
                {COUNT_OPS.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
              <input style={{ ...input, width: 64 }} type="number" min={0} placeholder="n" value={item.n ?? ""} onChange={(e) => set({ n: num(e.target.value) ?? 0 })} />
            </>
          )}
          {kind === "attribute" && (
            <>
              <input style={{ ...input, width: 90 }} placeholder="name" value={String(item.name || "")} onChange={(e) => set({ name: e.target.value })} />
              <input style={{ ...input, width: 100 }} placeholder="value" value={String(item.value || "")} onChange={(e) => set({ value: e.target.value })} />
              <label style={muted}><input type="checkbox" checked={item.regex === true} onChange={(e) => set({ regex: e.target.checked })} /> regex</label>
            </>
          )}
        </div>
      )}

      {kind === "text" && (
        <div style={row}>
          <input style={{ ...input, flex: 1, minWidth: 140 }} placeholder="文本；多个用逗号分隔 = 任一命中（any）" value={textAny}
            onChange={(e) => {
              const parts = e.target.value.split(",").map((x) => x.trim()).filter(Boolean);
              const next = { ...item };
              delete next.text; delete next.any;
              if (parts.length > 1) next.any = parts; else next.text = e.target.value;
              props.onChange(next);
            }} />
          <label style={muted}><input type="checkbox" checked={item.regex === true} onChange={(e) => set({ regex: e.target.checked })} /> regex</label>
        </div>
      )}

      {(kind === "title" || kind === "url") && (
        <div style={row}>
          <input style={{ ...input, flex: 1 }} placeholder={kind === "title" ? "期望标题" : "URL 子串"} value={String(item.value || "")} onChange={(e) => set({ value: e.target.value })} />
          <label style={muted}><input type="checkbox" checked={item.regex === true} onChange={(e) => set({ regex: e.target.checked })} /> regex</label>
        </div>
      )}

      {kind === "fn" && (
        <textarea style={{ ...input, height: 40, resize: "vertical", fontFamily: "monospace" }} placeholder="页面表达式，真值通过（如检查元素文本）"
          value={String(item.fn || "")} onChange={(e) => set({ fn: e.target.value })} />
      )}

      {kind === "idle" && (
        <div style={row}>
          <input style={{ ...input, width: 84 }} type="number" min={0} max={10000} placeholder="quietMs" value={item.quietMs ?? ""} onChange={(e) => set({ quietMs: num(e.target.value) })} />
          <input style={{ ...input, flex: 1, minWidth: 120 }} placeholder="busySelectors，逗号分隔" value={Array.isArray(item.busySelectors) ? item.busySelectors.join(", ") : ""}
            onChange={(e) => { const list = e.target.value.split(",").map((x) => x.trim()).filter(Boolean); if (list.length) set({ busySelectors: list }); else unset("busySelectors"); }} />
          <label style={muted}><input type="checkbox" checked={item.network === true} onChange={(e) => set({ network: e.target.checked })} /> network</label>
          <label style={muted}><input type="checkbox" checked={item.animations !== false} onChange={(e) => set({ animations: e.target.checked })} /> animations</label>
        </div>
      )}

      {kind === "window" && (
        <>
          <div style={row}>
            <input style={{ ...input, flex: 1, minWidth: 110 }} placeholder="窗口标题（可空）" value={String(item.title || "")} onChange={(e) => set({ title: e.target.value })} />
            <input style={{ ...input, width: 100 }} placeholder="WM_CLASS" value={String(item.class || "")} onChange={(e) => { if (e.target.value) set({ class: e.target.value }); else unset("class"); }} />
            <select style={{ ...input, width: 96 }} value={String(item.state || "exists")} onChange={(e) => set({ state: e.target.value })}>
              {WINDOW_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          {String(item.state) === "title" && <input style={input} placeholder="标题需包含 text" value={String(item.text || "")} onChange={(e) => set({ text: e.target.value })} />}
          {String(item.state) === "geometry" && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(5,minmax(0,1fr))", gap: 4 }}>
              {(["x", "y", "width", "height", "tolerance"] as const).map((k) => (
                <input key={k} style={input} type="number" placeholder={k} value={item[k] ?? ""} onChange={(e) => { const n = num(e.target.value); if (n === undefined) unset(k); else set({ [k]: n }); }} />
              ))}
            </div>
          )}
        </>
      )}

      <div style={row}>
        {String(item.onFail) === "skip-segment" && (
          <input style={{ ...input, width: 130 }} placeholder="segment（when 联动标记）" value={String(item.segment || "")} onChange={(e) => { if (e.target.value) set({ segment: e.target.value }); else unset("segment"); }} />
        )}
        <span style={muted}>retry</span>
        <input style={{ ...input, width: 56 }} type="number" min={0} max={5} placeholder="次数" title="retry.attempts"
          value={item.retry?.attempts ?? ""} onChange={(e) => {
            const n = num(e.target.value);
            const retry = { ...(item.retry || {}), ...(n === undefined ? { attempts: undefined } : { attempts: n }) };
            for (const k of Object.keys(retry)) if (retry[k] === undefined) delete retry[k];
            if (Object.keys(retry).length) set({ retry }); else unset("retry");
          }} />
        <input style={{ ...input, width: 64 }} type="number" min={0} max={10000} placeholder="backoff" title="retry.backoffMs"
          value={item.retry?.backoffMs ?? ""} onChange={(e) => {
            const n = num(e.target.value);
            const retry = { ...(item.retry || {}), ...(n === undefined ? { backoffMs: undefined } : { backoffMs: n }) };
            for (const k of Object.keys(retry)) if (retry[k] === undefined) delete retry[k];
            if (Object.keys(retry).length) set({ retry }); else unset("retry");
          }} />
      </div>

      <div style={row}>
        <span style={muted}>vars</span>
        <div style={{ flex: 1, minWidth: 160 }}>
          <JsonField value={item.vars} placeholder='结果映射 JSON，如 {"seen": "text"}' onCommit={(v) => { if (v === undefined) unset("vars"); else set({ vars: v }); }} />
        </div>
      </div>

      {kind === "status" && (
        <div style={row}>
          <input style={{ ...input, flex: 1, minWidth: 130 }} placeholder="URL（绝对或相对当前页）" value={String(item.url || "")} onChange={(e) => set({ url: e.target.value })} />
          <input style={{ ...input, width: 72 }} type="number" min={100} max={599} placeholder="status" value={item.status ?? 200} onChange={(e) => set({ status: Number(e.target.value) || 200 })} />
          <input style={{ ...input, width: 72 }} placeholder="GET" value={String(item.method || "")} onChange={(e) => { if (e.target.value) set({ method: e.target.value }); else unset("method"); }} />
        </div>
      )}

      {kind === "script" && (
        <>
          <div style={row}>
            <input style={{ ...input, flex: 1, minWidth: 140 }} placeholder="scripts/checks.mjs" value={String(item.module || "")} onChange={(e) => set({ module: e.target.value })} />
            <input style={{ ...input, width: 110 }} placeholder="entry（默认 check）" value={String(item.entry || "")} onChange={(e) => { if (e.target.value) set({ entry: e.target.value }); else unset("entry"); }} />
          </div>
          <JsonField value={item.args} placeholder='args JSON，如 {"want": 2}' onCommit={(v) => { if (v === undefined) unset("args"); else set({ args: v }); }} />
        </>
      )}
    </div>
  );
}

function GateList(props: { label: string; hint: string; items: any[]; surface: "browser" | "desktop"; onChange: (next: any[]) => void }) {
  const items = Array.isArray(props.items) ? props.items : [];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={row}>
        <strong style={{ fontSize: 11.5 }}>{props.label}</strong>
        <span style={muted}>{props.hint}</span>
      </div>
      {items.map((it, i) => (
        <GateItem key={i} item={it || {}} index={i} surface={props.surface}
          onChange={(next) => props.onChange(items.map((x, j) => (j === i ? next : x)))}
          onRemove={() => props.onChange(items.filter((_, j) => j !== i))} />
      ))}
      <div>
        <button type="button" style={btn} onClick={() => props.onChange([...items, { kind: props.surface === "desktop" ? "window" : "selector", ...(props.surface === "desktop" ? { state: "exists" } : { selector: "" }) }])}>＋ 添加</button>
      </div>
    </div>
  );
}

/** guard / expect lists + the per-step checks exception. */
export function GatesEditor(props: { step: Record<string, any>; surface: "browser" | "desktop"; onChange: (patch: Record<string, any>) => void; onUnset: (key: string) => void }) {
  const { step, surface } = props;
  const off = step.checks === "off" || step.checks === false;
  return (
    <div data-vs-gates="1" style={{ display: "flex", flexDirection: "column", gap: 7 }}>
      <div style={row}>
        <strong style={{ fontSize: 12 }}>校验闸门 guard / expect</strong>
        <span style={muted}>未就绪不执行 · 未达效果不结束</span>
        <label style={{ ...muted, marginLeft: "auto", display: "flex", gap: 4, alignItems: "center" }}>
          <input type="checkbox" checked={!off} onChange={(e) => { if (e.target.checked) props.onUnset("checks"); else props.onChange({ checks: "off" }); }} />
          隐式/必需闸门
        </label>
      </div>
      {off && <div style={{ ...muted, color: "#d97706" }}>本步已声明例外（checks: off）：只运行显式闸门，且不受全局 require 检查。</div>}
      <GateList label="guard（动作前）" hint="状态没准备好就不执行动作" items={step.guard} surface={surface} onChange={(next) => (next.length ? props.onChange({ guard: next }) : props.onUnset("guard"))} />
      <GateList label="expect（动作后）" hint="效果没出现就不结束本步" items={step.expect} surface={surface} onChange={(next) => (next.length ? props.onChange({ expect: next }) : props.onUnset("expect"))} />
      <div style={muted}>单项 onFail：abort · ai-fix · skip-step · skip-segment · mark · retry；skip-segment 可配 segment 让后续步骤用 when 联动跳过。</div>
    </div>
  );
}
