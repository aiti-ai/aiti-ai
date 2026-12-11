/**
 * panel — the shortcut manager (aiti-hotkeys' client half).
 *
 * Reads the registry's effective table and the action list from the host
 * services, edits the user layer, and saves it back through
 * `pi-web.keybindings`. The keyboard itself stays in the host's dispatcher:
 * this panel never listens for global keys, it only records a chord while the
 * recorder is armed (capture phase, everything swallowed).
 */

import { useState, useEffect, useMemo, useRef } from "react";
import { extSvc, getCtx, t } from "./host-shim";
import { usePresent } from "@aiti-ai/ext-shared/ext-float-dock-lite";
import { PANEL_KEY, closeHotkeysPanel } from "./entry";

const PLATFORM_FIELD = { mac: "mac", win: "win", linux: "linux" } as const;

interface KeybindingSnapshotLike {
  enabled: boolean;
  platform: "mac" | "win" | "linux";
  bindings: Array<{ command: string; when?: string; owner: string; source: string; signature: string; block?: boolean }>;
  resolution: {
    conflicts: Array<{ signature: string; bindings: unknown[] }>;
    errors: string[];
  };
}

interface ActionLike {
  id: string;
  title: string;
  category: string[];
  owner: string;
  public: boolean;
  when?: string;
}

interface UserBindingLike {
  command: string;
  key?: string;
  mac?: string;
  win?: string;
  linux?: string;
  when?: string;
  repeat?: boolean;
  enabled?: boolean;
}

interface KeybindingsServiceLike {
  snapshot(): KeybindingSnapshotLike;
  /** The chord signature a spec resolves to on this platform (null when invalid). */
  preview(spec: string): string | null;
  document(): { enabled: boolean; bindings: UserBindingLike[] };
  subscribe(cb: () => void): () => void;
  save(doc: { version: 1; enabled: boolean; bindings: UserBindingLike[] }): Promise<{ ok: boolean; error?: string; errors?: string[] }>;
  load(): Promise<unknown>;
}

interface ActionsServiceLike {
  list(): ActionLike[];
  subscribe(cb: () => void): () => void;
}

// ── A very small bilingual table: the panel is extension UI, so it carries its
//    own words instead of adding host locale keys. ──
const WORDS: Record<string, [string, string]> = {
  title: ["Keyboard shortcuts", "快捷键"],
  search: ["Filter by action or key", "按动作或键位过滤"],
  all: ["All", "全部"],
  user: ["Mine", "已改"],
  conflicts: ["Conflicts", "冲突"],
  unbound: ["Unbound", "未绑定"],
  enabled: ["Shortcuts on", "快捷键启用"],
  record: ["Record", "录制"],
  clear: ["Reset to default", "恢复默认"],
  disable: ["Disable", "停用"],
  enable: ["Enable", "启用"],
  import: ["Import…", "导入…"],
  export: ["Export", "导出"],
  resetAll: ["Clear all overrides", "清空所有覆盖"],
  recording: ["Press the new keys, Esc cancels", "按下新组合键，Esc 取消"],
  conflict: ["Same key as", "与…同键"],
  disabled: ["Disabled", "已停用"],
  unregistered: ["Unregistered command", "未注册的命令"],
  sourceCore: ["default", "默认"],
  sourceExt: ["extension", "扩展"],
  sourceUser: ["mine", "我的"],
  empty: ["No shortcuts match", "没有匹配的快捷键"],
  needModifier: ["Use Ctrl/Alt/Cmd in the combination", "组合里要有 Ctrl/Alt/Cmd"],
  reserved: ["That combination belongs to the browser or the system", "这个组合被浏览器或系统占用"],
  saved: ["Saved", "已保存"],
  failed: ["Save failed", "保存失败"],
  presetDefault: ["Reset to shipped defaults", "恢复内置默认"],
  errors: ["Problems", "问题"],
} as const;

function isZh(): boolean {
  // The host's own locale source (ctx.getLocale), same value useI18n renders with.
  try {
    const fromHost = (getCtx()?.getLocale as (() => string) | undefined)?.();
    if (fromHost) return fromHost === "zh-CN" || fromHost.startsWith("zh");
  } catch { /* fall through to storage */ }
  try {
    return (window.localStorage.getItem("pi-locale") || "en").startsWith("zh");
  } catch {
    return false;
  }
}

function w(key: keyof typeof WORDS): string {
  const pair = WORDS[key];
  return isZh() ? pair[1] : pair[0];
}

/** The host's own actions are ids here; the panel speaks its reader's language. */
const CORE_ACTION_TITLES: Record<string, [string, string]> = {
  "core.agent.stop": ["Stop the running agent", "停止当前运行"],
  "core.session.new": ["New session", "新建会话"],
  "composer.openModelSelector": ["Select model", "选择模型"],
  "composer.focus": ["Focus the composer", "聚焦输入框"],
  "composer.compact": ["Compact the context", "压缩上下文"],
};

const CATEGORY_TITLES: Record<string, [string, string]> = {
  composer: ["Composer", "输入框"],
  session: ["Session", "会话"],
  ui: ["Interface", "界面"],
  other: ["Other", "其他"],
};

function displayTitle(action: ActionLike): string {
  const known = CORE_ACTION_TITLES[action.id];
  if (known) return isZh() ? known[1] : known[0];
  const title = action.title || action.id;
  // Another extension's title may be an i18n key this bundle cannot read.
  return title.startsWith("i18n:") ? title.slice("i18n:".length) : title;
}

function displayCategory(id: string): string {
  const pair = CATEGORY_TITLES[id];
  return pair ? (isZh() ? pair[1] : pair[0]) : id;
}

/**
 * Combinations the browser or the OS keeps: recording them would close a tab or
 * open a window instead of typing, so the recorder refuses them outright.
 */
function isBrowserReserved(spec: string): boolean {
  const tokens = spec.split("+");
  const key = tokens.pop() ?? "";
  const main = tokens.includes("mod") || tokens.includes("meta");
  if (!main || tokens.includes("alt")) return false;
  const bare = new Set(["w", "t", "n", "r", "p", "s", "f", "q", "h", "l", "tab"]);
  if (bare.has(key)) return true;
  return tokens.includes("shift") && (key === "t" || key === "n" || key === "w");
}

const ST = {
  panel: {
    position: "fixed", right: 24, bottom: 96, zIndex: 2147483101,
    display: "flex", flexDirection: "column",
    background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)",
    border: "1px solid var(--border,#e0e0e0)", borderRadius: 14,
    boxShadow: "0 18px 60px rgba(0,0,0,.25)",
    width: 760, maxWidth: "96vw", maxHeight: "84vh", overflow: "hidden", fontSize: 13,
  } as const,
  head: {
    display: "flex", alignItems: "center", gap: 8, padding: "10px 14px",
    borderBottom: "1px solid var(--border,#e0e0e0)", background: "var(--bg-subtle,#f5f5f5)",
  } as const,
  body: { padding: "10px 14px", display: "flex", flexDirection: "column", gap: 8, overflow: "auto", minHeight: 0 } as const,
  row: {
    display: "grid", gridTemplateColumns: "1fr 150px 90px auto", gap: 8, alignItems: "center",
    padding: "6px 8px", borderRadius: 8, border: "1px solid transparent",
  } as const,
  btn: {
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 4,
    padding: "3px 9px", fontSize: 12, lineHeight: 1.5, borderRadius: 7, cursor: "pointer",
    border: "1px solid var(--border,#e0e0e0)", background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)",
  } as const,
  input: {
    flex: 1, minWidth: 0, padding: "5px 8px", fontSize: 12, borderRadius: 7,
    border: "1px solid var(--border,#e0e0e0)", background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)",
  } as const,
  muted: { color: "var(--text-muted,#777)", fontSize: 11 } as const,
  kbd: {
    fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 11,
    padding: "1px 6px", borderRadius: 5, border: "1px solid var(--border,#e0e0e0)",
    background: "var(--bg-subtle,#f5f5f5)", whiteSpace: "nowrap",
  } as const,
};

function sourceLabel(source: string): string {
  if (source === "user") return w("sourceUser");
  if (source === "core") return w("sourceCore");
  return w("sourceExt");
}

/** The chord of a binding, written for the platform (`mod` resolved). */
function displaySignature(signature: string, platform: "mac" | "win" | "linux"): string {
  const stroke = (part: string) => {
    const tokens = part.split("+");
    const key = tokens.pop() ?? "";
    const mods: string[] = [];
    let meta = false;
    let ctrl = false;
    let alt = false;
    let shift = false;
    for (const token of tokens) {
      if (token === "ctrl") ctrl = true;
      else if (token === "alt") alt = true;
      else if (token === "shift") shift = true;
      else if (token === "meta") meta = true;
    }
    const name = key.startsWith("[") ? key.slice(1, -1).replace(/^Key/, "").replace(/^Digit/, "") : key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1);
    if (platform === "mac") {
      if (ctrl) mods.push("⌃");
      if (alt) mods.push("⌥");
      if (shift) mods.push("⇧");
      if (meta) mods.push("⌘");
      return `${mods.join("")}${name}`;
    }
    if (ctrl) mods.push("Ctrl");
    if (alt) mods.push("Alt");
    if (shift) mods.push("Shift");
    if (meta) mods.push("Meta");
    return [...mods, name].join("+");
  };
  return signature.split(" ").map(stroke).join(" ");
}

/** The user-layer spec for one chord on one platform (the removal entries need it). */
function specFor(signature: string, platform: "mac" | "win" | "linux"): string {
  // The signature already carries explicit modifiers and the platform's own
  // modifier names, so it round-trips through the grammar as written.
  void platform;
  return signature;
}

/** Builds a spec ("ctrl+shift+m") from a keydown, or null when it is not usable. */
export function specFromEvent(event: KeyboardEvent, platform: "mac" | "win" | "linux"): string | null {
  if (event.key === "Escape") return null;
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return null;
  const parts: string[] = [];
  const usesAlt = event.altKey;
  const primary = platform === "mac" ? event.metaKey : event.ctrlKey;
  const secondary = platform === "mac" ? event.ctrlKey : event.metaKey;
  if (!primary && !usesAlt) return null; // needs a non-character modifier
  if (primary) parts.push("mod");
  if (secondary) parts.push("ctrl");
  if (usesAlt) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  const named: Record<string, string> = {
    Escape: "escape", Enter: "enter", " ": "space", Tab: "tab", Backspace: "backspace", Delete: "delete",
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
  };
  const key = named[event.key] ?? (event.key.length === 1 ? event.key.toLowerCase() : /^F\d{1,2}$/.test(event.key) ? event.key.toLowerCase() : null);
  if (!key) return null;
  parts.push(key);
  return parts.join("+");
}

export function HotkeysPanel() {
  const present = usePresent(PANEL_KEY);
  if (present !== "floating") return null;
  return <PanelBody />;
}

function PanelBody() {
  const kb = extSvc<KeybindingsServiceLike>("pi-web.keybindings");
  const actionsSvc = extSvc<ActionsServiceLike>("pi-web.actions");
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"all" | "user" | "conflicts" | "unbound">("all");
  const [recording, setRecording] = useState<string | null>(null);
  const [notice, setNotice] = useState<string>("");
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!kb) return;
    return kb.subscribe(() => setTick((n) => n + 1));
  }, [kb]);
  useEffect(() => {
    if (!actionsSvc) return;
    return actionsSvc.subscribe(() => setTick((n) => n + 1));
  }, [actionsSvc]);

  const snapshot = kb?.snapshot();
  const actions = actionsSvc?.list() ?? [];
  const doc = kb?.document() ?? { enabled: true, bindings: [] };
  const conflictSignatures = new Set((snapshot?.resolution.conflicts ?? []).map((group) => group.signature));
  const platform = snapshot?.platform ?? "linux";

  const disabledCommands = useMemo(
    () => new Set(doc.bindings.filter((binding) => binding.enabled === false).map((binding) => binding.command)),
    [doc],
  );

  const rows = useMemo(() => {
    void tick;
    if (!snapshot) return [];
    const byCommand = new Map<string, ActionLike>();
    for (const action of actions) byCommand.set(action.id, action);
    const rowsByCommand = new Map<string, { action: ActionLike; bindings: KeybindingSnapshotLike["bindings"] }>();
    for (const binding of snapshot.bindings) {
      if (binding.block) continue;
      const action = byCommand.get(binding.command) ?? {
        id: binding.command, title: binding.command, category: [w("unregistered")], owner: binding.owner, public: false,
      };
      const row = rowsByCommand.get(binding.command) ?? { action, bindings: [] };
      row.bindings.push(binding);
      rowsByCommand.set(binding.command, row);
    }
    // Unbound actions belong in the list too: that is how a key gets assigned.
    for (const action of actions) {
      if (!rowsByCommand.has(action.id)) rowsByCommand.set(action.id, { action, bindings: [] });
    }
    const needle = query.trim().toLowerCase();
    return [...rowsByCommand.values()]
      .filter((row) => {
        if (view === "user" && !doc.bindings.some((binding) => binding.command === row.action.id || binding.command === `-${row.action.id}`)) {
          return false;
        }
        if (view === "unbound" && row.bindings.length > 0) return false;
        if (view === "conflicts" && !row.bindings.some((binding) => conflictSignatures.has(binding.signature))) return false;
        if (!needle) return true;
        const haystack = [row.action.title, row.action.id, ...row.bindings.map((binding) => displaySignature(binding.signature, platform))]
          .join(" ").toLowerCase();
        return haystack.includes(needle);
      })
      .sort((a, b) => a.action.id.localeCompare(b.action.id));
  }, [actions, conflictSignatures, doc, platform, query, snapshot, tick, view]);

  const grouped = useMemo(() => {
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = row.action.category[0] ?? "other";
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
    return [...groups.entries()];
  }, [rows]);

  const save = async (bindings: UserBindingLike[], enabled = doc.enabled) => {
    if (!kb) return;
    const result = await kb.save({ version: 1, enabled, bindings });
    setNotice(result.ok ? w("saved") : `${w("failed")}: ${result.error ?? ""}${result.errors?.length ? ` (${result.errors.join("; ")})` : ""}`);
  };

  const entriesOf = (command: string) => doc.bindings.filter((binding) => binding.command === command || binding.command === `-${command}`);

  const clearCommand = (command: string) => save(doc.bindings.filter((binding) => binding.command !== command && binding.command !== `-${command}`));

  const disableCommand = (command: string) => save([
    ...doc.bindings.filter((binding) => binding.command !== command && binding.command !== `-${command}`),
    { command, enabled: false },
  ]);

  const enableCommand = (command: string) => save(doc.bindings.filter((binding) => !(binding.command === command && binding.enabled === false)));

  const assign = (command: string, spec: string) => {
    const next = doc.bindings.filter((binding) => binding.command !== command && binding.command !== `-${command}`);
    const newSignature = kb?.preview(spec) ?? spec;
    // The shipped default on another chord must stop firing, or the action would
    // answer to both keys ("change" means move, as in VS Code's editor).
    const defaults = (snapshot?.bindings ?? []).filter((binding) => binding.command === command && binding.source !== "user");
    for (const binding of defaults) {
      if (binding.signature === newSignature) continue;
      next.push({ command: `-${command}`, [PLATFORM_FIELD[platform]]: specFor(binding.signature, platform) } as UserBindingLike);
    }
    next.push({ command, key: spec });
    void save(next);
  };

  // The recorder swallows every key on the page until a chord or Esc arrives.
  useEffect(() => {
    if (!recording) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(null);
        return;
      }
      const spec = specFromEvent(event, platform);
      if (!spec) {
        setNotice(w("needModifier"));
        return;
      }
      if (isBrowserReserved(spec)) {
        setNotice(w("reserved"));
        return;
      }
      const command = recording;
      setRecording(null);
      setNotice("");
      assign(command, spec);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const exportDoc = () => {
    const blob = new Blob([JSON.stringify({ version: 1, enabled: doc.enabled, bindings: doc.bindings }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "pi-web-keybindings.json";
    link.click();
    URL.revokeObjectURL(url);
  };

  const importDoc = async (file: File | null | undefined) => {
    if (!file || !kb) return;
    try {
      const parsed = JSON.parse(await file.text()) as { enabled?: boolean; bindings?: UserBindingLike[] };
      const bindings = Array.isArray(parsed.bindings) ? parsed.bindings : [];
      await save(bindings, parsed.enabled !== false);
    } catch (error) {
      setNotice(`${w("failed")}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <div data-ext-float="1" data-ext-float-w="760" data-ext-float-h="560" style={ST.panel}>
      <div style={ST.head}>
        <strong style={{ fontSize: 13 }}>{w("title")}</strong>
        <label style={{ ...ST.muted, display: "inline-flex", alignItems: "center", gap: 4, marginLeft: 8 }}>
          <input
            type="checkbox"
            checked={snapshot?.enabled !== false}
            onChange={(event) => void save(doc.bindings, event.target.checked)}
          />
          {w("enabled")}
        </label>
        <span style={{ flex: 1 }} />
        <button style={ST.btn} onClick={() => void save([], doc.enabled)}>{w("presetDefault")}</button>
        <button style={ST.btn} onClick={exportDoc}>{w("export")}</button>
        <button style={ST.btn} onClick={() => fileRef.current?.click()}>{w("import")}</button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json"
          style={{ display: "none" }}
          onChange={(event) => { void importDoc(event.target.files?.[0]); event.target.value = ""; }}
        />
        <button style={ST.btn} onClick={closeHotkeysPanel} title="Esc">✕</button>
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center", padding: "8px 14px 0" }}>
        <input style={ST.input} value={query} placeholder={w("search")} onChange={(event) => setQuery(event.target.value)} />
        {(["all", "user", "conflicts", "unbound"] as const).map((id) => (
          <button
            key={id}
            style={{ ...ST.btn, ...(view === id ? { borderColor: "var(--accent,#2563eb)", color: "var(--accent,#2563eb)" } : {}) }}
            onClick={() => setView(id)}
          >{w(id)}</button>
        ))}
      </div>

      {recording ? <div style={{ ...ST.muted, padding: "6px 14px 0" }}>{w("recording")}: {recording}</div> : null}
      {notice ? <div style={{ ...ST.muted, padding: "6px 14px 0" }}>{notice}</div> : null}

      <div style={ST.body}>
        {grouped.length === 0 ? <div style={ST.muted}>{w("empty")}</div> : null}
        {grouped.map(([category, list]) => (
          <div key={`group:${category}`} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div style={{ ...ST.muted, textTransform: "uppercase", letterSpacing: ".06em", marginTop: 6 }}>{displayCategory(category)}</div>
            {list.map((row) => {
              const disabled = disabledCommands.has(row.action.id);
              const bindings = [...row.bindings].reverse();
              return (
                <div
                  key={row.action.id}
                  data-hotkeys-row={row.action.id}
                  style={{ ...ST.row, ...(recording === row.action.id ? { boxShadow: "inset 0 0 0 1px var(--accent,#2563eb)" } : {}) }}
                  onMouseEnter={(event) => { event.currentTarget.style.background = "var(--bg-hover,#f2f2f2)"; }}
                  onMouseLeave={(event) => { event.currentTarget.style.background = "transparent"; }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {displayTitle(row.action)}
                      {disabled ? <span style={{ ...ST.muted, marginLeft: 6 }}>({w("disabled")})</span> : null}
                    </div>
                    <div style={{ ...ST.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {row.action.id}{row.action.when ? ` · ${row.action.when}` : ""}
                    </div>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {bindings.length === 0 ? <span style={ST.muted}>—</span> : bindings.map((binding, index) => (
                      <span key={`b:${row.action.id}:${binding.signature}:${index}`} style={ST.kbd} title={binding.when ?? ""}>
                        {displaySignature(binding.signature, platform)}
                        {conflictSignatures.has(binding.signature) ? " ⚠" : ""}
                      </span>
                    ))}
                  </div>
                  <div style={ST.muted}>{bindings[0] ? sourceLabel(bindings[0].source) : ""}</div>
                  <div style={{ display: "flex", gap: 4, justifyContent: "flex-end" }}>
                    <button data-hotkeys-action="record" style={ST.btn} onClick={() => setRecording(row.action.id)} title={w("record")}>⏺</button>
                    <button data-hotkeys-action="reset" style={ST.btn} onClick={() => clearCommand(row.action.id)} disabled={entriesOf(row.action.id).length === 0} title={w("clear")}>↺</button>
                    {disabled
                      ? <button data-hotkeys-action="enable" style={ST.btn} onClick={() => enableCommand(row.action.id)}>{w("enable")}</button>
                      : <button data-hotkeys-action="disable" style={ST.btn} onClick={() => disableCommand(row.action.id)}>{w("disable")}</button>}
                  </div>
                </div>
              );
            })}
          </div>
        ))}

        {(snapshot?.resolution.errors ?? []).length > 0 ? (
          <div style={{ ...ST.muted, marginTop: 8 }}>
            {w("errors")}: {(snapshot?.resolution.errors ?? []).join(" · ")}
          </div>
        ) : null}
      </div>
    </div>
  );
}