/**
 * Qoder context-window editor for the session-info panel and the model-selector
 * footer.
 *
 * Bound to the selected session's Qoder agent + current model: reads the model
 * catalog windows through the extension API, saves the per-model preference to
 * the Qoder CLI settings.json, then restarts an idle live Qoder process through
 * the host's hosting API so the change is effective immediately.
 */

let h = null;
let useState = null;
let useEffect = null;
let apiUrlFn = null;
let tFn = null;

function tr(key, fallback) {
  if (typeof tFn !== "function") return fallback;
  const value = tFn(key);
  return typeof value === "string" && value && value !== key ? value : fallback;
}

export function formatWindow(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "";
  if (n >= 1e6) return (n % 1e6 ? (n / 1e6).toFixed(1) : String(n / 1e6)) + "M";
  if (n >= 1000) return (n % 1000 ? (n / 1000).toFixed(1) : String(n / 1000)) + "K";
  return String(n);
}

export function hostingNeedsRestart(info) {
  return Boolean(info && info.alive && info.running === false
    && (info.mode === "subprocess" || info.mode === "subprocess-detached")
    && info.switchSupported !== false);
}

export function isQoderBackend(sessionId, backendType) {
  const sid = typeof sessionId === "string" ? sessionId : "";
  if (/^(?:qoder|qodercn):/i.test(sid)) return true;
  const backend = typeof backendType === "string" ? backendType.trim().toLowerCase() : "";
  return backend === "qoder" || backend === "qodercn" || backend === "qoder-cn"
    || backend.endsWith("/qoder") || backend.endsWith("/qoder-cn");
}

export function windowOptions(view, defaultLabel = "默认", maxLabel = "最大") {
  const choices = view && Array.isArray(view.choices) ? view.choices : [];
  const max = choices.length ? choices[choices.length - 1] : null;
  return [
    { tokens: null, label: defaultLabel },
    ...choices.map((n) => ({
      tokens: n,
      label: n === max ? `${formatWindow(n)} · ${maxLabel}` : formatWindow(n),
    })),
  ];
}

function api(path) {
  return typeof apiUrlFn === "function" ? apiUrlFn(path) : path;
}

function looksLikeQoder(props) {
  const sid = typeof props.sessionId === "string" ? props.sessionId : "";
  if (/^(?:qoder|qodercn):/i.test(sid)) return true;
  const agent = typeof props.agent === "string" ? props.agent.toLowerCase() : "";
  if (agent === "qoder" || agent === "qodercn" || agent === "qoder-cn"
    || agent === "aiti-qoder-agent/qoder" || agent === "aiti-qoder-agent/qoder-cn"
    || agent.endsWith("/qoder") || agent.endsWith("/qoder-cn")) return true;
  const provider = typeof props.currentProviderId === "string" ? props.currentProviderId.toLowerCase() : "";
  return provider === "qoder" || provider === "qoder-cn";
}

async function restartLiveSession(sessionId) {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/hosting`;
  try {
    const res = await fetch(api(base), { headers: { Accept: "application/json" } });
    if (!res.ok) return "saved";
    const info = await res.json().catch(() => null);
    if (!info || !info.alive) return "saved";
    if (info.running) return "running";
    if (!hostingNeedsRestart(info)) return "saved";
    const switched = await fetch(api(base), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: info.mode }),
    });
    if (switched.ok) return "applied";
    const failure = await switched.json().catch(() => null);
    if (switched.status === 409 && failure && failure.code === "session_running") return "running";
    return "restartFailed";
  } catch {
    return "restartFailed";
  }
}

function outcomeNotice(outcome) {
  if (outcome === "applied") return { kind: "ok", text: tr("qoderContextWindow.applied", "已生效") };
  if (outcome === "running") return { kind: "warn", text: tr("qoderContextWindow.deferredRunning", "已保存；停止当前回合后重启会话生效") };
  if (outcome === "restartFailed") return { kind: "warn", text: tr("qoderContextWindow.savedRestartLater", "已保存；重启会话后生效") };
  return { kind: "ok", text: tr("qoderContextWindow.saved", "已保存，下次启动生效") };
}

function QoderContextWindowPanel(props) {
  const sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
  const agent = typeof props.agent === "string" ? props.agent : "";
  const modelId = typeof props.currentModelId === "string" ? props.currentModelId : "";
  const providerId = typeof props.currentProviderId === "string" ? props.currentProviderId : "";
  const [view, setView] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState(null);
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    setNotice(null);
    if (!sessionId) {
      setView(null);
      setLoading(false);
      return () => {};
    }
    setLoading(true);
    const query = new URLSearchParams({ sessionId });
    if (agent) query.set("agent", agent);
    if (modelId) query.set("modelId", modelId);
    if (providerId) query.set("providerId", providerId);
    (async () => {
      try {
        const res = await fetch(api(`/api/extensions/aiti-qoder-agent/context-window?${query.toString()}`), {
          signal: controller ? controller.signal : undefined,
        });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !data || data.ok !== true) {
          setView(null);
          if (!data || data.code !== "not_qoder") {
            setNotice({ kind: "error", text: `${tr("qoderContextWindow.loadFailed", "读取上下文窗口失败")}：${(data && data.error) || `HTTP ${res.status}`}` });
          }
          return;
        }
        setView(data);
      } catch (e) {
        if (cancelled || (e && e.name === "AbortError")) return;
        setView(null);
        setNotice({ kind: "error", text: `${tr("qoderContextWindow.loadFailed", "读取上下文窗口失败")}：${(e && e.message) || String(e)}` });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (controller) controller.abort();
    };
  }, [sessionId, agent, modelId, providerId]);

  const current = view && view.sessionId === sessionId ? view : null;

  const choose = async (tokens) => {
    if (!current || busyKey !== null || loading) return;
    if (tokens === (current.configured ?? null)) return;
    const key = tokens === null ? "default" : String(tokens);
    setBusyKey(key);
    setNotice(null);
    try {
      const res = await fetch(api("/api/extensions/aiti-qoder-agent/context-window"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          agent: agent || null,
          modelId: modelId || null,
          providerId: providerId || null,
          tokens,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true) {
        setNotice({ kind: "error", text: `${tr("qoderContextWindow.saveFailed", "保存失败")}：${(data && data.error) || `HTTP ${res.status}`}` });
        return;
      }
      const nextView = { ...data };
      delete nextView.changed;
      setView(nextView);
      let outcome = "unchanged";
      if (data.changed) {
        setNotice({ kind: "info", text: tr("qoderContextWindow.applying", "正在应用…") });
        outcome = await restartLiveSession(sessionId);
      }
      if (outcome !== "unchanged") setNotice(outcomeNotice(outcome));
    } catch (e) {
      setNotice({ kind: "error", text: `${tr("qoderContextWindow.saveFailed", "保存失败")}：${(e && e.message) || String(e)}` });
    } finally {
      setBusyKey(null);
    }
  };

  if (!current) {
    if (!notice || notice.kind !== "error" || !looksLikeQoder(props)) return null;
    return h("section", {
      "data-qoder-context-window": "",
      style: { borderTop: "1px solid var(--border)", marginTop: 14, paddingTop: 12 },
    }, h("div", { style: { fontSize: 11, color: "var(--danger, #ef4444)" } }, notice.text));
  }

  const choices = Array.isArray(current.choices) ? current.choices : [];
  const active = current.configured ?? null;
  const disabled = busyKey !== null || loading || !current.model;
  const meta = [current.agent && current.agent.label, current.model && (current.model.label || current.model.id)]
    .filter(Boolean)
    .join(" · ");
  const options = windowOptions(current, tr("qoderContextWindow.default", "默认"), tr("qoderContextWindow.max", "最大"));

  return h("section", {
    "data-qoder-context-window": "",
    style: {
      borderTop: "1px solid var(--border)",
      marginTop: 14,
      paddingTop: 12,
      display: "flex",
      flexDirection: "column",
      gap: 8,
    },
  },
    h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
      h("span", { style: { fontSize: 12, fontWeight: 600, color: "var(--text)" } }, tr("qoderContextWindow.title", "上下文窗口")),
    ),
    h("div", { style: { fontSize: 11, color: "var(--text-dim)", lineHeight: 1.4 } },
      meta || tr("qoderContextWindow.modelUnknown", "当前模型未知"),
    ),
    h("div", { role: "group", style: { display: "flex", flexWrap: "wrap", gap: 6 } },
      options.map((option) => {
        const selected = option.tokens === active;
        const isDisabled = disabled || selected;
        return h("button", {
          key: option.tokens === null ? "default" : String(option.tokens),
          type: "button",
          "aria-pressed": selected,
          disabled: isDisabled,
          onClick: () => void choose(option.tokens),
          style: {
            padding: "3px 10px",
            minWidth: 44,
            borderRadius: 6,
            border: selected ? "1px solid var(--accent, #2563eb)" : "1px solid var(--border)",
            background: selected ? "color-mix(in srgb, var(--accent, #2563eb) 14%, transparent)" : "transparent",
            color: selected ? "var(--accent, #2563eb)" : "var(--text)",
            fontSize: 11,
            fontWeight: selected ? 600 : 500,
            lineHeight: 1.5,
            cursor: isDisabled ? "default" : "pointer",
            opacity: isDisabled && !selected ? 0.5 : 1,
            whiteSpace: "nowrap",
          },
        }, option.label);
      }),
    ),
    current.model && choices.length === 0
      ? h("div", { style: { fontSize: 11, color: "var(--text-dim)" } }, tr("qoderContextWindow.catalogUnavailable", "模型窗口列表不可用"))
      : null,
    notice
      ? h("div", {
          style: {
            fontSize: 11,
            color: notice.kind === "error"
              ? "var(--danger, #ef4444)"
              : notice.kind === "warn"
                ? "var(--warn, #d97706)"
                : notice.kind === "info"
                  ? "var(--text-dim)"
                  : "var(--ok, #16a34a)",
          },
        }, notice.text)
      : null,
  );
}

function findSelectedOption(props) {
  const model = props.model;
  if (!model || !Array.isArray(props.options)) return null;
  return props.options.find((o) => o && o.provider === model.provider && o.modelId === model.modelId) ?? null;
}

function QoderContextWindowFooter(props) {
  const sessionId = typeof props.sessionId === "string"
    ? props.sessionId
    : (props.currentSession && typeof props.currentSession.id === "string" ? props.currentSession.id : "");
  const backendType = typeof props.backendType === "string" ? props.backendType : "";
  const selected = findSelectedOption(props);
  const targetKey = `${sessionId}|${backendType}|${selected ? selected.provider : ""}|${selected ? selected.modelId : ""}`;
  const isQoder = Boolean(selected && selected.provider === "qoder" && isQoderBackend(sessionId, backendType));
  const [loaded, setLoaded] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState(null);
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    setNotice(null);
    if (!isQoder || !selected) {
      setLoaded(null);
      setLoading(false);
      return () => {};
    }
    setLoading(true);
    const query = new URLSearchParams({ modelId: selected.modelId, providerId: selected.provider });
    if (sessionId) query.set("sessionId", sessionId);
    if (backendType) query.set("agent", backendType);
    (async () => {
      try {
        const res = await fetch(api(`/api/extensions/aiti-qoder-agent/context-window?${query.toString()}`), {
          signal: controller ? controller.signal : undefined,
        });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !data || data.ok !== true) {
          setLoaded(null);
          if (!data || data.code !== "not_qoder") {
            setNotice({ kind: "error", text: `${tr("qoderContextWindow.loadFailed", "读取上下文窗口失败")}：${(data && data.error) || `HTTP ${res.status}`}` });
          }
          return;
        }
        setLoaded({ key: targetKey, data });
      } catch (e) {
        if (cancelled || (e && e.name === "AbortError")) return;
        setLoaded(null);
        setNotice({ kind: "error", text: `${tr("qoderContextWindow.loadFailed", "读取上下文窗口失败")}：${(e && e.message) || String(e)}` });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (controller) controller.abort();
    };
  }, [isQoder, sessionId, backendType, selected ? selected.provider : "", selected ? selected.modelId : "", targetKey]);

  if (!isQoder) return null;

  const current = loaded && loaded.key === targetKey ? loaded.data : null;

  const reloadCatalog = () => {
    if (typeof props.reloadModels !== "function") return;
    try {
      const maybe = props.reloadModels();
      if (maybe && typeof maybe.catch === "function") maybe.catch(() => {});
    } catch {
      // reload is best-effort; the saved preference is already on disk
    }
  };

  const choose = async (tokens) => {
    if (!current || !selected || busyKey !== null || loading) return;
    if (tokens === (current.configured ?? null)) return;
    const key = tokens === null ? "default" : String(tokens);
    setBusyKey(key);
    setNotice(null);
    try {
      const res = await fetch(api("/api/extensions/aiti-qoder-agent/context-window"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: sessionId || null,
          agent: backendType || null,
          modelId: selected.modelId,
          providerId: selected.provider,
          tokens,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true) {
        setNotice({ kind: "error", text: `${tr("qoderContextWindow.saveFailed", "保存失败")}：${(data && data.error) || `HTTP ${res.status}`}` });
        return;
      }
      const nextView = { ...data };
      delete nextView.changed;
      setLoaded({ key: targetKey, data: nextView });
      if (data.changed) {
        reloadCatalog();
        setNotice({ kind: "info", text: tr("qoderContextWindow.applying", "正在应用…") });
        const outcome = sessionId ? await restartLiveSession(sessionId) : "saved";
        setNotice(outcomeNotice(outcome));
      }
    } catch (e) {
      setNotice({ kind: "error", text: `${tr("qoderContextWindow.saveFailed", "保存失败")}：${(e && e.message) || String(e)}` });
    } finally {
      setBusyKey(null);
    }
  };

  if (!current) {
    if (!notice || notice.kind !== "error") return null;
    return h("div", {
      "data-qoder-context-window-footer": "",
      style: { padding: "8px 12px", borderTop: "1px solid var(--border)", fontSize: 11, color: "var(--danger, #ef4444)" },
    }, notice.text);
  }

  const choices = Array.isArray(current.choices) ? current.choices : [];
  const active = current.configured ?? null;
  const disabled = busyKey !== null || loading || !current.model;
  const options = windowOptions(
    current,
    tr("qoderContextWindow.auto", "自动"),
    tr("qoderContextWindow.max", "最大"),
  );

  return h("div", {
    "data-qoder-context-window-footer": "",
    style: {
      flexShrink: 0,
      borderTop: "1px solid var(--border)",
      padding: "8px 12px",
      display: "flex",
      flexDirection: "column",
      gap: 6,
    },
  },
    h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
      h("span", { style: { fontSize: 11, fontWeight: 600, color: "var(--text-muted)" } }, tr("qoderContextWindow.footerTitle", "Qoder 上下文窗口")),
    ),
    h("div", { role: "group", style: { display: "flex", flexWrap: "wrap", gap: 5 } },
      options.map((option) => {
        const selectedOption = option.tokens === active;
        const isDisabled = disabled || selectedOption;
        return h("button", {
          key: option.tokens === null ? "default" : String(option.tokens),
          type: "button",
          "aria-pressed": selectedOption,
          disabled: isDisabled,
          onClick: () => void choose(option.tokens),
          style: {
            padding: "2px 8px",
            minWidth: 38,
            borderRadius: 5,
            border: selectedOption ? "1px solid var(--accent, #2563eb)" : "1px solid var(--border)",
            background: selectedOption ? "color-mix(in srgb, var(--accent, #2563eb) 14%, transparent)" : "transparent",
            color: selectedOption ? "var(--accent, #2563eb)" : "var(--text)",
            fontSize: 11,
            fontWeight: selectedOption ? 600 : 500,
            lineHeight: 1.5,
            cursor: isDisabled ? "default" : "pointer",
            opacity: isDisabled && !selectedOption ? 0.5 : 1,
            whiteSpace: "nowrap",
          },
        }, option.label);
      }),
    ),
    !current.model || (choices.length === 0 && !selected)
      ? h("div", { style: { fontSize: 11, color: "var(--text-dim)" } }, tr("qoderContextWindow.modelUnknown", "当前模型未知"))
      : null,
    notice
      ? h("div", {
          style: {
            fontSize: 11,
            color: notice.kind === "error"
              ? "var(--danger, #ef4444)"
              : notice.kind === "warn"
                ? "var(--warn, #d97706)"
                : notice.kind === "info"
                  ? "var(--text-dim)"
                  : "var(--ok, #16a34a)",
          },
        }, notice.text)
      : null,
  );
}

export default function register(ctx) {
  h = ctx.h;
  useState = ctx.useState;
  useEffect = ctx.useEffect;
  apiUrlFn = ctx.apiUrl;
  tFn = ctx.t;
  ctx.registerItems("sessionInfoPanel", [{ id: "context-window", render: QoderContextWindowPanel }]);
  ctx.registerItems("modelSelectorFooter", [{ id: "context-window", render: QoderContextWindowFooter }]);
}
