/**
 * aiti-cmd client · FullLogView — independent floating window that follows one
 * agent bash command's on-disk full output like `tail -f`.
 *
 * Data: GET /pi-commands/{id}/full-log (windowed) + evt:'fulllog' frames on the
 * command's EXISTING event-bus topic cmd-{id}, pumped by the server's output
 * events; the exit frame on that same topic stops the follow (no watcher, no
 * new topic, no polling). Download = the whole log as an attachment.
 */
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { TERM_THEME, TERM_FONT, btnStyle } from "../kit.js";

export function createFullLogApp(kit, store, deps) {
  const { CmdWindow, useStore } = deps;
  const FullLogView = createFullLogView(kit);
  return function FullLogApp() {
    const st = useStore();
    if (!st.open.fulllog) return null;
    const { cmdId, title } = st.fulllog;
    if (!cmdId) return null;
    return kit.h(CmdWindow, { app: "fulllog", subtitle: title || cmdId }, kit.h(FullLogView, { cmdId, title }));
  };
}

export function createFullLogView(kit) {
  const { h, t, api, useRef, useState, useEffect } = kit;

  return function FullLogView({ cmdId, title }) {
    const termMount = useRef(null);
    const termRef = useRef(null);
    const shownRef = useRef(0);
    const [meta, setMeta] = useState(null);
    const [status, setStatus] = useState("loading");
    const [ended, setEnded] = useState(false);
    const [more, setMore] = useState(null);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState(null);

    useEffect(() => {
      if (!termMount.current) return;
      const term = new Terminal({ fontFamily: TERM_FONT, fontSize: 13, scrollback: 50000, convertEol: true, rendererType: "dom", cursorBlink: false, disableStdin: true, theme: TERM_THEME });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(termMount.current);
      termRef.current = term;
      try { fit.fit(); } catch {}

      let disposed = false;
      let off = null;
      let busy = false;
      const topic = `cmd-${cmdId}`;
      const write = (s) => { if (!disposed && s) { try { term.write(s); term.scrollToBottom(); } catch {} } };

      const load = (offset) => {
        busy = true;
        setBusy(true);
        fetch(api(`/pi-commands/${cmdId}/full-log?offset=${offset || 0}`))
          .then((r) => r.json())
          .then((d) => {
            if (!d.ok) throw new Error(d.error || `HTTP ${d.status || ""}`);
            setMeta(d);
            setStatus(d.status);
            setMore(d.nextOffset);
            if (!offset) {
              try { term.reset(); } catch {}
              shownRef.current = 0;
            }
            write(d.content);
            shownRef.current = Math.max(shownRef.current, d.offset + d.content.length);
          })
          .catch((e) => setErr(String((e && e.message) || e)))
          .finally(() => { busy = false; setBusy(false); });
      };

      // Subscribe to the command's existing stream before the initial pull: follow
      // frames carry absolute offsets, so anything overlapping the REST window is
      // trimmed by shownRef; a gap (frame past what we have) triggers one re-pull.
      const sub = kit.ctx?.getExtService?.("aiti-event-bus.subscribe-topics");
      if (sub) {
        const s = sub((f) => {
          if (f.evt === "fulllog") {
            const offset = typeof f.offset === "number" ? f.offset : shownRef.current;
            const data = String(f.data ?? "");
            if (offset > shownRef.current) { if (!busy) load(shownRef.current); return; }
            if (offset + data.length <= shownRef.current) return;
            const skip = Math.max(0, shownRef.current - offset);
            write(data.slice(skip));
            shownRef.current = offset + data.length;
          } else if (f.evt === "exit") {
            setEnded(true);
            setStatus("done");
            // Memory-source commands (no pi-cmd-log plugin) never had disk frames:
            // their final rolling window only exists server-side, so pull it once now.
            // Disk paths lose nothing here (the last output event already pumped it).
            if (!busy) load(0);
          }
        }, [topic]);
        kit.aliveAdd?.(topic);
        off = () => { try { s.off(); } catch {} kit.aliveDel?.(topic); };
      }
      load(0);
      return () => {
        disposed = true;
        off?.();
        try { term.dispose(); } catch {}
      };
    }, [cmdId]);

    const sourceLabel = meta
      ? meta.source === "live" || meta.source === "index"
        ? meta.source === "live" ? t("cmd.full.sourceLive") : t("cmd.full.sourceIndex")
        : t("cmd.full.sourceMemory")
      : "";
    const header = h(
      "div",
      { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flexShrink: 0, fontSize: 12 } },
      h("span", { style: { fontWeight: 700, fontFamily: "var(--font-mono)" } }, `$ ${meta?.command || title || cmdId}`),
      sourceLabel ? h("span", { style: { opacity: 0.7 } }, sourceLabel) : null,
      meta ? h("span", { style: { opacity: 0.7 } }, `${meta.total ?? 0} B`) : null,
      !ended && status === "running"
        ? h("span", { style: { color: "var(--ok, #4ade80)" } }, "● " + t("cmd.full.following"))
        : ended ? h("span", { style: { color: "var(--text-muted)" } }, "■ " + t("cmd.full.ended")) : null,
      h("div", { style: { flex: 1 } }),
      more != null
        ? h("button", { style: { ...btnStyle, padding: "2px 8px" }, disabled: busy, onClick: () => { const offset = more; setMore(null); fetch(api(`/pi-commands/${cmdId}/full-log?offset=${offset}`)).then((r) => r.json()).then((d) => { if (!d.ok) throw new Error(d.error); termRef.current?.write(d.content); termRef.current?.scrollToBottom(); setMore(d.nextOffset); }).catch((e) => setErr(String(e.message || e))); } }, busy ? "…" : t("cmd.full.more"))
        : null,
      h("a", { href: api(`/pi-commands/${cmdId}/full-log/download`), download: "", title: t("cmd.full.download"), style: { ...btnStyle, padding: "2px 8px", textDecoration: "none" } }, "⤓"),
    );

    return h(
      "div",
      { style: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 6 } },
      header,
      err ? h("div", { style: { color: "var(--danger, #f87171)", fontSize: 12 } }, err) : null,
      h("div", { ref: termMount, style: { flex: 1, minHeight: 0, overflow: "hidden", borderRadius: 6, border: "1px solid var(--border)", padding: 4 } }),
    );
  };
}
