/**
 * aiti-model-gateway client — token / aliases / config / usage management panel.
 *
 * Zero-build vanilla bundle (aiti-ui-env same pattern): host injects h/useState/useEffect/
 * t/apiUrl into register(ctx); no bundler, no imports.
 *
 * Entry points:
 *   toolbar button  → toggles the floating panel (dialogs slot)
 *   dialogs         → floating panel; root carries data-ext-float="1" so aiti-float takes
 *                     over drag/resize/position persistence (🤖/🔧 auto-injected by host)
 *   rightFileDock   → the same panel body embedded in the dock face (shared panelOpen store)
 *
 * Auth planes are split: admin/* routes (everything the panel calls) trust the host-layer
 * auth (pi-web proxy/tunnel login + isApiRequestAllowed gate) — no gateway token involved.
 * Gateway tokens gate only the v1 data surface for external agents; the panel issues and
 * revokes them but never consumes one itself. No polling: data loads on open and after
 * each action; manual refresh button provided.
 */

let panelOpen = false;
const listeners = new Set();
function setPanelOpen(v) { panelOpen = v; for (const l of listeners) l(); }

const API_BASE = "/api/extensions/aiti-model-gateway";

// ── theme tokens (host CSS variables; ui-env verified set) ──
const C = {
  panel: "var(--bg-panel, #1a1a22)",
  panel2: "var(--bg-hover, rgba(128,128,128,0.08))",
  border: "var(--border)",
  text: "var(--text)",
  muted: "var(--text-muted)",
  dim: "var(--text-dim)",
  accent: "var(--accent)",
  ok: "var(--ok, #22c55e)",
  bad: "var(--danger, #ef4444)",
  warn: "var(--warn, #f59e0b)",
  mono: "var(--font-mono, monospace)",
};

const ICONS = {
  key: ["M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"],
  refresh: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  plus: ["M12 5v14", "M5 12h14"],
  trash: ["M3 6h18", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2", "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"],
};

export default function register(ctx) {
  const { h, useState, useEffect, t, apiUrl } = ctx;

  // ── basePath-aware URL helper (dev deploys under /dev; apiUrl is already prefixed) ──
  function pathPrefix() {
    try {
      // apiUrl may be relative ("/dev/api/…") — resolve against location.origin first.
      // Probe with an /api/ path: apiUrl() prepends only the basePath, so the match
      // below can extract "<basePath>" ("/dev" on the dev instance, "" at root).
      const u = new URL(apiUrl("/api/probe"), typeof location !== "undefined" ? location.origin : "http://localhost");
      const m = u.pathname.match(/^(.*\/)api\//);
      return m ? m[1].replace(/\/$/, "") : "";
    } catch { return ""; }
  }

  const api = (path, init) => {
    // Admin plane: no gateway token — the host-layer login is the gate.
    return fetch(apiUrl(API_BASE + path), { cache: "no-store", ...init, headers: { "content-type": "application/json", ...(init?.headers || {}) } });
  };
  const jget = async (path) => {
    const r = await api(path);
    const d = await r.json().catch(() => ({}));
    return { status: r.status, data: d };
  };
  const jsend = async (path, body, method) => {
    const r = await api(path, { method: method || "POST", body: JSON.stringify(body ?? {}) });
    const d = await r.json().catch(() => ({}));
    return { status: r.status, data: d };
  };

  // ── icons (lucide-style strokes, host-consistent) ──
  const Ic = (size, paths) => h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, paths.filter(Boolean).map((d, i) => h("path", { key: i, d })));

  // module-store subscription: any component can read/toggle panel visibility;
  // toolbar (outside React state) flips it via setPanelOpen, listeners re-render.
  function usePanelOpen() {
    const [open, setOpen] = useState(panelOpen);
    useEffect(() => {
      const l = () => setOpen(panelOpen);
      listeners.add(l);
      return () => listeners.delete(l);
    }, []);
    return open;
  }

  const chip = (fg, bg) => ({ fontSize: 10, color: fg, background: bg || "rgba(128,128,128,0.14)", borderRadius: 999, padding: "2px 8px", whiteSpace: "nowrap" });
  const card = (extra) => ({ background: C.panel2, border: "1px solid " + C.border, borderRadius: 10, padding: "10px 12px", ...(extra || {}) });
  const secTitle = () => ({ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, marginBottom: 8, color: C.text });
  const accentBar = (color) => ({ width: 3, height: 12, borderRadius: 2, background: color, display: "inline-block" });
  const btn = (extra) => ({ display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 10px", borderRadius: 8, border: "1px solid " + C.border, background: "transparent", color: C.text, cursor: "pointer", fontSize: 11.5, ...(extra || {}) });
  const fmtTime = (ms) => { if (!ms) return "—"; return new Date(ms).toLocaleString(); };
  const inputStyle = { background: "rgba(0,0,0,0.25)", border: "1px solid " + C.border, borderRadius: 8, padding: "7px 10px", color: C.text, fontSize: 12, fontFamily: C.mono };

  // ── two-step confirm: first click arms, second click executes, 3s disarms ──
  function ConfirmButton(props) {
    const [armed, setArmed] = useState(false);
    useEffect(() => {
      if (!armed) return;
      const timer = setTimeout(() => setArmed(false), 3000);
      return () => clearTimeout(timer);
    }, [armed]);
    return h("button", {
      onClick: () => { if (armed) { setArmed(false); props.onConfirm(); } else setArmed(true); },
      title: props.title,
      style: btn({
        color: armed ? "#fff" : C.muted,
        background: armed ? C.bad : "transparent",
        borderColor: armed ? C.bad : C.border,
        ...(props.style || {}),
      }),
    }, armed ? (props.confirmLabel || t("gw.arms.confirm")) : props.label);
  }

  // ── one-time plaintext reveal right after creation ──
  function TokenReveal(props) {
    const [copied, setCopied] = useState(false);
    return h("div", { style: card({ borderColor: C.warn, marginBottom: 10 }) },
      h("div", { style: { fontSize: 12, fontWeight: 700, color: C.warn, marginBottom: 6 } }, t("gw.reveal.title")),
      h("div", { style: { fontSize: 11, color: C.dim, marginBottom: 8, lineHeight: 1.5 } }, t("gw.reveal.body")),
      h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
        h("code", { style: { flex: 1, fontFamily: C.mono, fontSize: 12, background: "rgba(0,0,0,0.3)", border: "1px solid " + C.border, borderRadius: 8, padding: "7px 10px", wordBreak: "break-all", userSelect: "all" } }, props.token),
        h("button", {
          onClick: () => {
            try { navigator.clipboard.writeText(props.token).catch(() => {}); } catch { /* clipboard unavailable */ }
            setCopied(true); setTimeout(() => setCopied(false), 1500);
          },
          style: btn(),
        }, copied ? t("gw.copied") : t("gw.copy")),
        h("button", { onClick: props.onClose, style: btn() }, t("gw.close")),
      ),
    );
  }

  // ── auth strip: only the open-mode banner (informational; admin calls need no token) ──
  function AuthStrip(props) {
    if (props.mode !== "open") return null;
    return h("div", { style: card({ borderColor: C.warn, marginBottom: 10 }) },
      h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
        h("span", { style: chip(C.warn, "rgba(245,158,11,0.14)") }, t("gw.state.open")),
        h("span", { style: { fontSize: 11, color: C.dim, flex: 1, minWidth: 160 } }, t("gw.auth.openHint")),
        h("button", {
          onClick: async () => {
            props.onBusy();
            const r = await jsend("/admin/tokens", { name: "first-token" });
            if (r.status === 200 && r.data.token) {
              props.onCreated(r.data.token);
              await props.onRefresh();
            } else props.onError(r.data?.error?.message || ("HTTP " + r.status));
          },
          style: btn({ borderColor: C.warn, color: C.warn }),
        }, Ic(12, ICONS.key), t("gw.auth.createFirst")),
      ));
  }

  // ── tokens tab ──
  function TokensTab(props) {
    const tokens = props.tokens || [];
    const [name, setName] = useState("");
    const [subject, setSubject] = useState("external");
    const create = async () => {
      const trimmed = name.trim();
      if (!trimmed) return;
      props.onBusy();
      const r = await jsend("/admin/tokens", { name: trimmed, subject });
      if (r.status === 200 && r.data.token) {
        props.onCreated(r.data.token);
        setName("");
        await props.onRefresh();
      } else {
        props.onError(r.data?.error?.message || ("HTTP " + r.status));
        props.onBusyDone();
      }
    };
    const revoke = async (id) => {
      props.onBusy();
      const r = await jsend("/admin/tokens/" + encodeURIComponent(id), {}, "DELETE");
      if (r.status !== 200) props.onError(r.data?.error?.message || ("HTTP " + r.status));
      await props.onRefresh();
    };
    return h("div", {},
      h("div", { style: card({ marginBottom: 10 }) },
        h("div", { style: secTitle() }, h("span", { style: accentBar("#818cf8") }), t("gw.tokens.create")),
        h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
          h("input", {
            value: name,
            onChange: (e) => setName(e.target.value),
            onKeyDown: (e) => { if (e.key === "Enter") void create(); },
            placeholder: t("gw.tokens.namePlaceholder"),
            style: { ...inputStyle, flex: 1, minWidth: 140 },
          }),
          h("select", {
            value: subject, onChange: (e) => setSubject(e.target.value),
            title: t("gw.tokens.subjectTitle"),
            style: { ...inputStyle, flex: "0 0 auto" },
          },
            h("option", { value: "external" }, t("gw.tokens.subjectExternal")),
            h("option", { value: "agent" }, t("gw.tokens.subjectAgent")),
          ),
          h("button", { onClick: () => void create(), disabled: !name.trim(), style: btn({ opacity: name.trim() ? 1 : 0.5 }) }, Ic(12, ICONS.plus), t("gw.tokens.create")),
        ),
        h("div", { style: { fontSize: 10.5, color: C.dim, marginTop: 6 } }, t("gw.tokens.subjectHint")),
      ),
      props.reveal ? h(TokenReveal, { token: props.reveal, onClose: () => props.onDismissReveal() }) : null,
      tokens.length === 0
        ? h("div", { style: { fontSize: 11.5, color: C.dim, padding: "8px 2px" } }, t("gw.tokens.empty"))
        : h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: 11.5 } },
            h("thead", {}, h("tr", {}, ["gw.tokens.colName", "gw.tokens.colToken", "gw.tokens.colSubject", "gw.tokens.colCreated", "gw.tokens.colLastUsed", "gw.tokens.colState", ""].map((k, i) =>
              h("th", { key: i, style: { textAlign: "left", padding: "4px 8px", color: C.dim, fontWeight: 600, borderBottom: "1px solid " + C.border } }, t(k))))),
            h("tbody", {}, tokens.map((row) => h("tr", { key: row.id, style: { borderBottom: "1px solid " + C.border, opacity: row.revokedAt ? 0.45 : 1 } },
              h("td", { style: { padding: "6px 8px" } }, row.name),
              h("td", { style: { padding: "6px 8px", fontFamily: C.mono, fontSize: 10.5 } }, row.prefix + "…"),
              h("td", { style: { padding: "6px 8px" } }, h("span", { style: chip(row.subject === "agent" ? "#a5b4fc" : C.dim) }, row.subject === "agent" ? t("gw.tokens.subjectAgent") : t("gw.tokens.subjectExternal"))),
              h("td", { style: { padding: "6px 8px", color: C.dim } }, fmtTime(row.createdAt)),
              h("td", { style: { padding: "6px 8px", color: C.dim } }, fmtTime(row.lastUsedAt)),
              h("td", { style: { padding: "6px 8px" } }, row.revokedAt
                ? h("span", { style: chip(C.bad) }, t("gw.tokens.revoked"))
                : h("span", { style: chip(C.ok) }, t("gw.tokens.active"))),
              h("td", { style: { padding: "6px 8px", textAlign: "right" } }, row.revokedAt ? null
                : h(ConfirmButton, {
                    label: Ic(12, ICONS.trash),
                    confirmLabel: t("gw.tokens.confirmRevoke"),
                    title: t("gw.tokens.revokeTitle"),
                    onConfirm: () => void revoke(row.id),
                    style: { padding: "4px 7px" },
                  })),
            )))),
    );
  }

  // ── aliases tab ──
  function AliasesTab(props) {
    const aliases = props.aliases || {};
    const [aliasName, setAliasName] = useState("");
    const [aliasTarget, setAliasTarget] = useState("");
    const save = async () => {
      const a = aliasName.trim();
      const target = aliasTarget.trim();
      if (!a) return;
      props.onBusy();
      const next = { ...aliases };
      if (target) next[a] = target; else delete next[a];
      const r = await jsend("/admin/config", { aliases: next });
      if (r.status !== 200) props.onError(r.data?.error?.message || ("HTTP " + r.status));
      setAliasName(""); setAliasTarget("");
      await props.onRefresh();
    };
    return h("div", {},
      h("div", { style: card({ marginBottom: 10 }) },
        h("div", { style: secTitle() }, h("span", { style: accentBar("#34d399") }), t("gw.aliases.add")),
        h("div", { style: { display: "flex", gap: 8, marginBottom: 6, flexWrap: "wrap" } },
          h("input", { value: aliasName, onChange: (e) => setAliasName(e.target.value), placeholder: t("gw.aliases.namePlaceholder"), style: { ...inputStyle, flex: 1, minWidth: 140 } }),
          h("input", { value: aliasTarget, onChange: (e) => setAliasTarget(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") void save(); }, placeholder: t("gw.aliases.targetPlaceholder"), style: { ...inputStyle, flex: 1.6, minWidth: 200 } }),
          h("button", { onClick: () => void save(), disabled: !aliasName.trim(), style: btn({ opacity: aliasName.trim() ? 1 : 0.5 }) }, Ic(12, ICONS.plus), t("gw.aliases.save")),
        ),
        h("div", { style: { fontSize: 10.5, color: C.dim } }, t("gw.aliases.hint")),
      ),
      Object.keys(aliases).length === 0
        ? h("div", { style: { fontSize: 11.5, color: C.dim, padding: "8px 2px" } }, t("gw.aliases.empty"))
        : h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: 11.5 } },
            h("tbody", {}, Object.entries(aliases).map(([k, v]) => h("tr", { key: k, style: { borderBottom: "1px solid " + C.border } },
              h("td", { style: { padding: "6px 8px", fontFamily: C.mono, fontWeight: 600 } }, k),
              h("td", { style: { padding: "6px 8px", color: C.dim, fontFamily: C.mono, fontSize: 10.5 } }, "→ " + v),
              h("td", { style: { padding: "6px 8px", textAlign: "right" } },
                h(ConfirmButton, {
                  label: Ic(12, ICONS.trash),
                  confirmLabel: t("gw.aliases.confirmRemove"),
                  onConfirm: async () => {
                    props.onBusy();
                    const next = { ...aliases };
                    delete next[k];
                    const r = await jsend("/admin/config", { aliases: next });
                    if (r.status !== 200) props.onError(r.data?.error?.message || ("HTTP " + r.status));
                    await props.onRefresh();
                  },
                  style: { padding: "4px 7px" },
                })),
            )))),
    );
  }

  // ── usage tab (admin/usage → aiti-ai-usage queryGateway: {byToken, byDay}) ──
  function UsageTab(props) {
    const usage = props.usage;
    const rows = usage?.byToken || [];
    const sum = (key) => rows.reduce((acc, r) => acc + (Number(r[key]) || 0), 0);
    const subjectChip = (subject) => subject === "agent"
      ? h("span", { style: chip("#a5b4fc", "rgba(99,102,241,0.14)") }, t("gw.tokens.subjectAgent"))
      : h("span", { style: chip(C.ok, "rgba(34,197,94,0.14)") }, t("gw.tokens.subjectExternal"));
    if (!usage || (rows.length === 0 && usage.source === "aiti-ai-usage")) {
      return h("div", { style: { fontSize: 11.5, color: C.dim, padding: "8px 2px" } }, t("gw.usage.noCalls"));
    }
    if (rows.length === 0 && usage.source === "jsonl-fallback") {
      const tail = usage.byToken || [];
      return h("div", { style: { fontSize: 11.5, color: C.dim, padding: "8px 2px" } },
        t("gw.usage.fallback"), " (", tail.length, ")");
    }
    return h("div", {},
      h("div", { style: card({ marginBottom: 10, display: "flex", gap: 18, flexWrap: "wrap" }) },
        ["gw.usage.calls", "gw.usage.in", "gw.usage.out", "gw.usage.total"].map((k, i) =>
          h("div", { key: i, style: { minWidth: 0 } },
            h("div", { style: { fontSize: 10, color: C.dim } }, t(k)),
            h("div", { style: { fontSize: 16, fontWeight: 700, fontFamily: C.mono } }, String(sum(k.split(".").pop() === "total" ? "totalTokens" : k.split(".").pop()))))),
      ),
      h("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: 11.5 } },
        h("thead", {}, h("tr", {}, ["gw.usage.colToken", "gw.tokens.colSubject", "gw.usage.in", "gw.usage.out", "gw.usage.total", "gw.usage.calls"].map((k, i) =>
          h("th", { key: i, style: { textAlign: "left", padding: "4px 8px", color: C.dim, fontWeight: 600, borderBottom: "1px solid " + C.border } }, t(k))))),
        h("tbody", {}, rows.map((row, i) => h("tr", { key: i, style: { borderBottom: "1px solid " + C.border } },
          h("td", { style: { padding: "6px 8px", fontFamily: C.mono, fontSize: 10.5 } }, row.token),
          h("td", { style: { padding: "6px 8px" } }, subjectChip(row.subject)),
          h("td", { style: { padding: "6px 8px", fontFamily: C.mono } }, String(row.input ?? 0)),
          h("td", { style: { padding: "6px 8px", fontFamily: C.mono } }, String(row.output ?? 0)),
          h("td", { style: { padding: "6px 8px", fontFamily: C.mono } }, String(row.totalTokens ?? 0)),
          h("td", { style: { padding: "6px 8px", fontFamily: C.mono } }, String(row.calls ?? 0)))))),
    );
  }

  // ── overview tab (status + config + wiring hint) ──
  function OverviewTab(props) {
    const health = props.health || {};
    const cfg = (props.config || {}).config || {};
    const aliasCount = Object.keys(cfg.aliases || {}).length;
    const statusChip = health.auth === "open"
      ? h("span", { style: chip(C.warn, "rgba(245,158,11,0.14)") }, t("gw.state.open"))
      : h("span", { style: chip(C.ok, "rgba(34,197,94,0.14)") }, t("gw.state.token") + " · " + (health.auth || ""));
    const row = (k, v) => h("div", { key: k, style: { display: "flex", justifyContent: "space-between", gap: 10, padding: "3px 0", fontSize: 11.5 } },
      h("span", { style: { color: C.dim } }, t(k)), h("span", { style: { fontFamily: C.mono, textAlign: "right", wordBreak: "break-all" } }, String(v)));
    const prefix = pathPrefix();
    const example = (typeof location !== "undefined" ? location.origin : "") + prefix + API_BASE + "/v1";
    return h("div", {},
      h("div", { style: card({ marginBottom: 10 }) },
        h("div", { style: secTitle() }, h("span", { style: accentBar("#818cf8") }), t("gw.state.title"), statusChip),
        h("div", {},
          row("gw.state.tokens", health.tokens ?? 0),
          row("gw.state.models", health.models ?? "—"),
          row("gw.state.image", health.imageGeneration ? t("gw.yes") : t("gw.no")),
          row("gw.state.maxConcurrency", cfg.maxConcurrency || 8),
          row("gw.state.timeoutMs", cfg.timeoutMs || 300000),
          row("gw.state.aliases", aliasCount),
          row("gw.state.requireToken", cfg.requireToken === true ? t("gw.yes") : t("gw.state.auto")),
        ),
      ),
      h("div", { style: card({ marginBottom: 10 }) },
        h("div", { style: secTitle() }, h("span", { style: accentBar(C.warn) }), t("gw.state.baseUrl")),
        h("code", { style: { display: "block", fontFamily: C.mono, fontSize: 10.5, color: C.dim, wordBreak: "break-all", userSelect: "all" } }, example),
        h("div", { style: { fontSize: 10.5, color: C.dim, marginTop: 6, lineHeight: 1.5 } }, t("gw.state.baseUrlHint")),
      ),
    );
  }

  // ── shared panel body: auth strip + tabs (used by both the float and the dock face) ──
  function PanelBody() {
    const [tab, setTab] = useState("overview");
    const [health, setHealth] = useState(null);
    const [config, setConfig] = useState(null);
    const [tokens, setTokens] = useState(null);
    const [usage, setUsage] = useState(null);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");
    const [reveal, setReveal] = useState("");

    const loadAll = async () => {
      setBusy(true); setErr("");
      try {
        const results = await Promise.all([jget("/health"), jget("/admin/config"), jget("/admin/tokens"), jget("/admin/usage")]);
        setHealth(results[0].data);
        setConfig(results[1].data);
        setTokens(results[2].status === 200 ? (results[2].data.data || []) : []);
        setUsage(results[3].data);
      } catch (e) {
        setErr(String((e && e.message) || e));
      }
      setBusy(false);
    };

    useEffect(() => { void loadAll(); /* once per mount; manual refresh + post-action reloads */ }, []);

    const mode = health?.auth || "?";

    const tabs = [
      ["overview", t("gw.tab.overview")],
      ["tokens", t("gw.tab.tokens")],
      ["aliases", t("gw.tab.aliases")],
      ["usage", t("gw.tab.usage")],
    ];

    const refresh = async () => { await loadAll(); };

    return h("div", { style: { display: "flex", flexDirection: "column", minHeight: 0, height: "100%" } },
      h(AuthStrip, {
          mode,
          onBusy: () => setBusy(true),
          onError: setErr,
          onRefresh: loadAll,
          onCreated: (tk) => setReveal(tk),
        }),
      busy ? h("div", { style: { fontSize: 10.5, color: C.dim, marginBottom: 6 } }, t("gw.loading")) : null,
      err ? h("div", { style: { fontSize: 10.5, color: C.bad, marginBottom: 6, wordBreak: "break-all" } }, err) : null,
      h("div", { style: { flex: 1, minHeight: 0 } },
        h("div", { style: { display: "flex", gap: 6, marginBottom: 12, flexWrap: "wrap" } },
          tabs.map(([id, label]) => h("button", {
            key: id, onClick: () => setTab(id),
            style: btn({
              background: tab === id ? "rgba(99,102,241,0.16)" : "transparent",
              borderColor: tab === id ? "#818cf8" : C.border,
              color: tab === id ? "#c7d2fe" : C.muted,
              fontWeight: tab === id ? 700 : 400,
            }),
          }, label)),
        ),
        tab === "overview" ? h(OverviewTab, { health, config }) : null,
        tab === "tokens" ? h(TokensTab, {
          tokens,
          reveal,
          onBusy: () => setBusy(true),
          onBusyDone: () => setBusy(false),
          onError: setErr,
          onRefresh: loadAll,
          onCreated: (tk) => setReveal(tk),
          onDismissReveal: () => setReveal(""),
        }) : null,
        tab === "aliases" ? h(AliasesTab, {
          aliases: config?.config?.aliases || {},
          onBusy: () => setBusy(true),
          onError: setErr,
          onRefresh: loadAll,
        }) : null,
        tab === "usage" ? h(UsageTab, { usage }) : null,
      ),
    );
  }

  // ── floating panel (dialogs slot; aiti-float managed via data-ext-float) ──
  // Float contract (docs/aiti-web-ext-float-dialogs.md): the attribute goes on the PANEL
  // (inner) node, never on the backdrop — the enhancer takes over the marked node's box and
  // treats its first child (our header) as the drag handle. Marking the backdrop instead made
  // the inner fixed-height panel (min(620px, 88vh), flex-shrink:0 as "handle") overflow the
  // taken-over box symmetrically (justify-content:center) once a shorter height was persisted:
  // the header — with ✕/⛶ and the drag handle — was clipped out of view → panel unrecoverable
  // on mobile. data-ext-float-full="1" additionally gives small screens (≤640px) a real
  // fullscreen layout instead of a 404px-wide floating window.
  function Panel() {
    const open = usePanelOpen();
    if (!open) return null;
    return h("div", {
      onClick: (e) => { if (e.target === e.currentTarget) setPanelOpen(false); },
      style: { position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" },
    },
      h("div", {
        "data-ext-float": "1",
        "data-ext-float-w": 900,
        "data-ext-float-h": 620,
        "data-ext-float-full": "1",
        onClick: (e) => e.stopPropagation(),
        style: { width: 900, maxWidth: "calc(100vw - 16px)", height: "min(620px, 88vh)", background: C.panel, border: "1px solid " + C.border, borderRadius: 12, display: "flex", flexDirection: "column", boxShadow: "0 8px 32px rgba(0,0,0,0.2)", overflow: "hidden", fontSize: 12.5, color: C.text },
      },
        // header: first child = drag handle (aiti-float); 🤖/🔧 injected by the host render layer
        h("div", { style: { display: "flex", alignItems: "center", gap: 10, padding: "11px 16px", borderBottom: "1px solid " + C.border, flexShrink: 0 } },
          h("span", { style: { fontSize: 14, fontWeight: 700, display: "flex", alignItems: "center", gap: 7 } }, Ic(15, ICONS.key), t("gw.title")),
          h("span", { style: { flex: 1 } }),
          h("button", { onClick: () => setPanelOpen(false), title: t("gw.close"), style: btn({ padding: "4px 8px" }) }, Ic(13, ICONS.x)),
        ),
        h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 18px 20px" } },
          h(PanelBody),
        ),
      ),
    );
  }

  // ── dock face (rightFileDock): panel body embedded in the dock ──
  function DockFace() {
    return h("div", { style: { height: "100%", minHeight: 0, display: "flex", flexDirection: "column", fontSize: 12.5, color: C.text } },
      h("div", { style: { padding: "8px 10px", borderBottom: "1px solid " + C.border, display: "flex", alignItems: "center", gap: 8, flexShrink: 0 } },
        h("span", { style: { fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 } }, Ic(13, ICONS.key), t("gw.title")),
        h("span", { style: { flex: 1 } }),
        h("button", { onClick: () => setPanelOpen(true), style: btn({ fontSize: 10.5 }) }, t("gw.dock.openFloat")),
      ),
      h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: "10px 12px" } },
        h(PanelBody),
      ),
    );
  }

  ctx.registerItems("dialogs", [{ id: "gw-dialog", render: Panel }]);
  // Dock label mirrors the toolbar label: the app center dedupes cards by (extId,label), so a
  // different label here splits the same entry into two cards (and flips the input hint's label
  // once the lazy client materializes).
  ctx.registerItems("rightFileDock", [{ id: "gw-dock", render: DockFace, meta: { title: "i18n:gw.toolbar" } }]);
  // Lazy-loading v2 two-stage entry: declarative meta, no render — the host renders the static
  // button from the manifest declaration and forwards the click to this meta.onClick after
  // materialization. A render-only item (the previous shape) left the forwarder with nothing to
  // call: the first click materialized the extension and was then dropped (dead first click).
  ctx.registerItems("toolbar", [{
    id: "gw-toolbar",
    meta: {
      label: "i18n:gw.toolbar",
      title: "i18n:gw.toolbarTitle",
      icon: "icons/key-round.svg",
      onClick: () => setPanelOpen(true),
    },
  }]);
}
