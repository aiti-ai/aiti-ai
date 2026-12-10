/**
 * aiti-cmd client · SessionInfoView — metadata card for the pi session behind an agent command.
 *
 * Agent bash rows only carry a session id; this view resolves the rest on demand through the
 * host's lightweight endpoints (no session transcript is read):
 *   GET  /api/sessions/<id>/meta  → SessionInfo (name / firstMessage / cwd / agent / branch /
 *                                    messageCount / created / modified / projectRoot / lastRun)
 *   POST /api/sessions/stats      → usage summary for the active branch (model / thinking /
 *                                    tokens / cost / toolCalls) — session ids in the body
 * Both cover disk sessions as well as RPC / attach / handle (bridged) sessions server-side, so
 * external agent ids resolve too. Opened by the 🤖 chip's ⓘ button; the chip itself opens the
 * session in the host (pi-web.session.open). No polling: one fetch per mount and per manual
 * refresh (the card marks the running command's session, whose usage keeps moving).
 */
import { btnStyle, smallStyle } from "../kit.js";

/** Compact token formatting: 1234 → 1.2k, 1234567 → 1.2M. */
function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1_000_000) return (v / 1000).toFixed(v < 10_000 ? 1 : 0) + "k";
  return (v / 1_000_000).toFixed(1) + "M";
}

/** Local date/time, minute precision (session lists show the same shape). */
function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function createSessionInfoView(kit) {
  const { h, t, apiUrl, useState, useEffect, Ic, ICONS } = kit;

  return function SessionInfoView({ sessionId, cwd, onBack, onOpen }) {
    const [meta, setMeta] = useState(null);
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(true);
    const [copied, setCopied] = useState(false);
    // reload tick: the card is opened while the command may still be running, so the user can
    // re-pull usage/meta on demand (same single-shot fetches, no polling)
    const [tick, setTick] = useState(0);

    useEffect(() => {
      let dead = false;
      setLoading(true);
      setMeta(null);
      setStats(null);
      const metaP = fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/meta`), { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (!dead) setMeta((d && d.session) || null); })
        .catch(() => {});
      const statsP = fetch(apiUrl("/api/sessions/stats"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: [sessionId] }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (!dead) setStats((d && d.stats && d.stats[sessionId]) || null); })
        .catch(() => {});
      Promise.allSettled([metaP, statsP]).then(() => { if (!dead) setLoading(false); });
      return () => { dead = true; };
    }, [sessionId, tick]);

    useEffect(() => {
      if (!copied) return;
      const id = setTimeout(() => setCopied(false), 1500);
      return () => clearTimeout(id);
    }, [copied]);

    const openSession = () => {
      // the host embedder (running app) owns the open-then-close sequence; standalone fallback
      // only applies when this view is mounted without it
      if (typeof onOpen === "function") { onOpen(sessionId); return; }
      try { kit.ctx?.getExtService?.("pi-web.session")?.open?.(sessionId); } catch { /* old host */ }
    };
    const copyId = () => {
      try {
        const p = navigator.clipboard?.writeText?.(sessionId);
        if (p && typeof p.then === "function") { p.then(() => setCopied(true)).catch(() => {}); return; }
        setCopied(true);
      } catch { /* no clipboard */ }
    };

    const title = (meta && (meta.name || meta.firstMessage)) || (loading ? t("cmd.sess.loading") : t("cmd.sess.untitled"));
    const model = stats && stats.model ? `${stats.model.provider}/${stats.model.modelId}` : null;
    const tokens = stats && stats.tokens ? stats.tokens : null;
    const agentLabel = (meta && meta.agent) || "pi";

    const field = (key, label, value, opts = {}) => h("div", { key, style: { display: "flex", gap: 8, alignItems: "baseline", minWidth: 0 } },
      h("span", { style: { ...smallStyle, flexShrink: 0, width: 118, whiteSpace: "nowrap", color: "var(--text-muted)" } }, label),
      h(opts.mono ? "code" : "span", { style: { fontSize: 13, color: opts.warn ? "var(--danger, #ef4444)" : "var(--text)", minWidth: 0, overflowWrap: "anywhere", fontFamily: opts.mono ? "var(--font-mono)" : undefined } }, value),
    );

    const card = h("div", { style: { flex: 1, minHeight: 0, overflow: "auto", display: "flex", flexDirection: "column", gap: 8, padding: "2px 2px 8px" } },
      // title + location summary
      h("div", { style: { display: "flex", flexDirection: "column", gap: 3, padding: "8px 10px", borderRadius: 8, background: "var(--bg-hover)", border: "1px solid var(--border)" } },
        h("div", { style: { fontSize: 14, fontWeight: 700, overflowWrap: "anywhere" } }, title),
        h("div", { style: { ...smallStyle, display: "flex", flexWrap: "wrap", gap: 8 } },
          h("span", { title: t("cmd.sess.agent") }, "🤖 " + agentLabel),
          meta && meta.branch ? h("span", { title: t("cmd.sess.branch") }, "⑂ " + meta.branch) : null,
          meta && meta.messageCount !== undefined ? h("span", { title: t("cmd.sess.messages") }, "✉ " + meta.messageCount) : null,
          meta && meta.modified ? h("span", { title: t("cmd.sess.modified") }, "🕒 " + fmtTime(meta.modified)) : null,
        ),
      ),
      // identity + paths
      field("id", t("cmd.sess.id"), sessionId, { mono: true }),
      field("cwd", t("cmd.sess.cwd"), (meta && meta.cwd) || cwd || "—", { mono: true }),
      meta && meta.projectRoot && meta.projectRoot !== meta.cwd ? field("project", t("cmd.sess.project"), meta.projectRoot, { mono: true }) : null,
      meta && meta.created ? field("created", t("cmd.sess.created"), fmtTime(meta.created)) : null,
      // usage (stats endpoint; absent for unreadable / unindexed sessions)
      model ? field("model", t("cmd.sess.model"), model, { mono: true }) : null,
      stats && stats.thinkingLevel ? field("thinking", t("cmd.sess.thinking"), String(stats.thinkingLevel)) : null,
      tokens ? field("tokens", t("cmd.sess.tokens"), `${fmtTokens(tokens.total)} (in ${fmtTokens(tokens.input)} · out ${fmtTokens(tokens.output)}${tokens.cacheRead ? " · cache " + fmtTokens(tokens.cacheRead) : ""})`) : null,
      stats && stats.cost !== undefined ? field("cost", t("cmd.sess.cost"), "$" + Number(stats.cost).toFixed(4)) : null,
      stats && stats.toolCalls !== undefined ? field("tools", t("cmd.sess.tools"), String(stats.toolCalls)) : null,
      meta && meta.lastRun ? field("lastRun", t("cmd.sess.lastRun"), String(meta.lastRun.status || meta.lastRun.error || "—"), { warn: ["failed", "interrupted", "aborted"].includes(String(meta.lastRun.status)) }) : null,
      // unresolved metadata: say so instead of showing an empty card
      !loading && !meta ? h("div", { style: { ...smallStyle, color: "var(--warn, #f59e0b)", padding: "2px 4px" } }, t("cmd.sess.unavailable")) : null,
    );

    return h("div", { style: { display: "flex", flexDirection: "column", gap: 6, flex: 1, minHeight: 0 } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", flexShrink: 0 } },
        h("button", { onClick: onBack, title: t("cmd.sess.back"), style: { ...btnStyle, padding: "2px 10px", height: 22, fontSize: 12 } }, t("cmd.sess.back")),
        h("span", { style: { fontSize: 13, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 5, color: "var(--text-muted)" } }, Ic(13, ICONS.bot), t("cmd.sess.info")),
        h("div", { style: { flex: 1 } }),
        h("button", { onClick: openSession, title: t("cmd.sess.openHint"), style: { ...btnStyle, padding: "2px 10px", height: 22, fontSize: 12, color: "var(--accent)", borderColor: "var(--accent)" } }, t("cmd.sess.open")),
        h("button", { onClick: copyId, title: sessionId, style: { ...btnStyle, padding: "2px 10px", height: 22, fontSize: 12 } }, copied ? "✓ " + t("cmd.sess.copied") : t("cmd.sess.copyId")),
        h("button", { onClick: () => setTick((n) => n + 1), title: t("cmd.k55"), "aria-label": t("cmd.k55"), style: { ...btnStyle, padding: "2px 8px", height: 22 } }, "↻"),
      ),
      card,
    );
  };
}
