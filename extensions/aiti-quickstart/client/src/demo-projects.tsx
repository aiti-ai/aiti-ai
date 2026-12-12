/**
 * aiti-quickstart · built-in demo projects dialog (welcome-page step 6 / fresh screen).
 *
 * Click = find or release: the server reuses existing folders and downloads only the
 * missing zip(s), then extracts into <documents>/aiti-projects (never overwrites).
 * The dialog lists both demos with their run/install steps and can open a session in
 * the released folder (the AI then runs the demo for the user).
 */
import { useEffect, useState } from "react";
import { copyText } from "@aiti-ai/ext-shared/clipboard";
import { apiUrl, createPortal, extSvc, t } from "./host-shim";
import { openFreeModels } from "./model-nav";

const OPEN_EVENT = "aiti-quickstart:open-demos";

interface DemoItem {
  id: string;
  name: string;
  dir: string;
  path: string;
  state: "created" | "existing" | "updated" | "blocked";
  availableVersion?: string;
  blockedReason?: "modified" | "unowned";
  version?: string;
}

interface ReleaseResult {
  ok: boolean;
  root: string;
  documents: string;
  items: DemoItem[];
  docsUrl?: string;
  manifest?: { base?: string; generatedAt?: string };
}

type Phase = "idle" | "loading" | "error" | "done";

const overlayStyle: Record<string, unknown> = {
  position: "fixed", inset: 0, zIndex: 132, background: "rgba(0,0,0,0.42)",
  display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
};
const panelStyle: Record<string, unknown> = {
  width: 640, maxWidth: "94vw", maxHeight: "min(760px, 90dvh)", display: "flex", flexDirection: "column",
  background: "var(--bg, #1a1a1a)", border: "1px solid var(--border, #3a3a3a)", borderRadius: 12,
  boxShadow: "0 10px 40px rgba(0,0,0,0.5)", overflow: "hidden",
};
const headStyle: Record<string, unknown> = { display: "flex", alignItems: "center", gap: 8, padding: "12px 14px 8px", flexShrink: 0 };
const bodyStyle: Record<string, unknown> = { flex: 1, minHeight: 0, overflowY: "auto", padding: "4px 14px 16px", display: "flex", flexDirection: "column", gap: 12 };
const cardStyle: Record<string, unknown> = {
  border: "1px solid var(--border, #3a3a3a)", borderRadius: 10, padding: "12px 12px 10px",
  display: "flex", flexDirection: "column", gap: 8,
};
const monoStyle: Record<string, unknown> = {
  fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 11, lineHeight: 1.6,
  background: "var(--bg-hover, #232323)", border: "1px solid var(--border, #3a3a3a)",
  borderRadius: 7, padding: "6px 8px", whiteSpace: "pre-wrap", wordBreak: "break-all",
  color: "var(--text-muted, #999)",
};
const primaryBtn: Record<string, unknown> = {
  display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6,
  border: "1px solid var(--accent, #2563eb)", borderRadius: 7, padding: "5px 11px",
  background: "none", color: "var(--accent, #2563eb)", fontSize: 12, fontFamily: "inherit", cursor: "pointer",
};
const ghostBtn: Record<string, unknown> = {
  ...primaryBtn, border: "1px solid var(--border, #3a3a3a)", color: "var(--text-muted, #999)",
};

function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "done" | "fail">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <button
      type="button"
      title={state === "fail" ? t("qs.demo.copyFailHint") : label}
      style={state === "fail"
        ? { ...ghostBtn, borderColor: "var(--warning, #d97706)", color: "var(--warning, #d97706)" }
        : ghostBtn}
      onClick={() => {
        // A phone opening this instance over plain http (LAN address) has no
        // `navigator.clipboard` — the old `navigator.clipboard?.writeText(x).then(…)`
        // threw a TypeError inside the handler and the button looked dead. copyText()
        // answers whether the copy really happened (execCommand fallback).
        void copyText(text).then((ok) => setState(ok ? "done" : "fail"), () => setState("fail"));
      }}
    >{state === "done" ? `✓ ${t("qs.demo.copied")}` : state === "fail" ? `⚠ ${t("qs.demo.copyFail")}` : `⧉ ${label}`}</button>
  );
}

/** lucide gift — the free-models entry in this dialog (same icon as the wizard's free tab). */
function GiftIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="3" y="8" width="18" height="4" rx="1" />
      <path d="M12 8v13" />
      <path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7" />
      <path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5" />
    </svg>
  );
}

function demoName(item: DemoItem): string {
  if (item.id.includes("gomoku")) return t("qs.demo.vue.name");
  if (item.id.includes("extension") || item.id.includes("demo")) return t("qs.demo.ext.name");
  return item.name;
}

function demoDescription(item: DemoItem): string {
  return item.id.includes("gomoku") ? t("qs.demo.vue.desc") : t("qs.demo.ext.desc");
}

function demoSteps(item: DemoItem): string {
  if (item.id.includes("gomoku")) {
    return `cd "${item.path}"\nnpm install\nnpm run dev`;
  }
  const prod = `cp -r "${item.path}" ~/.pi/web/extensions/`;
  const dev = `cp -r "${item.path}" ~/.pi/web-dev/extensions/`;
  return `${prod}\n# dev 实例：\n${dev}`;
}

function openSession(path: string, close: () => void): void {
  try { extSvc<{ setCwd: (p: string) => void }>("pi-web.newSession")?.setCwd?.(path); } catch { /* ignore */ }
  close();
}

export function DemoProjectsRoot(): any {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState<ReleaseResult | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [forcing, setForcing] = useState<string | null>(null);

  const close = () => { setOpen(false); setPhase("idle"); setResult(null); setError(""); };

  useEffect(() => {
    const onOpen = () => { setOpen(true); setAttempt((n) => n + 1); };
    try { window.addEventListener(OPEN_EVENT, onOpen); } catch { /* ignore */ }
    return () => { try { window.removeEventListener(OPEN_EVENT, onOpen); } catch { /* ignore */ } };
  }, []);

  useEffect(() => {
    if (!open || attempt === 0) return;
    let alive = true;
    setPhase("loading");
    setError("");
    setResult(null);
    fetch(apiUrl("/api/extensions/aiti-quickstart/demo/release"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as ReleaseResult & { error?: string };
        if (!alive) return;
        if (!res.ok || !data.ok) {
          setPhase("error");
          setError(data.error || `HTTP ${res.status}`);
          return;
        }
        setResult(data);
        setPhase("done");
      })
      .catch((e) => {
        if (!alive) return;
        setPhase("error");
        setError(String((e as Error)?.message ?? e));
      });
    return () => { alive = false; };
  }, [open, attempt]);

  const forceReplace = async (id: string) => {
    setForcing(id);
    try {
      const res = await fetch(apiUrl("/api/extensions/aiti-quickstart/demo/release"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ force: [id] }),
      });
      const data = (await res.json().catch(() => ({}))) as ReleaseResult & { error?: string };
      if (!res.ok || !data.ok) {
        setPhase("error");
        setError(data.error || `HTTP ${res.status}`);
        return;
      }
      setResult(data);
      setPhase("done");
    } catch (e) {
      setPhase("error");
      setError(String((e as Error)?.message ?? e));
    } finally {
      setForcing(null);
    }
  };

  if (!open) return null;

  return createPortal(
    <div style={overlayStyle} onClick={(e: any) => { if (e.target === e.currentTarget) close(); }}>
      <div style={panelStyle} data-ext-float="1" data-ext-float-full="1" data-ext-float-w="640" data-ext-float-h="600" data-ext-float-autoh="1" data-ext-float-min-h="320">
        <div style={headStyle}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 600, color: "var(--text, #ddd)" }}>{t("qs.demo.title")}</span>
          <button type="button" title={t("qs.demo.close")} aria-label={t("qs.demo.close")} onClick={close}
            style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, background: "none", border: "none", borderRadius: 6, color: "var(--text-dim, #888)", cursor: "pointer", fontSize: 13, lineHeight: 1 }}
            onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-hover, #232323)"; e.currentTarget.style.color = "var(--text, #ddd)"; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-dim, #888)"; }}>✕</button>
        </div>

        <div style={bodyStyle}>
          {phase === "loading" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "14px 2px", color: "var(--text-muted, #999)", fontSize: 12.5 }}>
              <span>{t("qs.demo.loading")}</span>
              <span style={{ fontSize: 11, color: "var(--text-dim, #888)" }}>{t("qs.demo.loadingHint")}</span>
            </div>
          ) : null}

          {phase === "error" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 2px" }}>
              <span style={{ fontSize: 12.5, color: "var(--danger, #e5484d)" }}>{t("qs.demo.error")}: {error}</span>
              <span style={{ fontSize: 11, color: "var(--text-muted, #999)", lineHeight: 1.6 }}>{t("qs.demo.errorHint")}</span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" style={primaryBtn} onClick={() => setAttempt((n) => n + 1)}>{t("qs.demo.retry")}</button>
                <button type="button" style={ghostBtn} onClick={() => { try { window.open("https://aiti.pw/guide/demo-projects.html", "_blank", "noopener"); } catch { /* ignore */ } }}>{t("qs.demo.docs")}</button>
              </div>
            </div>
          ) : null}

          {phase === "done" && result ? (
            <>
              {/* Free models: the demo runs fine, but a blank instance still needs a model —
                  zero-key community plugins are the intended first test drive. */}
              <button type="button" onClick={() => { close(); openFreeModels(); }} title={t("qs.step7.title")}
                style={{
                  display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left",
                  padding: "7px 10px", border: "1px dashed var(--border, #3a3a3a)", borderRadius: 8,
                  background: "none", color: "var(--text-muted, #999)", cursor: "pointer",
                  fontSize: 11.5, fontFamily: "inherit", transition: "border-color 0.12s, color 0.12s",
                }}
                onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
                onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; e.currentTarget.style.color = "var(--text-muted, #999)"; }}>
                <GiftIcon />
                <span style={{ flex: 1, minWidth: 0 }}>{t("qs.demo.freeEntry")}</span>
                <span style={{ color: "var(--accent, #2563eb)", flexShrink: 0 }}>{t("qs.free.cta")} →</span>
              </button>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 11, color: "var(--text-dim, #888)", flexShrink: 0 }}>{t("qs.demo.root")}</span>
                <code style={{ ...monoStyle, flex: 1, minWidth: 0, padding: "3px 7px" }}>{result.root}</code>
                <CopyButton text={result.root} label={t("qs.demo.copyPath")} />
              </div>

              {result.items.map((item) => (
                <div key={item.id} style={cardStyle}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text, #ddd)" }}>{demoName(item)}</span>
                    <span style={{ fontSize: 10.5, padding: "1px 7px", borderRadius: 999, border: "1px solid var(--border, #3a3a3a)", color: "var(--text-muted, #999)" }}>
                      {item.state === "created" ? t("qs.demo.created")
                        : item.state === "updated" ? t("qs.demo.updated")
                        : item.state === "blocked" ? t("qs.demo.blocked")
                        : t("qs.demo.existing")}
                      {item.version ? ` · v${item.version}` : ""}
                    </span>
                  </div>
                  <span style={{ fontSize: 11.5, color: "var(--text-muted, #999)", lineHeight: 1.6 }}>{demoDescription(item)}</span>
                  {item.state === "blocked" ? (
                    <div style={{
                      display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
                      border: "1px solid var(--warning, #d97706)", borderRadius: 8, padding: "7px 9px",
                      background: "rgba(217, 119, 6, 0.08)", fontSize: 11.5, color: "var(--text-muted, #999)",
                    }}>
                      <span style={{ flex: 1, minWidth: 160, lineHeight: 1.55 }}>
                        {t(item.blockedReason === "unowned" ? "qs.demo.blockedUnowned" : "qs.demo.blockedModified", {
                          version: item.availableVersion ? `v${item.availableVersion}` : "",
                        })}
                      </span>
                      <button
                        type="button"
                        style={{ ...ghostBtn, borderColor: "var(--warning, #d97706)", color: "var(--warning, #d97706)", opacity: forcing === item.id ? 0.5 : 1 }}
                        disabled={forcing === item.id}
                        onClick={() => void forceReplace(item.id)}
                      >{forcing === item.id ? t("qs.demo.forcing") : t("qs.demo.force")}</button>
                    </div>
                  ) : null}
                  <pre style={{ ...monoStyle, margin: 0 }}>{demoSteps(item)}</pre>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button type="button" style={primaryBtn} onClick={() => openSession(item.path, close)}>{t("qs.demo.openSession")}</button>
                    <CopyButton text={demoSteps(item)} label={t("qs.demo.copyCmd")} />
                    <CopyButton text={item.path} label={t("qs.demo.copyPath")} />
                  </div>
                </div>
              ))}

              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", paddingTop: 2 }}>
                <button type="button" style={ghostBtn} onClick={() => setAttempt((n) => n + 1)}>{t("qs.demo.retry")}</button>
                <button type="button" style={ghostBtn} onClick={() => { try { window.open("https://aiti.pw/guide/demo-projects.html", "_blank", "noopener"); } catch { /* ignore */ } }}>{t("qs.demo.docs")}</button>
                <span style={{ fontSize: 10.5, color: "var(--text-dim, #888)" }}>{t("qs.demo.updateHint")}</span>
                {result.manifest?.base ? <span style={{ fontSize: 10.5, color: "var(--text-dim, #888)" }}>{t("qs.demo.source")}: {result.manifest.base}</span> : null}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Entry point shared by the guide card / fresh screen / start card. */
export function openDemoProjects(): void {
  try { window.dispatchEvent(new CustomEvent(OPEN_EVENT)); } catch { /* ignore */ }
}
