/**
 * git-ops-client · remote management dialog.
 *
 * Owns remote CRUD + single-remote fetch. Pull / Push are NOT reimplemented here: the row
 * buttons only emit `onSync({ remote, branch })` and the host opens the existing SyncDialog
 * (graph first, then confirm) scoped to that remote/branch.
 *
 * Errors render with an optional `@ AI` action: the shared layer stays vocabulary-free, the host
 * supplies `onAskAi` (composer handoff, never auto-send).
 *
 * Theme: host CSS vars only. No polling: list/refs load on open and after each write.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createGitOpsApi } from "./api.mjs";
import { makeT } from "./i18n.mjs";
import { uiConfirm } from "../ui-dialogs";

interface RemoteRow {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  fetchUrls: string[];
  pushUrls: string[];
}

interface ApiResult { status: number; data: any }

export interface RemoteDialogProps {
  apiUrl?: (path: string) => string;
  cwd: string;
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
  /** Open the shared SyncDialog for this remote/branch (host owns the graph confirm). */
  onSync?: (target: { remote: string; branch: string }) => void;
  /** Hand a failure to the composer. Return true when the handoff succeeded (dialog may close). */
  onAskAi?: (info: { error: string; action?: string; remote?: string; branch?: string }) => boolean;
  locale?: string;
  zIndex?: number;
}

/** Mask URL userinfo for display (same idea as the engine's audit redaction).
 *  Linear scan: the equivalent regex is polynomial on adversarial input (CodeQL js/polynomial-redos). */
export function maskUrl(url: string): string {
  const s = String(url || "");
  const isSchemeChar = (c: string) => /[A-Za-z0-9+.-]/.test(c);
  let out = "";
  let i = 0;
  while (i < s.length) {
    const schemeEnd = s.indexOf("://", i);
    if (schemeEnd < 0) { out += s.slice(i); break; }
    let nameStart = schemeEnd;
    while (nameStart > i && isSchemeChar(s[nameStart - 1])) nameStart--;
    while (nameStart < schemeEnd && !/[A-Za-z]/.test(s[nameStart])) nameStart++;
    if (nameStart === schemeEnd) { out += s.slice(i, schemeEnd + 3); i = schemeEnd + 3; continue; }
    let at = -1;
    for (let j = schemeEnd + 3; j < s.length; j++) {
      const c = s[j];
      if (c === "@") { at = j; break; }
      if (c === "/" || /\s/.test(c)) break;
    }
    if (at < 0) { out += s.slice(i, schemeEnd + 3); i = schemeEnd + 3; continue; }
    const userinfo = s.slice(schemeEnd + 3, at);
    const user = userinfo.includes(":") ? userinfo.slice(0, userinfo.indexOf(":")) : "";
    out += s.slice(i, schemeEnd + 3) + (user ? user + ":***" : "***") + "@";
    i = at + 1;
  }
  return out;
}

export function RemoteDialog(p: RemoteDialogProps) {
  const t = makeT(p.locale);
  const api = useMemo(() => createGitOpsApi({ apiUrl: p.apiUrl }), [p.apiUrl]);
  const [remotes, setRemotes] = useState<RemoteRow[] | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [detached, setDetached] = useState(false);
  const [branch, setBranch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string; action?: string; remote?: string } | null>(null);
  const [addName, setAddName] = useState("");
  const [addUrl, setAddUrl] = useState("");
  const [edit, setEdit] = useState<{ name: string; newName: string; url: string; pushUrl: string; clearPush: boolean } | null>(null);
  const [bump, setBump] = useState(0);
  const listId = useRef("aiti-remote-branches-" + Math.random().toString(36).slice(2, 8)).current;
  const cwdRef = useRef(p.cwd);

  // A different folder in the same mounted bar: drop branch/edit/list state from the old cwd.
  useEffect(() => {
    if (cwdRef.current === p.cwd) return;
    cwdRef.current = p.cwd;
    setBranch("");
    setEdit(null);
    setMsg(null);
    setRemotes(null);
  }, [p.cwd]);

  const fail = useCallback((text: string, action?: string, remote?: string) => {
    setMsg({ kind: "err", text, action, remote });
  }, []);

  useEffect(() => {
    if (!p.open) return;
    let dead = false;
    void (async () => {
      const [rl, rf] = await Promise.all([api.remoteList(p.cwd), api.refs(p.cwd)]);
      if (dead) return;
      if (rl.status === 200 && rl.data?.ok !== false) {
        setRemotes(Array.isArray(rl.data?.remotes) ? rl.data.remotes : []);
      } else {
        setRemotes([]);
        fail(String(rl.data?.error || "HTTP " + rl.status), "git remote -v");
      }
      if (rf.status === 200 && rf.data?.ok !== false) {
        const d = rf.data || {};
        const cur = typeof d.current === "string" ? d.current : "";
        const bs = Array.isArray(d.branches) ? d.branches : [];
        const det = !!d.detached;
        setBranches(bs);
        setDetached(det);
        // An unborn branch has no ref yet (fresh init): still default to HEAD's name.
        setBranch((prev) => prev || (!det && cur ? cur : ""));
      }
    })();
    return () => { dead = true; };
  }, [p.open, p.cwd, api, bump, fail]);

  useEffect(() => {
    if (!p.open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) p.onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [p.open, busy, p.onClose]);

  const run = useCallback(async (id: string, action: string, fn: () => Promise<ApiResult>, okText: string, remote?: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(id);
    setMsg(null);
    try {
      const r = await fn();
      if (r.status !== 200 || r.data?.ok === false) {
        fail(String(r.data?.error || "HTTP " + r.status), action, remote);
        return false;
      }
      setMsg({ kind: "ok", text: okText });
      setBump((v) => v + 1);
      p.onChanged?.();
      return true;
    } finally {
      setBusy(null);
    }
  }, [busy, fail, p]);

  const doAdd = useCallback(() => {
    const name = addName.trim();
    const url = addUrl.trim();
    if (!name || !url) { fail(t("remoteNameUrlRequired"), "git remote add"); return; }
    void run("add", `git remote add ${name}`, () => api.remoteAdd(p.cwd, name, url), t("remoteAdded") + " · " + name)
      .then((ok) => { if (ok) { setAddName(""); setAddUrl(""); } });
  }, [addName, addUrl, api, p.cwd, run, t, fail]);

  const doFetch = useCallback((r: RemoteRow) => {
    void run("fetch:" + r.name, `git fetch ${r.name}`, () => api.fetch(p.cwd, r.name), t("remoteFetched") + " · " + r.name, r.name);
  }, [api, p.cwd, run, t]);

  const doSync = useCallback((r: RemoteRow, kind: "pull" | "push") => {
    const b = branch.trim();
    if (!b) { fail(t("remoteNoBranch"), `git ${kind}`, r.name); return; }
    p.onSync?.({ remote: r.name, branch: b });
  }, [branch, fail, p, t]);

  const doRemove = useCallback(async (r: RemoteRow) => {
    const urls = [...r.fetchUrls, ...r.pushUrls].filter(Boolean).map(maskUrl).join("\n");
    const ok = await uiConfirm({
      title: t("remoteRemoveTitle"),
      message: r.name + (urls ? "\n" + urls : "") + "\n\n" + t("remoteRemoveNote"),
      confirmText: t("remoteRemove"),
      cancelText: t("cancel"),
      danger: true,
    });
    if (!ok) return;
    await run("rm:" + r.name, `git remote remove ${r.name}`, () => api.remoteRemove(p.cwd, r.name), t("remoteRemoved") + " · " + r.name, r.name);
  }, [api, p.cwd, run, t]);

  const saveEdit = useCallback(async () => {
    if (!edit || busy) return;
    const orig = remotes?.find((r) => r.name === edit.name);
    const newName = edit.newName.trim();
    if (!newName) { fail(t("remoteNameUrlRequired"), "git remote rename", edit.name); return; }
    setBusy("edit");
    setMsg(null);
    try {
      if (newName !== edit.name) {
        const r = await api.remoteRename(p.cwd, edit.name, newName);
        if (r.status !== 200 || r.data?.ok === false) { fail(String(r.data?.error || "HTTP " + r.status), `git remote rename ${edit.name}`, edit.name); return; }
      }
      if (orig && edit.url.trim() && edit.url.trim() !== orig.fetchUrl) {
        const r = await api.remoteSetUrl(p.cwd, newName, edit.url.trim());
        if (r.status !== 200 || r.data?.ok === false) { fail(String(r.data?.error || "HTTP " + r.status), `git remote set-url ${newName}`, newName); return; }
      }
      if (orig && edit.clearPush) {
        const r = await api.remoteSetUrl(p.cwd, newName, "", { push: true, clear: true });
        if (r.status !== 200 || r.data?.ok === false) { fail(String(r.data?.error || "HTTP " + r.status), `git remote set-url --push --delete ${newName}`, newName); return; }
      } else if (orig && edit.pushUrl.trim() && edit.pushUrl.trim() !== orig.pushUrl) {
        const r = await api.remoteSetUrl(p.cwd, newName, edit.pushUrl.trim(), { push: true });
        if (r.status !== 200 || r.data?.ok === false) { fail(String(r.data?.error || "HTTP " + r.status), `git remote set-url --push ${newName}`, newName); return; }
      }
      setEdit(null);
      setMsg({ kind: "ok", text: t("remoteUpdated") });
    } finally {
      setBusy(null);
      // Partial success is possible (rename ok, set-url failed): always refresh the list.
      setBump((v) => v + 1);
      p.onChanged?.();
    }
  }, [edit, remotes, api, p, t, fail, busy]);

  const askAi = useCallback(() => {
    if (!msg || msg.kind !== "err" || !p.onAskAi) return;
    const ok = p.onAskAi({ error: msg.text, action: msg.action, remote: msg.remote, branch: branch.trim() || undefined });
    if (ok) p.onClose();
  }, [msg, p, branch]);

  if (!p.open) return null;

  const mono = "var(--font-mono)";
  const inputStyle = {
    height: 26, padding: "0 7px", borderRadius: 6, border: "1px solid var(--border)",
    background: "var(--bg-panel)", color: "var(--text)", fontSize: 11.5, fontFamily: mono, outline: "none", minWidth: 0,
  } as const;
  const btnStyle = (primary?: boolean, danger?: boolean) => ({
    height: 24, padding: "0 9px", borderRadius: 6, fontSize: 11, cursor: busy ? "not-allowed" : "pointer", whiteSpace: "nowrap" as const,
    border: "1px solid " + (primary ? "var(--accent)" : danger ? "color-mix(in srgb, var(--danger, #ef4444) 45%, var(--border))" : "var(--border)"),
    background: primary ? "var(--accent)" : "transparent",
    color: primary ? "var(--bg)" : danger ? "var(--danger, #ef4444)" : "var(--text)",
    fontWeight: primary ? 600 : 400,
    opacity: busy ? 0.6 : 1,
  } as const);

  return (
    <div onClick={(e) => { if (e.target === e.currentTarget && !busy) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: p.zIndex ?? 900, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div data-ext-float="1" data-ext-float-full="1"
        data-ext-float-key="aiti-git-ops.remotes.v1" data-ext-float-w={540} data-ext-float-h={560} data-ext-float-min-h={320}
        onClick={(e) => e.stopPropagation()}
        style={{ position: "relative", width: 540, height: 560, maxWidth: "94vw", maxHeight: "84vh", display: "flex", flexDirection: "column",
          borderRadius: 10, background: "var(--bg)", border: "1px solid var(--border)",
          boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", fontWeight: 600, flexShrink: 0 }}>
          {t("remoteTitle")}
          <span title={p.cwd} style={{ fontFamily: mono, fontSize: 10, fontWeight: 400, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{p.cwd}</span>
          <span style={{ flex: 1 }} />
          <button type="button" onClick={p.onClose} disabled={!!busy} title={t("close")} aria-label={t("close")}
            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: busy ? "not-allowed" : "pointer", fontSize: 12, padding: "2px 4px" }}>✕</button>
        </div>

        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "10px 12px", display: "flex", flexDirection: "column", gap: 9 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 180px", minWidth: 150 }}>
              <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{t("remoteSyncBranch")}</span>
              <input type="text" value={branch} list={listId} placeholder={t("remoteBranchPlaceholder")}
                onChange={(e) => setBranch(e.target.value)} style={inputStyle} />
              {detached ? <span style={{ fontSize: 9.5, color: "var(--text-dim)" }}>{t("remoteDetachedHint")}</span> : null}
              <datalist id={listId}>{branches.map((b) => <option key={b} value={b} />)}</datalist>
            </label>
            <span style={{ fontSize: 10.5, color: "var(--text-dim)", maxWidth: 220 }}>{t("remoteSyncHint")}</span>
          </div>

          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <input type="text" value={addName} onChange={(e) => setAddName(e.target.value)} placeholder={t("remoteNamePlaceholder")} style={{ ...inputStyle, flex: "0 0 130px" }} />
            <input type="text" value={addUrl} onChange={(e) => setAddUrl(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") doAdd(); }}
              placeholder={t("remoteUrlPlaceholder")} style={{ ...inputStyle, flex: "1 1 220px" }} />
            <button type="button" disabled={!!busy} onClick={doAdd} style={btnStyle(true)}>{t("remoteAdd")}</button>
          </div>

          {remotes === null ? (
            <div style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("remoteLoading")}</div>
          ) : remotes.length === 0 ? (
            <div style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("remoteEmpty")}</div>
          ) : remotes.map((r) => (
            <div key={r.name} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6, background: "var(--bg-panel)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontFamily: mono, fontWeight: 700, fontSize: 12 }}>{r.name}</span>
                <span style={{ flex: 1 }} />
                <button type="button" disabled={!!busy} onClick={() => doFetch(r)} style={btnStyle()}>{t("remoteFetch")}</button>
                {p.onSync ? <button type="button" disabled={!!busy} onClick={() => doSync(r, "pull")} style={btnStyle()}>{t("remotePull")}</button> : null}
                {p.onSync ? <button type="button" disabled={!!busy} onClick={() => doSync(r, "push")} style={btnStyle()}>{t("remotePush")}</button> : null}
                <button type="button" disabled={!!busy} onClick={() => { setEdit({ name: r.name, newName: r.name, url: "", pushUrl: "", clearPush: false }); setMsg(null); }} style={btnStyle()}>{t("remoteEdit")}</button>
                <button type="button" disabled={!!busy} onClick={() => void doRemove(r)} style={btnStyle(false, true)}>{t("remoteRemove")}</button>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 1, fontFamily: mono, fontSize: 10.5, color: "var(--text-dim)", overflowWrap: "anywhere" }}>
                {(r.fetchUrls.length ? r.fetchUrls : [r.fetchUrl]).filter(Boolean).map((u, i) => (
                  <div key={"f" + i}><span style={{ color: "var(--text-muted)" }}>fetch </span>{maskUrl(u)}</div>
                ))}
                {r.pushUrls.filter((u) => u && !r.fetchUrls.includes(u)).map((u, i) => (
                  <div key={"p" + i}><span style={{ color: "var(--text-muted)" }}>push  </span>{maskUrl(u)}</div>
                ))}
              </div>
              {edit && edit.name === r.name ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, borderTop: "1px dashed var(--border)", paddingTop: 7 }}>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <input type="text" value={edit.newName} onChange={(e) => setEdit({ ...edit, newName: e.target.value })} style={{ ...inputStyle, flex: "0 0 130px" }} />
                    <input type="text" value={edit.url} onChange={(e) => setEdit({ ...edit, url: e.target.value })}
                      placeholder={maskUrl(r.fetchUrl)} style={{ ...inputStyle, flex: "1 1 220px" }} />
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <input type="text" value={edit.pushUrl} onChange={(e) => setEdit({ ...edit, pushUrl: e.target.value })}
                      placeholder={r.pushUrl && r.pushUrl !== r.fetchUrl ? maskUrl(r.pushUrl) : t("remotePushUrlPlaceholder")} style={{ ...inputStyle, flex: "1 1 220px" }} />
                    {r.pushUrl && r.pushUrl !== r.fetchUrl ? (
                      <button type="button" onClick={() => setEdit({ ...edit, clearPush: !edit.clearPush, pushUrl: "" })}
                        style={{ ...btnStyle(), color: edit.clearPush ? "var(--danger, #ef4444)" : "var(--text-muted)" }}>{edit.clearPush ? "✓ " : ""}{t("remoteClear")}</button>
                    ) : null}
                  </div>
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                    <button type="button" disabled={!!busy} onClick={() => setEdit(null)} style={btnStyle()}>{t("cancel")}</button>
                    <button type="button" disabled={!!busy} onClick={() => void saveEdit()} style={btnStyle(true)}>{t("remoteSave")}</button>
                  </div>
                </div>
              ) : null}
            </div>
          ))}

          {msg ? (
            <div style={{ display: "flex", gap: 8, alignItems: "flex-start", borderRadius: 6, padding: "5px 8px",
              background: "color-mix(in srgb, var(--text) 5%, transparent)",
              color: msg.kind === "err" ? "var(--text)" : "var(--ok, #4ade80)",
              fontFamily: mono, fontSize: 10.5, overflowWrap: "anywhere" }}>
              <span style={{ flex: 1, minWidth: 0, whiteSpace: "pre-wrap" }}>{msg.kind === "err" ? "⚠ " : "✓ "}{msg.text}</span>
              {msg.kind === "err" && p.onAskAi ? (
                <button type="button" onClick={askAi} title={t("remoteAskAiTitle")}
                  style={{ flexShrink: 0, height: 20, padding: "0 7px", borderRadius: 5, fontSize: 10.5, fontWeight: 600, cursor: "pointer",
                    background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)",
                    border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)" }}>{t("remoteAskAi")}</button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div style={{ padding: "8px 12px 10px", borderTop: "1px solid var(--border)", display: "flex", justifyContent: "flex-end", flexShrink: 0 }}>
          <button type="button" onClick={p.onClose} disabled={!!busy} style={{ ...btnStyle(), height: 27, padding: "0 14px" }}>{t("close")}</button>
        </div>
      </div>
    </div>
  );
}
