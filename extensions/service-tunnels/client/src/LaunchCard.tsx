/**
 * LaunchCard — 升级助手前置浮窗。
 *
 * 助手端口与普通服务端口等价，因此暴露能力直接复用 `AuthExposeSection`（同一份代码：
 * 方案 / 模式 / 隧道 / 认证 / Base Path / 注入 / provider 参数）。本组件只负责三件事：
 *   · 助手身份与端口（来自 aiti-updater /last-launch）
 *   · 把 AuthExposeSection 嵌进来（port = 助手端口，excludeModes = proxy/both ——
 *     proxy 与宿主一体，而助手存在的意义正是宿主要停的那一刻）
 *   · ✕ 关闭 = 停掉本次助手（/stop），浮窗随之消失
 */
import { useCallback, useEffect, useState } from "react";
import { apiUrl, extSvc } from "./host-shim";
import { AuthExposeSection } from "./tabs/PortsTab";
import type { ExposeInfo } from "./dialog/types";

const ST_API = "/api/extensions/service-tunnels";
const UPD_API = "/api/extensions/aiti-updater";

interface Caps { portIdentity?: boolean; exposeModes?: string[]; libVersion?: string }
interface Expose { port?: number; url?: string; mode?: string; auth?: string; name?: string }

export function LaunchCard({ t, onClose }: {
  t: (k: string, p?: Record<string, string | number>) => string;
  onClose: () => void;
}) {
  const [port, setPort] = useState<number | null>(null);
  const [exposes, setExposes] = useState<Expose[]>([]);
  const [injectSources, setInjectSources] = useState<Array<{ id: string; label: string; description?: string }>>([]);
  const [caps, setCaps] = useState<Caps | null>(null);
  const [basePath, setBasePath] = useState<string | undefined>(undefined);
  const [logs, setLogs] = useState<string[] | null>(null);
  /** Candidate addresses of THIS launch. `ok === null` = still probing from this browser. */
  const [addrs, setAddrs] = useState<Array<{ url: string; ok: boolean | null }>>([]);
  /** Plan of the running assistant (upgrade / restart-service / ...) — drives the title. */
  const [plan, setPlan] = useState<string>("upgrade");
  /** Access token for the assistant port (?tk=), taken from the candidate addresses.
   *  Exposed tunnel URLs have to carry it too, or opening them lands on the invalid page. */
  const [urlToken, setUrlToken] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [upd, st] = await Promise.all([
        fetch(apiUrl(`${UPD_API}/last-launch`), { cache: "no-store" }).then((r) => r.json()).catch(() => null),
        fetch(apiUrl(`${ST_API}/status`), { cache: "no-store" }).then((r) => r.json()).catch(() => null),
      ]);
      const p = Number(upd?.port) || null;
      setPort(p);
      setPlan(String(upd?.plan || "upgrade"));
      // injectSources lives at the TOP level of /status (not under self); self carries basePath.
      const inject = (st?.injectSources ?? []) as Array<{ id: string; label: string; description?: string }>;
      const selfState = (st?.self ?? {}) as { basePath?: string };
      setInjectSources(inject);
      setBasePath(selfState.basePath);
      setCaps((st?.capabilities ?? null) as Caps | null);
      setExposes(p ? ((st?.exposes ?? []) as Expose[]).filter((e) => e.port === p) : []);
    } catch (e) {
      setErr(String((e as Error)?.message ?? e).slice(0, 120));
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // Addresses first: if one of them opens from where the operator sits, there is nothing left
  // to configure — expose is the fallback for when none of them does.
  useEffect(() => {
    let alive = true;
    (async () => {
      const j = await fetch(apiUrl(`${UPD_API}/assistant-urls`), { cache: "no-store" })
        .then((r) => r.json()).catch(() => null);
      const list = ((j?.urls ?? []) as Array<{ url: string }>).filter((u) => u?.url);
      if (!alive) return;
      // Every candidate carries ?tk=; reuse it for exposed addresses of this port.
      for (const u of list) {
        try {
          const q = new URL(u.url).searchParams.get("tk");
          if (q) { setUrlToken(q); break; }
        } catch { /* malformed candidate */ }
      }
      setAddrs(list.map((u) => ({ url: u.url, ok: null })));
      const probed = await Promise.all(list.map(async (u) => {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 2500);
          await fetch(u.url, { mode: "no-cors", cache: "no-store", signal: ctrl.signal });
          clearTimeout(timer);
          return true;
        } catch { return false; }
      }));
      if (!alive) return;
      setAddrs(list.map((u, i) => ({ url: u.url, ok: probed[i] })));
    })();
    return () => { alive = false; };
  }, []);

  /** Close FIRST, then stop in the background: /stop talks to the assistant (and may fall back
   *  to a daemon RPC), so awaiting it before closing made the button look dead whenever that
   *  call was slow or stuck. */
  const closeAndStop = () => {
    onClose();
    const opts = { signal: AbortSignal.timeout(15000) };
    void Promise.allSettled([
      fetch(apiUrl(`${UPD_API}/stop`), { method: "POST", ...opts }),
      fetch(apiUrl(`${ST_API}/status`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "tunnel-stop-all" }),
        ...opts,
      }),
    ]);
  };

  const loadLogs = async () => {
    try {
      const j = await fetch(apiUrl(`${UPD_API}/bootlog?tail=80`), { cache: "no-store" }).then((r) => r.json());
      setLogs(Array.isArray(j?.lines) ? j.lines : []);
    } catch { setLogs([]); }
  };

  const titleKey = plan === "restart-service" ? "up.launch.titleRestart"
    : plan === "stop-service" ? "up.launch.titleStop"
    : plan === "unregister-service" ? "up.launch.titleUnregister"
    : plan === "register-service" ? "up.launch.titleRegister"
    : "up.launch.title";
  return (
    <div
      data-ext-float="1"
      data-launch-card="1"
      data-ext-float-w="720"
      data-ext-float-h="620"
      style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden", boxShadow: "0 10px 40px rgba(0,0,0,.28)" }}
    >
      <div data-ext-float-drag style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", cursor: "move" }}>
        <b style={{ fontSize: 13 }}>{t(titleKey)}</b>
        <span style={{ fontSize: 11, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>{port ? `:${port}` : "…"}</span>
        <span style={{ flex: 1 }} />
        <button onClick={() => void loadLogs()} style={{ padding: "3px 10px", fontSize: 11, background: "transparent", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", color: "var(--text)" }}>{t("up.launch.log")}</button>
        <button onClick={closeAndStop} title={t("up.launch.closeHint")} style={{ padding: "3px 10px", fontSize: 11, background: "transparent", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", color: "var(--danger, #f87171)" }}>{t("up.launch.close")}</button>
        <button onClick={onClose} title={t("up.launch.dismissHint")} aria-label={t("up.launch.dismiss")} style={{ padding: "3px 9px", fontSize: 11, background: "transparent", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", color: "var(--text-muted)" }}>✕</button>
      </div>

      <div style={{ flex: "1 1 auto", overflow: "auto", padding: "10px 12px" }}>
        {err ? <div style={{ color: "var(--danger, #f87171)", fontSize: 12, marginBottom: 8 }}>{err}</div> : null}

        {/* Direct entry points, probed from THIS browser. Reachable first — expose only matters
            when every one of them is blocked from here. */}
        {addrs.length ? (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 6 }}>{t("up.launch.addresses")}</div>
            {[...addrs].sort((a, b) => Number(b.ok === true) - Number(a.ok === true)).map((a) => (
              a.ok === null ? (
                <div key={a.url} style={{ fontSize: 11.5, color: "var(--text-dim)", fontFamily: "var(--font-mono)", margin: "3px 0", overflow: "hidden", textOverflow: "ellipsis" }}>… {a.url}</div>
              ) : a.ok ? (
                <div key={a.url} style={{ margin: "4px 0" }}>
                  <a href={a.url} target="_blank" rel="noopener" style={{ fontFamily: "var(--font-mono)", fontSize: 13, fontWeight: 600, color: "var(--ok)", wordBreak: "break-all" }}>▶ {a.url}</a>
                  <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 6 }}>{t("up.launch.reachable")}</span>
                </div>
              ) : (
                <div key={a.url} style={{ fontSize: 11.5, color: "var(--text-dim)", fontFamily: "var(--font-mono)", margin: "3px 0", textDecoration: "line-through", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {a.url}<span style={{ textDecoration: "none", marginLeft: 6 }}>{t("up.launch.unreachable")}</span>
                </div>
              )
            ))}
            {addrs.every((a) => a.ok === false) ? (
              <div style={{ fontSize: 11.5, color: "var(--warn, #b45309)", marginTop: 6 }}>{t("up.launch.noneReachable")}</div>
            ) : null}
          </div>
        ) : null}
        {port ? (
          <AuthExposeSection
            port={port}
            t={t}
            urlToken={urlToken}
            openInNewTab={(u: string) => { try { window.open(u, "_blank", "noopener"); } catch { /* ignore */ } }}
            exposes={exposes as ExposeInfo[]} // (subset: the card only reads port/url/mode/name/auth)
            onStopExpose={async (name: string) => {
              await fetch(apiUrl(`${ST_API}/status`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "tunnel-stop", name }) }).catch(() => {});
              await refresh();
            }}
            serviceBasePath={basePath}
            onSetBasePath={() => { /* handled by the ports panel */ }}
            injectSources={injectSources}
            caps={caps ? { exposeModes: caps.exposeModes ?? [] } : null} // (project the fields AuthExposeSection reads)
            excludeModes={["proxy"]}
            onChanged={() => void refresh()}
            onGoManageUsers={() => { const open = extSvc<(tab?: string) => void>("service-tunnels.open-dialog"); if (typeof open === "function") open("users"); }}
          />
        ) : (
          <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("up.launch.noPort")}</div>
        )}

        {logs ? (
          <pre style={{ marginTop: 10, maxHeight: 220, overflow: "auto", fontFamily: "var(--font-mono)", fontSize: 10.5, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6, padding: "8px 10px", whiteSpace: "pre-wrap", color: "var(--text-dim)" }}>
            {logs.length ? logs.join("\n") : t("up.launch.noLog")}
          </pre>
        ) : null}
      </div>
    </div>
  );
}
