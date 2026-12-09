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
  const [err, setErr] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [upd, st] = await Promise.all([
        fetch(apiUrl(`${UPD_API}/last-launch`), { cache: "no-store" }).then((r) => r.json()).catch(() => null),
        fetch(apiUrl(`${ST_API}/status`), { cache: "no-store" }).then((r) => r.json()).catch(() => null),
      ]);
      const p = Number(upd?.port) || null;
      setPort(p);
      const d = (st?.self ?? {}) as { injectSources?: Array<{ id: string; label: string; description?: string }>; basePath?: string };
      setInjectSources(d.injectSources ?? []);
      setBasePath(d.basePath);
      setCaps((st?.capabilities ?? null) as Caps | null);
      setExposes(p ? ((st?.exposes ?? []) as Expose[]).filter((e) => e.port === p) : []);
    } catch (e) {
      setErr(String((e as Error)?.message ?? e).slice(0, 120));
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const stopAssistant = async () => {
    try { await fetch(apiUrl(`${UPD_API}/stop`), { method: "POST" }); } catch { /* best effort */ }
    try { await fetch(apiUrl(`${ST_API}/status`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "tunnel-stop-all" }) }); } catch { /* ignore */ }
    onClose();
  };

  const loadLogs = async () => {
    try {
      const j = await fetch(apiUrl(`${UPD_API}/bootlog?tail=80`), { cache: "no-store" }).then((r) => r.json());
      setLogs(Array.isArray(j?.lines) ? j.lines : []);
    } catch { setLogs([]); }
  };

  return (
    <div
      data-ext-float="1"
      data-ext-float-w="720"
      data-ext-float-h="620"
      style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden", boxShadow: "0 10px 40px rgba(0,0,0,.28)" }}
    >
      <div data-ext-float-drag style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", cursor: "move" }}>
        <b style={{ fontSize: 13 }}>{t("up.launch.title")}</b>
        <span style={{ fontSize: 11, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>{port ? `:${port}` : "…"}</span>
        <span style={{ flex: 1 }} />
        <button onClick={() => void loadLogs()} style={{ padding: "3px 10px", fontSize: 11, background: "transparent", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", color: "var(--text)" }}>{t("up.launch.log")}</button>
        <button onClick={() => void stopAssistant()} title={t("up.launch.closeHint")} style={{ padding: "3px 10px", fontSize: 11, background: "transparent", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", color: "var(--danger, #f87171)" }}>{t("up.launch.close")}</button>
      </div>

      <div style={{ flex: "1 1 auto", overflow: "auto", padding: "10px 12px" }}>
        {err ? <div style={{ color: "var(--danger, #f87171)", fontSize: 12, marginBottom: 8 }}>{err}</div> : null}
        {port ? (
          <AuthExposeSection
            port={port}
            t={t}
            openInNewTab={(u: string) => { try { window.open(u, "_blank", "noopener"); } catch { /* ignore */ } }}
            exposes={exposes}
            onStopExpose={async (name: string) => {
              await fetch(apiUrl(`${ST_API}/status`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "tunnel-stop", name }) }).catch(() => {});
              await refresh();
            }}
            serviceBasePath={basePath}
            onSetBasePath={() => { /* handled by the ports panel */ }}
            injectSources={injectSources}
            caps={caps}
            excludeModes={["proxy", "both"]}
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
