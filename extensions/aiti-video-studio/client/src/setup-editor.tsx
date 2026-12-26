/**
 * setup-editor — structured editing for scene.setup (environment preparation) and
 * the `verify` assertion list (shared with the step inspector).
 *
 * All edits flow through applyScene (or the step setter), so undo/redo and the
 * CodeMirror JSON pane stay in sync. Multi-value fields (args/ports/env/cleanPaths)
 * are one-item-per-line textareas; env uses KEY=VALUE lines.
 */
import { useState } from "react";

const input: Record<string, string | number> = {
  padding: "3px 6px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", fontSize: 11.5, minWidth: 0, boxSizing: "border-box",
};
const btn: Record<string, string | number> = {
  padding: "2px 7px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 11, lineHeight: 1.3,
};
const muted: Record<string, string | number> = { fontSize: 10.5, color: "var(--text-secondary,#888)", lineHeight: 1.45 };

const VERIFY_KINDS = ["title", "url", "visible", "hidden", "text", "count", "attribute", "status"];
const VERIFY_OPS = ["==", ">=", "<=", ">", "<"];
const LAUNCH_TYPES = ["npx", "docker", "node", "command"];

const lines = (v: unknown): string => (Array.isArray(v) ? v.join("\n") : "");
const toLines = (v: string): string[] => v.split("\n").map((s) => s.trim()).filter(Boolean);
const objToText = (v: unknown): string => Object.entries((v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>).map(([k, val]) => `${k}=${String(val)}`).join("\n");
const textToObj = (v: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of v.split("\n")) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    out[s.slice(0, eq).trim()] = s.slice(eq + 1).trim();
  }
  return out;
};
const numOrNull = (v: string): number | undefined => (v === "" ? undefined : Math.round(Number(v) || 0));

/** Repeater editor for Playwright verify assertions (steps + setup.verify). */
export function AssertsEditor(props: { asserts: any[]; onChange: (next: any[]) => void }) {
  const asserts = Array.isArray(props.asserts) ? props.asserts : [];
  const setAt = (i: number, patch: Record<string, unknown>) => props.onChange(asserts.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  const rmAt = (i: number) => props.onChange(asserts.filter((_, j) => j !== i));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {asserts.map((a, i) => {
        const kind = String(a?.kind || "visible");
        return (
          <div key={i} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 6, display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
              <span style={{ ...muted, minWidth: 26 }}>#{i + 1}</span>
              <select style={input} value={kind} onChange={(e) => setAt(i, { kind: e.target.value })}>
                {VERIFY_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
              {(kind === "visible" || kind === "hidden" || kind === "text" || kind === "count" || kind === "attribute") && (
                <input style={{ ...input, flex: 1 }} placeholder="#app / .card" title="selector" value={String(a.selector || "")} onChange={(e) => setAt(i, { selector: e.target.value })} />
              )}
              <button type="button" style={btn} title="删除断言" onClick={() => rmAt(i)}>✕</button>
            </div>
            <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
              {(kind === "title" || kind === "text" || kind === "attribute") && (
                <input style={{ ...input, flex: 1 }} placeholder="期望值 value" value={String(a.value ?? "")} onChange={(e) => setAt(i, { value: e.target.value })} />
              )}
              {kind === "url" && (
                <input style={{ ...input, flex: 1 }} placeholder="URL 子串 pattern" value={String(a.pattern ?? "")} onChange={(e) => setAt(i, { pattern: e.target.value })} />
              )}
              {kind === "attribute" && (
                <input style={input} placeholder="属性名 name" value={String(a.name ?? "")} onChange={(e) => setAt(i, { name: e.target.value })} />
              )}
              {kind === "count" && (
                <>
                  <select style={input} value={String(a.op || "==")} onChange={(e) => setAt(i, { op: e.target.value })}>
                    {VERIFY_OPS.map((op) => <option key={op} value={op}>{op}</option>)}
                  </select>
                  <input type="number" style={input} placeholder="数量" value={String(a.value ?? "")} onChange={(e) => setAt(i, { value: numOrNull(e.target.value) ?? 0 })} />
                </>
              )}
              {kind === "status" && (
                <>
                  <input type="number" style={input} placeholder="状态码 200" value={String(a.status ?? "")} onChange={(e) => setAt(i, { status: numOrNull(e.target.value) ?? 200 })} />
                  <input style={{ ...input, flex: 1 }} placeholder="请求 URL（可相对）" value={String(a.url ?? "")} onChange={(e) => setAt(i, { url: e.target.value })} />
                </>
              )}
              {(kind === "title" || kind === "url" || kind === "text" || kind === "attribute") && (
                <label style={{ ...muted, display: "flex", alignItems: "center", gap: 3 }}>
                  <input type="checkbox" checked={a.regex === true} onChange={(e) => setAt(i, e.target.checked ? { regex: true } : { regex: undefined })} /> regex
                </label>
              )}
              {kind === "text" && (
                <label style={{ ...muted, display: "flex", alignItems: "center", gap: 3 }}>
                  <input type="checkbox" checked={a.contains === true} onChange={(e) => setAt(i, e.target.checked ? { contains: true } : { contains: undefined })} /> contains
                </label>
              )}
            </div>
          </div>
        );
      })}
      <div>
        <button type="button" style={btn} onClick={() => props.onChange([...asserts, { kind: "visible", selector: "" }])}>＋ 添加断言</button>
      </div>
    </div>
  );
}

/** One launch service row (collapsible). */
function LaunchRow(props: { entry: any; index: number; onChange: (next: any) => void; onRemove: () => void; open: boolean; toggle: () => void }) {
  const e = props.entry || {};
  const set = (patch: Record<string, unknown>) => props.onChange({ ...e, ...patch });
  const type = String(e.type || "npx");
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 6, display: "flex", flexDirection: "column", gap: 5 }}>
      <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
        <button type="button" style={btn} onClick={props.toggle}>{props.open ? "▾" : "▸"}</button>
        <input style={{ ...input, width: 130 }} placeholder="名称 name" value={String(e.name || "")} onChange={(ev) => set({ name: ev.target.value })} />
        <select style={input} value={type} onChange={(ev) => set({ type: ev.target.value })}>
          {LAUNCH_TYPES.map((tp) => <option key={tp} value={tp}>{tp}</option>)}
        </select>
        <span style={{ ...muted, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {type === "npx" ? `npx --yes ${e.package || "?"}` : type === "docker" ? `docker run … ${e.image || "?"}` : type === "node" ? `node ${e.program || "?"}` : String(e.command || "?")}
        </span>
        <button type="button" style={btn} title="删除服务" onClick={props.onRemove}>✕</button>
      </div>
      {props.open && (
        <>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {type === "npx" && <input style={{ ...input, flex: 1 }} placeholder="npm 包/命令 package" value={String(e.package || "")} onChange={(ev) => set({ package: ev.target.value })} />}
            {type === "node" && <input style={{ ...input, flex: 1 }} placeholder="程序 program（相对 cwd）" value={String(e.program || "")} onChange={(ev) => set({ program: ev.target.value })} />}
            {type === "command" && <input style={{ ...input, flex: 1 }} placeholder="可执行文件 command" value={String(e.command || "")} onChange={(ev) => set({ command: ev.target.value })} />}
            {type === "docker" && <input style={{ ...input, flex: 1 }} placeholder="镜像 image" value={String(e.image || "")} onChange={(ev) => set({ image: ev.target.value })} />}
            <input style={{ ...input, width: 110 }} placeholder="cwd（可选）" value={String(e.cwd || "")} onChange={(ev) => set({ cwd: ev.target.value || undefined })} />
            <input style={{ ...input, width: 110 }} placeholder="envFile（可选）" value={String(e.envFile || "")} onChange={(ev) => set({ envFile: ev.target.value || undefined })} />
          </div>
          <div style={{ display: "flex", gap: 4 }}>
            <textarea style={{ ...input, height: 40, resize: "vertical", flex: 1 }} placeholder={type === "docker" ? "docker run 额外参数（每行一个）" : "命令参数 args（每行一个）"} value={lines(e.args)} onChange={(ev) => set({ args: toLines(ev.target.value) })} />
            {type === "docker" && <textarea style={{ ...input, height: 40, resize: "vertical", flex: 1 }} placeholder="imageArgs（每行一个，镜像后的容器命令）" value={lines(e.imageArgs)} onChange={(ev) => set({ imageArgs: toLines(ev.target.value) })} />}
          </div>
          <div style={{ display: "flex", gap: 4 }}>
            <textarea style={{ ...input, height: 40, resize: "vertical", flex: 1 }} placeholder="环境变量 env（KEY=VALUE，每行一个）" value={objToText(e.env)} onChange={(ev) => set({ env: textToObj(ev.target.value) })} />
            <textarea style={{ ...input, height: 40, resize: "vertical", flex: 1 }} placeholder="停止时清理 cleanPaths（每行一个，须在工程/运行目录内）" value={lines(e.cleanPaths)} onChange={(ev) => set({ cleanPaths: toLines(ev.target.value) })} />
          </div>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
            <span style={muted}>就绪 ready：</span>
            <input type="number" style={{ ...input, width: 90 }} placeholder="port" title="TCP 端口探测" value={String(e.ready?.port ?? "")} onChange={(ev) => set({ ready: { ...e.ready, port: ev.target.value ? Number(ev.target.value) : undefined } })} />
            <input style={{ ...input, flex: 1 }} placeholder="http://127.0.0.1:3000/health" title="HTTP URL 探测" value={String(e.ready?.url ?? "")} onChange={(ev) => set({ ready: { ...e.ready, url: ev.target.value || undefined } })} />
            <input type="number" style={{ ...input, width: 80 }} placeholder="status" title="期望 HTTP 状态码" value={String(e.ready?.status ?? "")} onChange={(ev) => set({ ready: { ...e.ready, status: ev.target.value ? Number(ev.target.value) : undefined } })} />
            <input style={{ ...input, width: 130 }} placeholder="stdout 正则 pattern" title="stdout/stderr 正则（serverReadyAction）" value={String(e.ready?.pattern ?? "")} onChange={(ev) => set({ ready: { ...e.ready, pattern: ev.target.value || undefined } })} />
            <select style={input} title="pattern 监听的流" value={String(e.ready?.stream || "")} onChange={(ev) => set({ ready: { ...e.ready, stream: ev.target.value || undefined } })}>
              <option value="">stdout+stderr</option>
              <option value="stdout">stdout</option>
              <option value="stderr">stderr</option>
            </select>
            <input type="number" style={{ ...input, width: 96 }} placeholder="timeoutMs" value={String(e.timeoutMs ?? "")} onChange={(ev) => set({ timeoutMs: ev.target.value ? Number(ev.target.value) : undefined })} />
            <select style={input} value={String(e.stop || "auto")} onChange={(ev) => set({ stop: ev.target.value })}>
              <option value="auto">stop: auto</option>
              <option value="keep">stop: keep</option>
            </select>
          </div>
        </>
      )}
    </div>
  );
}

/** One pre-flight verify entry row. */
function VerifyRow(props: { entry: any; index: number; onChange: (next: any) => void; onRemove: () => void }) {
  const e = props.entry || {};
  const set = (patch: Record<string, unknown>) => props.onChange({ ...e, ...patch });
  const asserts = Array.isArray(e.asserts) ? e.asserts : [];
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 6, display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
        <span style={{ ...muted, minWidth: 26 }}>#{props.index + 1}</span>
        <input style={{ ...input, width: 120 }} placeholder="名称 name" value={String(e.name || "")} onChange={(ev) => set({ name: ev.target.value || undefined })} />
        <input style={{ ...input, flex: 1 }} placeholder="http://127.0.0.1:3000/（断言前导航）" value={String(e.url || "")} onChange={(ev) => set({ url: ev.target.value || undefined })} />
        <select style={input} value={String(e.waitUntil || "load")} onChange={(ev) => set({ waitUntil: ev.target.value })}>
          <option value="load">load</option>
          <option value="domcontentloaded">domcontentloaded</option>
          <option value="networkidle">networkidle</option>
        </select>
        <input type="number" style={{ ...input, width: 92 }} placeholder="timeoutMs" value={String(e.timeoutMs ?? "")} onChange={(ev) => set({ timeoutMs: ev.target.value ? Number(ev.target.value) : undefined })} />
        <button type="button" style={btn} title="删除预检" onClick={props.onRemove}>✕</button>
      </div>
      <AssertsEditor asserts={asserts} onChange={(next) => set({ asserts: next })} />
    </div>
  );
}

/** Structured editor for the whole scene.setup block. */
export function SetupEditor(props: { scene: Record<string, any>; applyScene: (fn: (sc: any) => void) => void }) {
  const setup = (props.scene?.setup && typeof props.scene.setup === "object") ? props.scene.setup : {};
  const [openLaunch, setOpenLaunch] = useState<number | null>(0);
  const upd = (patch: Record<string, unknown>) => props.applyScene((sc: any) => { sc.setup = { ...(sc.setup || {}), ...patch }; });
  const launch = Array.isArray(setup.launch) ? setup.launch : [];
  const verify = Array.isArray(setup.verify) ? setup.verify : [];
  const clean = Array.isArray(setup.clean) ? setup.clean : [];
  const pc = (setup.postComplete && typeof setup.postComplete === "object") ? setup.postComplete : null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: 8 }}>
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontWeight: 600, fontSize: 12 }}>环境准备 setup</span>
        <span style={muted}>开录前起服务（VS Code launch.json 风格）→ 预检 → 录制 → 清理（postComplete → 停进程 → 删文件）</span>
        <div style={{ flex: 1 }} />
        <label style={{ ...muted, display: "flex", alignItems: "center", gap: 4 }}>
          清理策略 cleanup
          <select style={input} value={String(setup.cleanup || "default")} onChange={(e) => upd({ cleanup: e.target.value })}>
            <option value="default">default（按服务 stop）</option>
            <option value="always">always（强制全清）</option>
            <option value="never">never（全保留，录完自己看）</option>
          </select>
        </label>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
          <span style={{ ...muted, fontWeight: 600 }}>启动服务 launch</span>
          <span style={muted}>· {launch.length}</span>
          <div style={{ flex: 1 }} />
          <button type="button" style={btn} onClick={() => { upd({ launch: [...launch, { name: `svc-${launch.length + 1}`, type: "npx", package: "" }] }); setOpenLaunch(launch.length); }}>＋ 添加服务</button>
        </div>
        {launch.map((e: any, i: number) => (
          <LaunchRow key={i} entry={e} index={i} open={openLaunch === i} toggle={() => setOpenLaunch(openLaunch === i ? null : i)}
            onChange={(next) => upd({ launch: launch.map((x: any, j: number) => (j === i ? next : x)) })}
            onRemove={() => upd({ launch: launch.filter((_: any, j: number) => j !== i) })} />
        ))}
      </div>

      <div style={{ display: "flex", gap: 4 }}>
        <textarea style={{ ...input, height: 36, resize: "vertical", flex: 1 }} placeholder="运行级垃圾清理 clean（每行一个路径，须在工程/运行目录内）" value={lines(clean)} onChange={(e) => upd({ clean: toLines(e.target.value) })} />
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 220 }}>
          <div style={{ display: "flex", gap: 4 }}>
            <input style={{ ...input, flex: 1 }} placeholder="postComplete 脚本 module（scripts/*.mjs）" value={String(pc?.module || "")} onChange={(e) => upd({ postComplete: e.target.value ? { ...(pc || {}), module: e.target.value } : undefined })} />
            <input style={{ ...input, width: 96 }} placeholder="entry" value={String(pc?.entry || "")} onChange={(e) => upd({ postComplete: { ...(pc || {}), module: pc?.module || "", entry: e.target.value || undefined } })} />
            <input type="number" style={{ ...input, width: 92 }} placeholder="timeoutMs" value={String(pc?.timeoutMs ?? "")} onChange={(e) => upd({ postComplete: { ...(pc || {}), module: pc?.module || "", timeoutMs: e.target.value ? Number(e.target.value) : undefined } })} />
          </div>
          <span style={muted}>清理阶段脚本：服务仍在运行时先执行（ctx.services/policy/cleanPath）</span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
          <span style={{ ...muted, fontWeight: 600 }}>预检验证 verify</span>
          <span style={muted}>· {verify.length}</span>
          <span style={muted}>开录前跑、不进成片</span>
          <div style={{ flex: 1 }} />
          <button type="button" style={btn} onClick={() => upd({ verify: [...verify, { name: `check-${verify.length + 1}`, url: "", asserts: [{ kind: "visible", selector: "#app" }] }] })}>＋ 添加预检</button>
        </div>
        {verify.map((e: any, i: number) => (
          <VerifyRow key={i} entry={e} index={i}
            onChange={(next) => upd({ verify: verify.map((x: any, j: number) => (j === i ? next : x)) })}
            onRemove={() => upd({ verify: verify.filter((_: any, j: number) => j !== i) })} />
        ))}
      </div>
    </div>
  );
}

const CHECK_REQUIRE = ["off", "warn", "error"];
const CHECK_ONFAIL = ["abort", "ai-fix", "mark", "skip-step"];
const CHECK_PAUSE = ["auto", "always", "never"];

/** Structured editor for the scene-level check policy (scene.checks). */
export function ChecksPolicyEditor(props: { scene: Record<string, any>; applyScene: (fn: (sc: any) => void) => void }) {
  const checks = props.scene?.checks && typeof props.scene.checks === "object" ? props.scene.checks : {};
  const idle = checks.idle && typeof checks.idle === "object" ? checks.idle : {};
  const clean = (o: Record<string, unknown>) => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; };
  const write = (patch: Record<string, unknown>, nested?: "idle") => props.applyScene((sc) => {
    sc.checks = { ...(sc.checks || {}) };
    if (nested === "idle") sc.checks.idle = { ...(sc.checks.idle || {}), ...patch };
    else sc.checks = { ...sc.checks, ...patch };
    clean(sc.checks);
    if (sc.checks.idle) { clean(sc.checks.idle); if (!Object.keys(sc.checks.idle).length) delete sc.checks.idle; }
    if (!Object.keys(sc.checks).length) delete sc.checks;
  });
  const bool = (v: unknown, dflt: boolean) => (typeof v === "boolean" ? v : dflt);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={muted}>默认（不写 checks 也生效）：defaults=true · require=error · aiFix=true · maxWait=30s · idle.quiet=400ms。步骤级例外用 Step Inspector 的 guard/expect 区；整轮例外用运行选项「跳过校验」。</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 5 }}>
        <label style={{ ...muted, display: "flex", alignItems: "center", gap: 4 }}>
          <input type="checkbox" checked={bool(checks.defaults, true)} onChange={(e) => write({ defaults: e.target.checked ? undefined : false })} /> defaults（隐式闸门）
        </label>
        <label style={{ ...muted, display: "flex", alignItems: "center", gap: 4 }}>
          <input type="checkbox" checked={bool(checks.aiFix, true)} onChange={(e) => write({ aiFix: e.target.checked ? undefined : false })} /> aiFix（失败接 AI）
        </label>
        <label style={{ ...muted, display: "flex", alignItems: "center", gap: 4 }}>
          <input type="checkbox" checked={idle.network === true} onChange={(e) => write({ network: e.target.checked ? true : undefined }, "idle")} /> idle 等网络静默
        </label>
        <label style={muted}>require
          <select style={input} value={String(checks.require || "error")} onChange={(e) => write({ require: e.target.value })}>
            {CHECK_REQUIRE.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <label style={muted}>隐式失败 onFail
          <select style={input} value={String(checks.onFail || "abort")} onChange={(e) => write({ onFail: e.target.value })}>
            {CHECK_ONFAIL.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <label style={muted}>录制暂停 pauseCapture
          <select style={input} value={String(checks.pauseCapture || "auto")} onChange={(e) => write({ pauseCapture: e.target.value })}>
            {CHECK_PAUSE.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <label style={muted}>maxWaitMs
          <input style={input} type="number" min={1000} max={120000} placeholder="30000" value={checks.maxWaitMs ?? ""} onChange={(e) => write({ maxWaitMs: numOrNull(e.target.value) })} />
        </label>
        <label style={muted}>idle 静默 quietMs
          <input style={input} type="number" min={0} max={10000} placeholder="400" value={idle.quietMs ?? ""} onChange={(e) => write({ quietMs: numOrNull(e.target.value) }, "idle")} />
        </label>
      </div>
      <label style={muted}>idle busySelectors（每行一个）
        <textarea style={{ ...input, height: 44, resize: "vertical", fontFamily: "monospace" }} placeholder={'[aria-busy="true"]\n[data-busy="true"]'}
          value={lines(idle.busySelectors)} onChange={(e) => { const list = toLines(e.target.value); write({ busySelectors: list.length ? list : undefined }, "idle"); }} />
      </label>
      <div>
        <button type="button" style={btn} onClick={() => props.applyScene((sc) => { delete sc.checks; })}>清除 checks（回到默认）</button>
      </div>
    </div>
  );
}
