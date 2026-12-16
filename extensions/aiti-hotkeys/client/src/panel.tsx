/**
 * panel — the shortcut manager (aiti-hotkeys' client half).
 *
 * Reads the registry's effective table, the action list and a candidate
 * resolution from the host services, edits the user layer, previews the diff
 * and saves it back. The keyboard itself stays in the host's dispatcher: this
 * panel never listens for global keys — only the armed recorder does, in the
 * capture phase, swallowing everything until the chord is complete or Esc.
 */

import { useState, useEffect, useMemo, useRef } from "react";
import { extSvc, getCtx } from "./host-shim";
import { usePresent } from "@aiti-ai/ext-shared/ext-float-dock-lite";
import { HELP_KEY, PANEL_KEY, closeHotkeysHelp, closeHotkeysPanel } from "./entry";
import {
  diffBindings,
  isBrowserReserved,
  mergeBindings,
  specFromEvent,
  type BindingDiffRow,
  type EffectiveBinding,
  type Platform,
  type UserBindingLike,
} from "./bindings-diff";
import { presetBindings, type KeymapStyle } from "./keymap-presets";

export { diffBindings, isBrowserReserved, mergeBindings, specFromEvent };
export type { BindingDiffRow, EffectiveBinding, UserBindingLike };

interface KeybindingSnapshotLike {
  enabled: boolean;
  platform: Platform;
  bindings: EffectiveBinding[];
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

interface KeybindingsServiceLike {
  snapshot(): KeybindingSnapshotLike;
  document(): { enabled: boolean; bindings: UserBindingLike[] };
  subscribe(cb: () => void): () => void;
  save(doc: { version: 1; enabled: boolean; bindings: UserBindingLike[] }): Promise<{ ok: boolean; error?: string; errors?: string[] }>;
  load(): Promise<unknown>;
  preview(spec: string): string | null;
  /** The chords the command ships with (user layer excluded). */
  defaults?(command: string): string[];
  /** The removal entry that moves the action to `spec` on every platform. */
  removalFor?(command: string, spec: string): Partial<Record<"mac" | "win" | "linux", string>> | null;
  /** Resolves a candidate user layer without applying it. */
  previewBindings(bindings: UserBindingLike[]): EffectiveBinding[];
}

interface ActionsServiceLike {
  list(): ActionLike[];
  subscribe(cb: () => void): () => void;
}

// ── Words: the panel is extension UI, so it carries its own table instead of
//    adding five host locales for a surface only this extension shows. ──
const WORDS: Record<string, [string, string]> = {
  title: ["Keyboard shortcuts", "快捷键"],
  search: ["Filter by action or key", "按动作或键位过滤"],
  all: ["All", "全部"],
  user: ["Mine", "已改"],
  conflicts: ["Conflicts", "冲突"],
  unbound: ["Unbound", "未绑定"],
  enabled: ["Shortcuts on", "快捷键启用"],
  record: ["Record a chord (one or two strokes)", "录制组合键（可两段）"],
  clear: ["Reset to default", "恢复默认"],
  disable: ["Disable", "停用"],
  enable: ["Enable", "启用"],
  import: ["Import…", "导入…"],
  export: ["Export", "导出"],
  resetAll: ["Reset to shipped defaults", "恢复内置默认"],
  recording: ["Press the keys", "按下组合键"],
  secondStroke: ["One stroke more for a chord, or wait", "再按一段成 chord，或等待自动确认"],
  recordingChord: ["Chord", "chord"],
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
  preview: ["Preview", "预览"],
  apply: ["Apply", "应用"],
  cancel: ["Cancel", "取消"],
  merge: ["Merge into my bindings", "合并到我的键位"],
  replace: ["Replace my bindings", "替换我的键位"],
  noChanges: ["This changes nothing", "没有任何变化"],
  changes: ["changes", "处变化"],
  wins: ["wins", "生效"],
  shadowed: ["shadowed", "被覆盖"],
  noConflicts: ["No conflicting shortcuts", "没有冲突的快捷键"],
  preset: ["Preset", "预设"],
  presetBoth: ["Both keymaps", "双套键位"],
  presetVscode: ["VS Code keymap", "VS Code 键位"],
  presetIdea: ["IDEA keymap", "IDEA 键位"],
  helpTitle: ["Shortcuts that work right now", "当前可用的快捷键"],
  helpHint: ["Search by action or key", "按动作或键位搜索"],
  helpEmpty: ["No shortcut is active here", "这里没有可用的快捷键"],
  gestureDoubleShift: ["Double Shift gesture (not rebindable)", "双击 Shift 手势（不可改键）"],
};

function isZh(): boolean {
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
  "core.sidebar.toggle": ["Toggle the sidebar", "开合侧栏"],
  "core.rightPanel.toggle": ["Toggle the right panel", "开合右侧面板"],
  "core.terminal.open": ["Open a terminal", "打开终端"],
  "core.settings.open": ["Open settings", "打开设置"],
  "core.appCenter.open": ["Open the app center", "打开应用中心"],
  "composer.openModelSelector": ["Select model", "选择模型"],
  "composer.focus": ["Focus the composer", "聚焦输入框"],
  "composer.compact": ["Compact the context", "压缩上下文"],
};

/** Gestures the keybinding grammar cannot express (modifier-only strokes), shown read-only beside the real chips. */
const GESTURE_HINTS: Record<string, string[]> = {
  "ext.aiti-search-everywhere.open": ["Shift Shift"],
};

const CATEGORY_TITLES: Record<string, [string, string]> = {
  composer: ["Composer", "输入框"],
  session: ["Session", "会话"],
  ui: ["Interface", "界面"],
  other: ["Other", "其他"],
};

/**
 * The shipped keymap packs live in `keymap-presets.ts`: a preset is a user-layer
 * document, so a new pack is one entry there (or an import — that needs no
 * release at all).
 */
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

const ST = {
  panel: {
    position: "fixed", right: 24, bottom: 96, zIndex: 2147483101,
    display: "flex", flexDirection: "column",
    background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)",
    border: "1px solid var(--border,#e0e0e0)", borderRadius: 14,
    boxShadow: "0 18px 60px rgba(0,0,0,.25)",
    width: 780, maxWidth: "96vw", maxHeight: "86vh", overflow: "hidden", fontSize: 13,
  } as const,
  head: {
    display: "flex", alignItems: "center", gap: 8, padding: "10px 14px",
    borderBottom: "1px solid var(--border,#e0e0e0)", background: "var(--bg-subtle,#f5f5f5)",
  } as const,
  body: { padding: "10px 14px", display: "flex", flexDirection: "column", gap: 8, overflow: "auto", minHeight: 0 } as const,
  row: {
    display: "grid", gridTemplateColumns: "1fr 170px 90px auto", gap: 8, alignItems: "center",
    padding: "6px 8px", borderRadius: 8, border: "1px solid transparent",
  } as const,
  btn: {
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 4,
    padding: "3px 9px", fontSize: 12, lineHeight: 1.5, borderRadius: 7, cursor: "pointer",
    border: "1px solid var(--border,#e0e0e0)", background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)",
  } as const,
  primary: {
    borderColor: "var(--accent,#2563eb)", background: "var(--accent,#2563eb)", color: "#fff",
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
  preview: {
    margin: "0 14px", padding: "10px 12px", borderRadius: 10,
    border: "1px solid var(--accent,#2563eb)", background: "var(--bg-subtle,#f5f5f5)",
    display: "flex", flexDirection: "column", gap: 6, maxHeight: "46vh", overflow: "auto",
  } as const,
};

function sourceLabel(source: string): string {
  if (source === "user") return w("sourceUser");
  if (source === "core") return w("sourceCore");
  return w("sourceExt");
}

/** The chord of a binding, written for the platform (`mod` resolved). */
function displaySignature(signature: string, platform: Platform): string {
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
    const name = key.startsWith("[")
      ? key.slice(1, -1).replace(/^Key/, "").replace(/^Digit/, "")
      : key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1);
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

/** A user-layer spec for one chord on one platform (removal entries need it). */
function specFor(signature: string): string {
  return signature;
}

interface PreviewState {
  title: string;
  candidate: UserBindingLike[];
  enabled: boolean;
  merge: boolean;
  /** Import keeps the file's own name in the title; a preset does not. */
  fromFile: boolean;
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
  const [recordedStroke, setRecordedStroke] = useState<string | null>(null);
  const [notice, setNotice] = useState<string>("");
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const strokesRef = useRef<string[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    const rowsByCommand = new Map<string, { action: ActionLike; bindings: EffectiveBinding[] }>();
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
    // The shipped default on another chord must stop firing, or the action would
    // answer to both keys ("change" means move, as in VS Code's editor). The host
    // computes the removal on every platform — a platform-local entry would leave
    // the old key live on macOS/Windows — and from the default layer, so a panel
    // that rendered before the manifest still writes it.
    const removal = kb?.removalFor?.(command, spec);
    if (removal) next.push({ command: `-${command}`, ...removal } as UserBindingLike);
    next.push({ command, key: spec });
    void save(next);
  };

  // ── Recorder: one combo, or two within 1.2 s for a chord. Esc cancels, and
  //    every key is swallowed while it is armed. ──
  useEffect(() => {
    if (!recording) {
      strokesRef.current = [];
      setRecordedStroke(null);
      return;
    }
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const commit = (spec: string) => {
      clearTimer();
      strokesRef.current = [];
      setRecordedStroke(null);
      setRecording(null);
      assign(recording, spec);
    };
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        clearTimer();
        strokesRef.current = [];
        setRecordedStroke(null);
        setRecording(null);
        return;
      }
      // Plain Enter accepts the single stroke waiting for its second one.
      if (event.key === "Enter" && !event.ctrlKey && !event.altKey && !event.metaKey && strokesRef.current.length === 1) {
        commit(strokesRef.current[0]);
        return;
      }
      const spec = specFromEvent(event, platform);
      const refused = !spec ? w("needModifier") : isBrowserReserved(spec) ? w("reserved") : null;
      if (refused) {
        setNotice(refused);
        // A refused stroke while waiting for the second one abandons the chord:
        // committing the first stroke alone would save a binding the user never
        // asked for.
        if (strokesRef.current.length === 1) {
          clearTimer();
          strokesRef.current = [];
          setRecordedStroke(null);
          setRecording(null);
        }
        return;
      }
      if (!spec) return;
      if (strokesRef.current.length === 0) {
        strokesRef.current = [spec];
        setRecordedStroke(spec);
        setNotice("");
        clearTimer();
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          const first = strokesRef.current[0];
          if (first) commit(first);
        }, 1200);
        return;
      }
      const first = strokesRef.current[0];
      commit(`${first} ${spec}`);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      clearTimer();
    };
  }, [recording, platform]);

  // ── Preview (preset or import): resolve the candidate host-side, diff it
  //    against what is in effect now, then apply or cancel. ──
  const previewDiff = useMemo(() => {
    if (!preview || !kb) return [];
    const candidate = preview.merge ? mergeBindings(doc.bindings, preview.candidate) : preview.candidate;
    const next = kb.previewBindings(candidate).filter((binding) => !binding.block);
    const current = (snapshot?.bindings ?? []).filter((binding) => !binding.block);
    return diffBindings(current, next);
  }, [doc.bindings, kb, preview, snapshot]);

  const openPreview = (state: PreviewState) => {
    setPreview(state);
    setNotice("");
  };

  const applyPreview = () => {
    if (!preview) return;
    const candidate = preview.merge ? mergeBindings(doc.bindings, preview.candidate) : preview.candidate;
    const enabled = preview.enabled;
    setPreview(null);
    void save(candidate, enabled);
  };

  // A keymap style is a whole-layer choice: it replaces the user layer with one
  // style's chords (plus removals for the other style's shipped aliases). The
  // preview shows exactly what would be lost before anything is written.
  const applyPreset = (style: KeymapStyle) => {
    const candidate: UserBindingLike[] = [];
    for (const { command, key } of presetBindings(style)) {
      const removal = kb?.removalFor?.(command, key);
      if (removal) candidate.push({ command: `-${command}`, ...removal } as UserBindingLike);
      candidate.push({ command, key });
    }
    openPreview({
      title: style === "both" ? w("presetBoth") : style === "vscode" ? w("presetVscode") : w("presetIdea"),
      candidate,
      enabled: doc.enabled,
      merge: false,
      fromFile: false,
    });
  };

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
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { enabled?: boolean; bindings?: UserBindingLike[] };
      const bindings = Array.isArray(parsed.bindings) ? parsed.bindings : [];
      openPreview({ title: file.name, candidate: bindings, enabled: parsed.enabled !== false, merge: true, fromFile: true });
    } catch (error) {
      setNotice(`${w("failed")}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const conflicts = snapshot?.resolution.conflicts ?? [];
  const recordingLabel = recordedStroke ? displaySignature(recordedStroke, platform) : "";

  return (
    <div data-ext-float="1" data-ext-float-w="780" data-ext-float-h="600" style={ST.panel}>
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
        <select
          style={{ ...ST.input, flex: "0 0 auto", width: 148 }}
          value=""
          title={w("preset")}
          onChange={(event) => {
            const style = event.target.value as KeymapStyle;
            if (style) applyPreset(style);
          }}
        >
          <option value="">{w("preset")}…</option>
          <option value="both">{w("presetBoth")}</option>
          <option value="vscode">{w("presetVscode")}</option>
          <option value="idea">{w("presetIdea")}</option>
        </select>
        <button
          style={ST.btn}
          title={w("resetAll")}
          onClick={() => openPreview({ title: w("resetAll"), candidate: [], enabled: doc.enabled, merge: false, fromFile: false })}
        >{w("resetAll")}</button>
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
            style={{
              ...ST.btn,
              // One `border` declaration, never `border` + `borderColor` (React
              // rewrites the shorthand and warns about the mix).
              ...(view === id ? { border: "1px solid var(--accent,#2563eb)", color: "var(--accent,#2563eb)" } : {}),
            }}
            onClick={() => setView(id)}
          >{w(id)}</button>
        ))}
      </div>

      {recording ? (
        <div style={{ ...ST.muted, padding: "6px 14px 0" }}>
          {w("recording")}: {recordingLabel || "…"} · {strokesRef.current.length === 1 ? w("secondStroke") : w("recording")}
          <span style={{ marginLeft: 8, color: "var(--text-dim,#999)" }}>{recording}</span>
        </div>
      ) : null}
      {notice ? <div style={{ ...ST.muted, padding: "6px 14px 0" }}>{notice}</div> : null}

      {preview ? (
        <div style={ST.preview}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong>{w("preview")}: {preview.title}</strong>
            <span style={ST.muted}>{previewDiff.length} {w("changes")}</span>
            <span style={{ flex: 1 }} />
            <label style={{ ...ST.muted, display: "inline-flex", alignItems: "center", gap: 4 }}>
              <input type="checkbox" checked={preview.merge} onChange={(event) => setPreview({ ...preview, merge: event.target.checked })} />
              {preview.merge ? w("merge") : w("replace")}
            </label>
            <button style={ST.btn} onClick={() => setPreview(null)}>{w("cancel")}</button>
            <button style={{ ...ST.btn, ...ST.primary }} onClick={applyPreview}>{w("apply")}</button>
          </div>
          {previewDiff.length === 0 ? <div style={ST.muted}>{w("noChanges")}</div> : previewDiff.map((change) => (
            <div key={change.command} data-hotkeys-diff={change.command} style={{ display: "grid", gridTemplateColumns: "1fr 220px", gap: 8 }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{change.command}</span>
              <span style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                {change.from.map((signature) => (
                  <span key={`from-${signature}`} style={{ ...ST.kbd, textDecoration: "line-through", opacity: 0.6 }}>{displaySignature(signature, platform)}</span>
                ))}
                {change.to.map((signature) => (
                  <span key={`to-${signature}`} style={ST.kbd}>{displaySignature(signature, platform)}</span>
                ))}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <div style={ST.body}>
        {view === "conflicts" ? (
          conflicts.length === 0 ? <div style={ST.muted}>{w("noConflicts")}</div> : conflicts.map((group) => (
            <div key={`conflict:${group.signature}`} data-hotkeys-conflict={group.signature} style={{ display: "flex", flexDirection: "column", gap: 2, padding: "6px 8px", border: "1px solid var(--border,#e0e0e0)", borderRadius: 8 }}>
              <div><span style={ST.kbd}>{displaySignature(group.signature, platform)}</span></div>
              {(group.bindings as EffectiveBinding[]).map((binding, index, list) => (
                <div key={`${group.signature}:${binding.command}:${index}`} style={{ ...ST.muted, display: "flex", gap: 6 }}>
                  <span>{binding.command}</span>
                  <span>· {sourceLabel(binding.source)}</span>
                  <span>· {index === list.length - 1 ? w("wins") : w("shadowed")}</span>
                </div>
              ))}
            </div>
          ))
        ) : (
          <>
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
                          {row.action.id}
                          {row.action.when ? ` · ${row.action.when}` : ""}
                          {/* A binding may narrow its own moments further than the action does. */}
                          {[...new Set(bindings.map((binding) => binding.when).filter(Boolean))].map((clause) => (
                            <span key={`when:${row.action.id}:${clause}`} title={clause as string}> · when: {clause}</span>
                          ))}
                        </div>
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                        {bindings.length === 0 && (GESTURE_HINTS[row.action.id] ?? []).length === 0 ? <span style={ST.muted}>—</span> : null}
                        {bindings.map((binding, index) => (
                          <span key={`b:${row.action.id}:${binding.signature}:${index}`} style={ST.kbd} title={binding.when ?? ""}>
                            {displaySignature(binding.signature, platform)}
                            {conflictSignatures.has(binding.signature) ? " ⚠" : ""}
                          </span>
                        ))}
                        {(GESTURE_HINTS[row.action.id] ?? []).map((gesture) => (
                          <span key={`g:${row.action.id}:${gesture}`} style={{ ...ST.kbd, opacity: 0.7, borderStyle: "dashed" }} title={w("gestureDoubleShift")}>
                            {gesture}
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
          </>
        )}

        {(snapshot?.resolution.errors ?? []).length > 0 ? (
          <div style={{ ...ST.muted, marginTop: 8 }}>
            {w("failed")}: {(snapshot?.resolution.errors ?? []).join(" · ")}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The cheat sheet (`?`): every binding whose `when` holds right now, filtered
 * host-side (`active()`), grouped the way the manager groups actions. It reads
 * the same services as the panel and never listens for keys itself — the
 * manifest's `?` binding opens it.
 */
export function HotkeysHelp() {
  const present = usePresent(HELP_KEY);
  if (present !== "floating") return null;
  return <HelpBody />;
}

function HelpBody() {
  const kb = extSvc<KeybindingsServiceLike>("pi-web.keybindings");
  const actionsSvc = extSvc<ActionsServiceLike>("pi-web.actions");
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!kb) return;
    return kb.subscribe(() => setTick((n) => n + 1));
  }, [kb]);
  useEffect(() => {
    if (!actionsSvc) return;
    return actionsSvc.subscribe(() => setTick((n) => n + 1));
  }, [actionsSvc]);

  const snapshot = kb?.snapshot();
  const platform = snapshot?.platform ?? "linux";
  const actions = actionsSvc?.list() ?? [];
  const active = useMemo(() => {
    void tick;
    const service = kb as (KeybindingsServiceLike & { active?: () => EffectiveBinding[] }) | undefined;
    return service?.active?.() ?? [];
  }, [kb, tick]);

  const groups = useMemo(() => {
    const byCommand = new Map(actions.map((action) => [action.id, action] as const));
    const needle = query.trim().toLowerCase();
    const map = new Map<string, Array<{ title: string; chord: string; when?: string }>>();
    for (const binding of active) {
      if (binding.block) continue;
      const action = byCommand.get(binding.command);
      const title = action ? displayTitle(action) : binding.command;
      const chord = displaySignature(binding.signature, platform);
      if (needle && !`${title} ${binding.command} ${chord}`.toLowerCase().includes(needle)) continue;
      const category = action?.category[0] ?? "other";
      const list = map.get(category) ?? [];
      list.push({ title, chord, when: binding.when });
      map.set(category, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [actions, active, platform, query]);

  const total = groups.reduce((sum, [, list]) => sum + list.length, 0);

  return (
    <div data-ext-float="1" data-ext-float-w="520" data-ext-float-h="480" style={{ ...ST.panel, width: 520, maxHeight: "80vh" }}>
      <div style={ST.head}>
        <strong style={{ fontSize: 13 }}>{w("helpTitle")}</strong>
        <span style={{ ...ST.muted, marginLeft: 6 }}>{total}</span>
        <span style={{ flex: 1 }} />
        <input style={{ ...ST.input, maxWidth: 180 }} value={query} placeholder={w("helpHint")} onChange={(event) => setQuery(event.target.value)} />
        <button style={ST.btn} onClick={closeHotkeysHelp} title="Esc">✕</button>
      </div>
      <div style={{ ...ST.body, gap: 4 }}>
        {total === 0 ? <div style={ST.muted}>{w("helpEmpty")}</div> : null}
        {groups.map(([category, list]) => (
          <div key={`help:${category}`} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div style={{ ...ST.muted, textTransform: "uppercase", letterSpacing: ".06em", marginTop: 6 }}>{displayCategory(category)}</div>
            {list.map((row, index) => (
              <div
                key={`help:${category}:${index}:${row.chord}`}
                style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 8, alignItems: "center", padding: "2px 6px" }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {row.title}
                  {row.when ? <span style={{ ...ST.muted, marginLeft: 6 }}>{row.when}</span> : null}
                </span>
                <span style={ST.kbd}>{row.chord}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
