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
let useRef = null;
let apiUrl = null;
let tr = null;
let ctxGetService = null;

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
  useRef = ctx.useRef;
  apiUrl = ctx.apiUrl;
  ctxGetService = (name) => {
    try { return ctx.getExtService?.(name) || null; } catch { return null; }
  };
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

  // Full-log follow window: rendered here; aiti-cmd's running rows open it through
  // this service when present (no service → their button does not exist).
  ctx.registerItems("dialogs", [{ id: "aiti-cmd-log-fulllog", render: FullLogWindowSlot }]);
  const unregisterSvc = ctx.registerExtService?.("aiti-cmd-log.openFullLog", { open: winOpen });
  if (typeof unregisterSvc === "function") disposes.push(unregisterSvc);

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

// ── full-log follow window ──────────────────────────────────────────────────────
// Rendered by THIS extension (not aiti-cmd): aiti-cmd's running rows only carry an
// open button when the service below is present. Data comes from aiti-cmd's
// full-log API; follow frames ride that command's existing cmd-{id} event-bus
// topic (pumped by aiti-cmd's output events). No polling, no auto-open.

const winState = { open: false, cmdId: null, title: null };
const winListeners = new Set();
function winNotify() {
  for (const fn of winListeners) {
    try { fn(); } catch { /* one bad listener must not break the rest */ }
  }
}
function winOpen(payload) {
  winState.open = true;
  winState.cmdId = payload && payload.cmdId ? String(payload.cmdId) : null;
  winState.title = payload && payload.title ? String(payload.title) : "";
  winNotify();
}
function winClose() {
  if (!winState.open) return;
  winState.open = false;
  winNotify();
}

const WIN_CSS = {
  mask: { position: "fixed", inset: 0, zIndex: 330, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 },
  panel: { width: "860px", maxWidth: "96vw", height: "82vh", maxHeight: "88vh", display: "flex", flexDirection: "column", borderRadius: "12px", background: "var(--bg-panel)", border: "1px solid var(--border)", color: "var(--text)", fontFamily: "inherit", boxShadow: "0 20px 60px rgba(0,0,0,0.35)", overflow: "hidden" },
  titlebar: { display: "flex", alignItems: "center", gap: 8, padding: "4px 10px", borderBottom: "1px solid var(--border)", flexShrink: 0, minHeight: 30 },
  title: { fontSize: 13, fontWeight: 700, flexShrink: 0 },
  subtitle: { fontSize: 12, color: "var(--text-muted)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono, monospace)" },
  body: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 6, padding: "6px 10px 10px", overflow: "hidden" },
  header: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flexShrink: 0, fontSize: 12 },
  dim: { opacity: 0.65 },
  ok: { color: "var(--ok, #4ade80)" },
  err: { color: "var(--danger, #f87171)" },
  btn: { background: "none", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: "4px", padding: "2px 8px", fontSize: "11px", cursor: "pointer", textDecoration: "none" },
  pre: { flex: 1, minHeight: 0, margin: 0, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", background: "var(--bg-code, rgba(128,128,128,0.08))", padding: "8px", borderRadius: "6px", fontSize: "12px", fontFamily: "var(--font-mono, monospace)" },
};

const FOLLOW_WINDOW_BYTES = 262144; // initial window: the last 256 KiB of the log
const BUFFER_CAP_BYTES = 8 * 1024 * 1024; // keep at most 8 MiB in the <pre>

/** Host-mounted dialogs slot: renders nothing until the service opens the window. */
function FullLogWindowSlot() {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    winListeners.add(fn);
    return () => { winListeners.delete(fn); };
  }, []);
  if (!winState.open || !winState.cmdId) return null;
  return h(FullLogWindow, { key: winState.cmdId, cmdId: winState.cmdId, title: winState.title });
}

/** Full-log follow window (mask + data-ext-float panel + scrolling body). */
function FullLogWindow(props) {
  return h(
    "div",
    { style: WIN_CSS.mask },
    h(
      "div",
      {
        "data-ext-float": "1",
        "data-ext-float-w": "860",
        "data-ext-float-h": "600",
        "data-ext-float-full": "1",
        style: WIN_CSS.panel,
        onClick: (e) => e.stopPropagation(),
      },
      h(
        "div",
        { style: WIN_CSS.titlebar },
        h("span", { style: WIN_CSS.title }, tr("cl.win.title", "Full log")),
        h("span", { title: props.title || props.cmdId, style: WIN_CSS.subtitle }, "$ " + (props.title || props.cmdId)),
        h("button", { onClick: winClose, "aria-label": "Close", title: tr("cl.win.close", "Close"), style: WIN_CSS.btn }, "✕"),
      ),
      h(FollowView, { cmdId: props.cmdId, title: props.title }),
    ),
  );
}

/** Scrolling tail view: initial window = last 256 KiB, then append follow frames. */
function FollowView(props) {
  const [meta, setMeta] = useState(null);
  const [ended, setEnded] = useState(false);
  const [err, setErr] = useState(null);
  const preRef = useRef(null);
  const ref = useRef({ shown: 0, head: 0, total: 0, busy: false, source: null, seq: 0 });

  const getJson = (offset, maxChars) =>
    fetch(apiUrl(`/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.cmdId)}/full-log?offset=${offset}&maxChars=${maxChars}`), { cache: "no-store" }).then(async (res) => {
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
      return body;
    });

  const appendText = (s) => {
    const pre = preRef.current;
    if (!pre || !s) return;
    const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
    pre.appendChild(document.createTextNode(s));
    let overflow = pre.textContent.length - BUFFER_CAP_BYTES;
    while (overflow > 0 && pre.firstChild) {
      const node = pre.firstChild;
      const len = node.textContent.length;
      if (len <= overflow) { pre.removeChild(node); overflow -= len; } else { node.textContent = node.textContent.slice(overflow); overflow = 0; }
    }
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  const prependText = (s) => {
    const pre = preRef.current;
    if (!pre || !s) return;
    const before = pre.scrollHeight - pre.scrollTop;
    pre.insertBefore(document.createTextNode(s), pre.firstChild);
    pre.scrollTop = pre.scrollHeight - before;
  };

  // Initial open: learn the total, then show the LAST window (tail -f starts at the end).
  const loadTail = () => {
    const st = ref.current;
    const seq = ++st.seq;
    st.busy = true;
    getJson(0, 2)
      .then((d0) => {
        if (seq !== st.seq) return;
        st.total = d0.total || 0;
        st.source = d0.source;
        setMeta({ source: d0.source, status: d0.status, command: d0.command, total: st.total });
        const start = Math.max(0, st.total - FOLLOW_WINDOW_BYTES);
        return getJson(start, FOLLOW_WINDOW_BYTES).then((d1) => {
          if (seq !== st.seq) return;
          const pre = preRef.current;
          if (pre) pre.textContent = "";
          st.shown = start + (d1.content || "").length;
          st.head = start;
          appendText(d1.content || "");
          setErr(null);
        });
      })
      .catch((e) => setErr(String((e && e.message) || e)))
      .finally(() => { st.busy = false; });
  };

  useEffect(() => {
    loadTail();
    const topic = `cmd-${props.cmdId}`;
    const sub = ctxGetService("aiti-event-bus.subscribe-topics");
    let off = null;
    if (sub) {
      const s = sub((f) => {
        const st = ref.current;
        if (f.evt === "fulllog") {
          const offset = typeof f.offset === "number" ? f.offset : st.shown;
          const data = String(f.data ?? "");
          if (offset > st.shown) { if (!st.busy) loadTail(); return; } // gap: re-tail
          if (offset + data.length <= st.shown) return;
          appendText(data.slice(Math.max(0, st.shown - offset)));
          st.shown = offset + data.length;
        } else if (f.evt === "exit") {
          setEnded(true);
          setStatusDone();
        }
      }, [topic]);
      off = () => { try { s.off(); } catch { /* already gone */ } };
    }
    return () => { if (off) off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.cmdId]);

  // Command ended: re-tail once unconditionally. Memory-source commands (no
  // pi-cmd-log) only materialize their final window server-side at exit; disk
  // sources normally caught up via follow frames, but a missed frame (or an
  // environment where the update tap is quiet) would otherwise freeze short of
  // the end — one extra GET is cheaper than being wrong.
  const setStatusDone = () => {
    const st = ref.current;
    if (st.busy) return;
    const seq = ++st.seq;
    st.busy = true;
    getJson(0, 2)
      .then((d0) => {
        if (seq !== st.seq) return;
        st.total = d0.total || 0;
        const start = Math.max(0, st.total - FOLLOW_WINDOW_BYTES);
        return getJson(start, FOLLOW_WINDOW_BYTES).then((d1) => {
          if (seq !== st.seq) return;
          const pre = preRef.current;
          if (pre) pre.textContent = "";
          st.shown = start + (d1.content || "").length;
          st.head = start;
          appendText(d1.content || "");
        });
      })
      .catch(() => {})
      .finally(() => { st.busy = false; });
  };

  const st = ref.current;
  const sourceLabel = meta
    ? meta.source === "live" ? tr("cl.full.sourceLive", "live tee capture")
      : meta.source === "index" ? tr("cl.full.sourceIndex", "on-disk archive")
        : tr("cl.full.sourceMemory", "memory rolling window")
    : "";
  return h(
    "div",
    { style: WIN_CSS.body },
    h(
      "div",
      { style: WIN_CSS.header },
      meta ? h("span", { style: WIN_CSS.dim }, sourceLabel) : null,
      meta ? h("span", { style: WIN_CSS.dim }, `${meta.total ?? 0} B`) : null,
      ended
        ? h("span", { style: { color: "var(--text-muted)" } }, tr("cl.full.ended", "command ended · follow stopped"))
        : h("span", { style: WIN_CSS.ok }, tr("cl.full.following", "following (tail -f)")),
      h("div", { style: { flex: 1 } }),
      st.head > 0
        ? h("button", { style: WIN_CSS.btn, onClick: () => {
            const s = ref.current;
            if (s.busy) return;
            s.busy = true;
            const start = Math.max(0, s.head - FOLLOW_WINDOW_BYTES);
            getJson(start, s.head - start)
              .then((d) => { prependText(d.content || ""); s.head = start; })
              .catch((e) => setErr(String((e && e.message) || e)))
              .finally(() => { s.busy = false; });
          } }, tr("cl.full.moreEarlier", "Load earlier"))
        : null,
      meta && meta.status === "running" && !ended ? null : null,
      h("a", { href: apiUrl(`/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.cmdId)}/full-log/download`), download: "", title: tr("cl.full.download", "Download the full log"), style: WIN_CSS.btn }, "⤓"),
    ),
    err ? h("div", { style: WIN_CSS.err }, err === "unknown pi-command" || /unknown pi-command/.test(err) ? tr("cl.full.apiMissing", "aiti-cmd does not know this command (not installed, or outside its retention)") : err) : null,
    h("pre", { ref: preRef, style: WIN_CSS.pre }),
  );
}
