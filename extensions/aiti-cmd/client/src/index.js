/**
 * aiti-cmd client · thin eager entry.
 *
 * Eager surface (small): composer run-status entry, cross-extension globals/services,
 * window event / postMessage bridges, message-recognition topic providers, share sink,
 * and lazy dialog/terminal slot registrations.
 *
 * Heavy UI (window chrome, three dialog apps, terminal views + xterm) lives in heavy.js
 * and is loaded on first real interaction: dialog opened, command detail requested,
 * or a workspace terminal tab becomes active.
 */
import { createKit } from "./kit.js";
import { createStore, createUseStore } from "./state.js";
import { createRunningEntry } from "./entry.js";
import { registerShareSink } from "./sinks.js";

export default function register(ctx) {
  const kit = createKit(ctx);
  const { t, h, api } = kit;
  const store = createStore();
  const useStore = createUseStore(kit, store);

  let heavy = null;
  let heavyPromise = null;
  const loadHeavy = () => {
    if (!heavyPromise) {
      heavyPromise = import("./heavy.js").then((m) => {
        heavy = m.createHeavy(kit, store);
        return heavy;
      }).catch((e) => { heavyPromise = null; throw e; });
    }
    return heavyPromise;
  };

  // ---------- shell helpers (backend creates sessions; front end only renders sid) ----------
  const createShell = (cwd, name) => {
    return fetch(api("/shell"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: cwd || undefined, name: name || t("cmd.k325") }) })
      .then((x) => x.json()).catch(() => ({ ok: false, error: t("cmd.k336") }))
      .then((r) => {
        if (!r || !r.ok || !r.sessionId) return { ok: false, error: (r && r.error) || t("cmd.k122") };
        store.openApp("terminal", { sessionId: r.sessionId, title: r.name || name || t("cmd.k325") });
        return { ok: true, sessionId: r.sessionId };
      });
  };
  const openSession = (sessionId, title) => {
    if (!sessionId) return;
    store.openApp("terminal", { sessionId: String(sessionId), title: title || (t("cmd.k82") + String(sessionId)) });
  };
  const openCommand = (cmd, cwd) => { store.set({ detail: { cmd: String(cmd || ""), cwd: cwd || null }, detailBusy: false }); };

  // ---------- global bridge (kept for backward compatibility) ----------
  if (typeof window !== "undefined" && !window.__aitiCmd) {
    window.__aitiCmd = { openCommand, openShell: createShell, openSession };
    try { ctx?.registerExtService?.("aiti-cmd.open-session", openSession); } catch { /* old core */ }
    try { ctx?.registerExtService?.("aiti-cmd.open-shell", createShell); } catch { /* old core */ }
    try { ctx?.registerExtService?.("aiti-cmd.open-app", (app, payload) => store.openApp(String(app), payload || {})); } catch { /* old core */ }
    window.addEventListener("message", (ev) => {
      if (ev.origin !== location.origin) return;
      const m = ev.data;
      if (!m || m.source !== "aiti-ext" || m.type !== "open-shell") return;
      createShell(m.cwd, m.name).then((result) => {
        try { if (ev.source) ev.source.postMessage({ source: "aiti-cmd", type: "open-shell-result", reqId: m.reqId, ...result }, location.origin); } catch (e) { /* noop */ }
      });
    });
    window.addEventListener("aiti-cmd:open-shell", (ev) => {
      const cwd = ev.detail && typeof ev.detail.cwd === "string" ? ev.detail.cwd : undefined;
      if (cwd === undefined) return;
      try { createShell(cwd, ev.detail.name || t("cmd.k325"))?.catch?.(() => {}); } catch (e) { /* noop */ }
    });
  }

  // ---------- message paragraph recognition: command provider (msg-popover-action) ----------
  if (typeof ctx.registerTopicItem === "function") {
    ctx.registerTopicItem("msg-popover-action", {
      id: "aiti-cmd-command",
      recognize: async (text, { cwd }) => {
        const j = await fetch(api("/commands/check"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, cwd: cwd || undefined }) })
          .then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!j || !Array.isArray(j.commands) || !j.commands.length) return [];
        return j.commands.map((c) => {
          const wd = c.workdir ? `${t("cmd.k195")}${c.workdir}\n` : "";
          return {
            type: "command",
            id: c.cmd,
            match: c.cmd,
            label: c.cmd.length > 40 ? c.cmd.slice(0, 40) + "…" : c.cmd,
            danger: !!(c.danger && c.danger.length),
            unavailable: c.exists === false,
            title: wd + (c.exists === false
              ? t("cmd.k379")
              : (c.danger && c.danger.length ? `${t("cmd.k147")}${c.danger.join("/")}${t("cmd.k62")}` : t("cmd.k304"))),
            onClick: () => { store.set({ detail: { cmd: c.action || c.cmd, cwd: c.workdir || cwd || null }, detailBusy: false }); },
          };
        });
      },
    });

    ctx.registerTopicItem("inline-code-action", {
      id: "aiti-cmd-inline",
      recognize: async (text) => {
        if (!text || text.length > 200) return [];
        const j = await fetch(api("/commands/check"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) })
          .then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!j || !Array.isArray(j.commands) || !j.commands.length) return [];
        const c = j.commands[0];
        const wd = c.workdir ? `${t("cmd.k195")}${c.workdir}\n` : "";
        return [{
          type: "command",
          id: "inline:" + c.cmd,
          label: c.cmd.length > 40 ? c.cmd.slice(0, 40) + "…" : c.cmd,
          danger: !!(c.danger && c.danger.length),
          title: wd + (c.exists === false
            ? t("cmd.k379")
            : (c.danger && c.danger.length ? `${t("cmd.k147")}${c.danger.join("/")}${t("cmd.k62")}` : t("cmd.k304"))),
          onClick: () => { store.set({ detail: { cmd: c.action || c.cmd, cwd: c.workdir || null }, detailBusy: false }); },
        }];
      },
    });
  }

  // ---------- share center: commands as a fixed favourite sink ----------
  registerShareSink(ctx, kit, store);

  // ---------- lazy slot components ----------
  // Generic dialog wrapper: mounts nothing until the store says it is open, then loads heavy.
  function makeLazyDialog(appId, propName) {
    return function LazyCmdDialog() {
      const st = useStore();
      const open = appId === "detail" ? !!st.detail : !!st.open[appId];
      const [Comp, setComp] = kit.useState(null);
      kit.useEffect(() => {
        if (!open || Comp) return;
        let alive = true;
        loadHeavy().then((hv) => { if (alive) setComp(() => hv[propName]); }).catch(() => { /* chunk load failed */ });
        return () => { alive = false; };
      }, [open, Comp]);
      if (!open || !Comp) return null;
      return h(Comp);
    };
  }

  const LazyFavorites = makeLazyDialog("favorites", "FavoritesApp");
  const LazyRunning = makeLazyDialog("running", "RunningApp");
  const LazyTerminal = makeLazyDialog("terminal", "TerminalApp");
  const LazyDetail = makeLazyDialog("detail", "CommandDetailPanel");

  // Workspace terminal tab takeover: load heavy only while the tab is actually active.
  function LazyWorkspaceTerminalHost(props) {
    const active = !!(props && props.active);
    const [Comp, setComp] = kit.useState(null);
    kit.useEffect(() => {
      if (!active || Comp) return;
      let alive = true;
      loadHeavy().then((hv) => { if (alive) setComp(() => hv.WorkspaceTerminalHost); }).catch(() => { /* chunk load failed */ });
      return () => { alive = false; };
    }, [active, Comp]);
    if (!active || !Comp) return null;
    return h(Comp, props);
  }

  // ---------- slots ----------
  // toolbar ⚡ always opens the running app (D2).
  ctx.registerItems("toolbar", [{
    id: "aiti-cmd-open",
    meta: {
      label: t("cmd.app.running"),
      title: t("cmd.k41"),
      icon: { svg: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>' },
      onClick: () => store.openApp("running"),
    },
  }]);
  // command catalog: three app cards in the app center / ⌘K palette / input hints
  ctx.registerItems("commands", [
    { id: "aiti-cmd-app-favorites", render: () => null, meta: { label: t("cmd.app.favorites"), title: t("cmd.app.favorites.title"), icon: { svg: '<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>' }, onClick: () => store.openApp("favorites") } },
    { id: "aiti-cmd-app-running", render: () => null, meta: { label: t("cmd.app.running"), title: t("cmd.app.running.title"), icon: { svg: '<path d="m6 3 14 9-14 9V3z"/>' }, onClick: () => store.openApp("running") } },
    { id: "aiti-cmd-app-terminal", render: () => null, meta: { label: t("cmd.app.terminal"), title: t("cmd.app.terminal.title"), icon: { svg: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>' }, onClick: () => store.openApp("terminal") } },
  ]);
  // dialogs: three app windows + the message-recognition card (lazy heavy wrappers)
  ctx.registerItems("dialogs", [
    { id: "aiti-cmd-favorites", render: LazyFavorites },
    { id: "aiti-cmd-running", render: LazyRunning },
    { id: "aiti-cmd-terminal", render: LazyTerminal },
    { id: "aiti-cmd-detail", render: LazyDetail },
  ]);
  // workspace terminal tab takeover (terminalDock)
  ctx.registerItems("terminalDock", [{ id: "workspace-terminal", render: LazyWorkspaceTerminalHost }]);
  // composerTools: always-visible run-status entry (desktop icon row / mobile ＋ sheet bottom)
  const RunningEntry = createRunningEntry(kit, store);
  try {
    ctx.registerItems("composerTools", [{ id: "aiti-cmd-running-entry", render: RunningEntry, meta: { label: t("cmd.app.entry.label"), title: t("cmd.app.entry.title") } }]);
  } catch (e) { /* old host without the slot */ }
}
