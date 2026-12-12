/**
 * aiti-cmd-log client (plain mjs, ctx.h + ctx hooks, no build step).
 *
 * Sidebar dock panel: session picker -> command list -> full output window.
 * Data comes from the extension's own server API (/api/extensions/aiti-cmd-log),
 * which reads the pi-cmd-log store. No polling: fetches run on mount and on
 * explicit user actions (refresh / open command / load more).
 */

let h = null;
let useState = null;
let useEffect = null;
let apiUrl = null;
let tr = null;

const CSS = {
  wrap: { display: "flex", flexDirection: "column", gap: "6px", padding: "6px 8px", fontSize: "12px", minHeight: 0 },
  row: { display: "flex", alignItems: "center", gap: "6px" },
  select: { flex: 1, minWidth: 0, background: "var(--bg-input, transparent)", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: "4px", padding: "2px 4px", fontSize: "12px" },
  list: { display: "flex", flexDirection: "column", gap: "4px", overflowY: "auto", minHeight: 0 },
  item: { display: "flex", flexDirection: "column", gap: "2px", padding: "5px 6px", borderRadius: "5px", cursor: "pointer", border: "1px solid var(--border, rgba(128,128,128,0.18))" },
  cmd: { fontFamily: "var(--font-mono, monospace)", fontSize: "11.5px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  meta: { display: "flex", gap: "6px", alignItems: "center", opacity: 0.65, fontSize: "10.5px", flexWrap: "wrap" },
  badge: { borderRadius: "3px", padding: "0 3px", border: "1px solid currentColor", fontSize: "10px" },
  err: { color: "var(--red, #e5484d)" },
  ok: { color: "var(--green, #46a758)" },
  pre: { margin: 0, fontFamily: "var(--font-mono, monospace)", fontSize: "11px", whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: "320px", overflowY: "auto", background: "var(--bg-code, rgba(128,128,128,0.08))", padding: "6px", borderRadius: "5px" },
  btn: { background: "none", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: "4px", padding: "1px 6px", fontSize: "11px", cursor: "pointer" },
  dim: { opacity: 0.6 },
};

function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function getJson(path) {
  return fetch(apiUrl(path), { cache: "no-store" }).then(async (res) => {
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok === false) {
      throw new Error((body && body.error) || `HTTP ${res.status}`);
    }
    return body;
  });
}

function OutputView(props) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = (offset) => {
    setBusy(true);
    setError(null);
    const q = new URLSearchParams({ session: props.session, toolCallId: props.toolCallId, offset: String(offset || 0) });
    getJson(`/api/extensions/aiti-cmd-log/output?${q.toString()}`)
      .then((d) => setData((prev) => (prev && offset > 0 ? { ...d, content: prev.content + d.content } : d)))
      .catch((e) => setError(String((e && e.message) || e)))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    load(0);
  }, [props.session, props.toolCallId]);

  const sourceLabel = data ? (data.source === "tee" ? tr("cl.tee") : data.source === "preview" ? tr("cl.preview") : data.source) : "";
  return h(
    "div",
    { style: { ...CSS.wrap, borderTop: "1px solid var(--border, rgba(128,128,128,0.2))", marginTop: "2px" }, onClick: (e) => e.stopPropagation() },
    h(
      "div",
      { style: CSS.row },
      h("span", { style: { fontWeight: 600, flex: 1 } }, tr("cl.output")),
      data ? h("span", { style: CSS.dim }, `${sourceLabel} · ${fmtBytes(data.total)}`) : null,
      h("button", { style: CSS.btn, onClick: () => load(0) }, tr("cl.refresh")),
      h("button", { style: CSS.btn, onClick: props.onClose }, "✕"),
    ),
    error ? h("div", { style: CSS.err }, error) : null,
    data ? h("pre", { style: CSS.pre }, data.content || "") : h("div", { style: CSS.dim }, tr("cl.loading")),
    data && data.nextOffset != null
      ? h("button", { style: CSS.btn, disabled: busy, onClick: () => load(data.nextOffset) }, busy ? tr("cl.loading") : tr("cl.loadMore"))
      : null,
  );
}

function Panel() {
  const [sessions, setSessions] = useState(null);
  const [session, setSession] = useState("");
  const [commands, setCommands] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [error, setError] = useState(null);

  const loadSessions = () => {
    getJson("/api/extensions/aiti-cmd-log/sessions")
      .then((d) => {
        setSessions(d.sessions || []);
        setSession((prev) => prev || (d.sessions && d.sessions[0] && d.sessions[0].id) || "");
      })
      .catch((e) => setError(String((e && e.message) || e)));
  };

  const loadCommands = (sid) => {
    if (!sid) return;
    setCommands(null);
    getJson(`/api/extensions/aiti-cmd-log/commands?session=${encodeURIComponent(sid)}`)
      .then((d) => setCommands(d.commands || []))
      .catch((e) => setError(String((e && e.message) || e)));
  };

  useEffect(() => {
    loadSessions();
  }, []);
  useEffect(() => {
    setOpenId(null);
    loadCommands(session);
  }, [session]);

  const rows = [];
  if (sessions && sessions.length) {
    rows.push(
      h(
        "div",
        { style: CSS.row, key: "session" },
        h("span", { style: CSS.dim }, tr("cl.session")),
        h(
          "select",
          { style: CSS.select, value: session, onChange: (e) => setSession(e.target.value) },
          ...sessions.map((s) => h("option", { key: s.id, value: s.id }, `${s.id.slice(0, 8)} · ${s.commands} · ${fmtTime(s.lastTs)}`)),
        ),
        h("button", { style: CSS.btn, onClick: () => { loadSessions(); loadCommands(session); } }, tr("cl.refresh")),
      ),
    );
  }
  if (error) rows.push(h("div", { key: "err", style: CSS.err }, error));
  if (commands === null && session) rows.push(h("div", { key: "loading", style: CSS.dim }, tr("cl.loading")));
  if (commands && !commands.length) rows.push(h("div", { key: "empty", style: CSS.dim }, tr("cl.empty")));
  for (const c of commands || []) {
    const open = openId === c.toolCallId;
    rows.push(
      h(
        "div",
        { key: c.toolCallId, style: { ...CSS.item, background: open ? "var(--bg-hover, rgba(128,128,128,0.10))" : "transparent" }, onClick: () => setOpenId(open ? null : c.toolCallId) },
        h("div", { style: CSS.cmd, title: c.command }, `${c.index}. ${c.command}`),
        h(
          "div",
          { style: CSS.meta },
          h("span", { style: c.isError ? CSS.err : CSS.ok }, `exit ${c.exitCode ?? "?"}`),
          c.durationMs != null ? h("span", null, `${c.durationMs}ms`) : null,
          c.hasTee ? h("span", { style: CSS.badge }, `${tr("cl.tee")} ${fmtBytes(c.teeBytes)}`) : null,
          c.truncated ? h("span", { style: CSS.badge }, tr("cl.truncated")) : null,
          h("span", null, fmtTime(c.ts)),
        ),
        open ? h(OutputView, { key: "out", session, toolCallId: c.toolCallId, onClose: () => setOpenId(null) }) : null,
      ),
    );
  }
  return h("div", { style: CSS.wrap }, ...rows);
}

const DOCK_KEY = "aiti-cmd-log:panel";
const DOCK_ZONE = `sidebar:${DOCK_KEY}`;
const DOCK_PREF_KEY = `pi-web:ext-float:dockpref:v1:${DOCK_KEY}`;
const DOCK_COLLAPSE_KEY = `pi:sidebar-dock:collapsed:${DOCK_KEY}`;
const DOCK_DISMISS_KEY = `pi:sidebar-dock:dismissed:${DOCK_KEY}`;

/**
 * Dock identity + default presence, mirroring ext-shared's seedDockDefault /
 * declareDockZones / present without importing the package (this client is a
 * plain mjs file). aiti-float exposes its state machine on window.__piweFloat;
 * when it loads later we retry once on the install event.
 */
function ensureDock() {
  try {
    if (!localStorage.getItem(DOCK_PREF_KEY)) localStorage.setItem(DOCK_PREF_KEY, DOCK_ZONE);
    if (localStorage.getItem(DOCK_COLLAPSE_KEY) === null) localStorage.setItem(DOCK_COLLAPSE_KEY, "1");
    if (localStorage.getItem(DOCK_DISMISS_KEY)) return; // user closed it: stay closed
    const api = window.__piweFloat;
    if (api && typeof api.present === "function") {
      api.registerZones?.(DOCK_KEY, [DOCK_ZONE]);
      api.registerDefaultZone?.(DOCK_KEY, DOCK_ZONE);
      // Respect an existing placement (the user may have dragged it elsewhere).
      const current = api.presented?.(DOCK_KEY);
      if (!current || current === "closed") api.present(DOCK_KEY, `dock:${DOCK_ZONE}`, { auto: true });
    }
  } catch {
    /* dock unavailable: the registered item still waits in the dock menu */
  }
}

export default function register(ctx) {
  h = ctx.h;
  useState = ctx.useState;
  useEffect = ctx.useEffect;
  apiUrl = ctx.apiUrl;
  tr = (key, fallback) => {
    try {
      const value = ctx.t ? ctx.t(key) : key;
      return value && value !== key ? value : fallback || key;
    } catch {
      return fallback || key;
    }
  };
  const disposes = [];
  const d = ctx.registerItems("sidebarExplorerDock", [
    { id: "panel", render: Panel, meta: { title: tr("cl.dock.title", "Command log"), priority: 6, align: "top" } },
  ]);
  if (typeof d === "function") disposes.push(d);

  ensureDock();
  try {
    window.addEventListener("piwe-float-installed", ensureDock, { once: true });
    disposes.push(() => window.removeEventListener("piwe-float-installed", ensureDock));
  } catch {
    /* no window (tests) */
  }
  return () => {
    for (const dispose of disposes) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
  };
}
