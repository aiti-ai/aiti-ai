"use client";

import { useEffect, useState } from "react";
import { copyText } from "@/lib/clipboard";

type Status = { allowed: boolean; sources: string[] };

/**
 * Shown INSIDE the rejecting frame, so the user sees an explanation and a way out instead of
 * Chrome's blank "refused to connect" screen. The server redirects unauthorised iframe requests
 * here (proxy.ts); this page is the only one allowed to be framed by any origin.
 *
 * Styling uses the app's theme variables (app/globals.css) so it reads the same in every theme —
 * hard-coded colours produced unreadable text on light themes.
 *
 * It polls the status endpoint (explicitly sanctioned polling: it stops as soon as the origin is
 * allowed, and the whole page exists only while the user is deciding) and navigates into the real
 * URL once the origin joined the allow-list — no manual reload needed.
 */
/** Only same-site paths may be navigated to: an attacker-controlled ?redirect=https://evil.example
 *  would otherwise turn this page into an open redirect (the frame is embedded by a page we do not
 *  trust, so the parameter is untrusted input). */
function safeRedirect(raw: string, basePath: string): string {
  const fallback = basePath ? `${basePath}/` : "/";
  const value = String(raw || "").trim();
  if (!value) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /^\/[^/]*:/.test(value)) return fallback;
  return value;
}

export function FrameCheckClient({ redirect, from }: { redirect: string; from: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [copied, setCopied] = useState(false);
  // Address-bar derived values are computed after mount only: rendering them during SSR would make
  // the server HTML (no window) differ from the first client render → hydration mismatch.
  // null = not computed yet; "" is a real value (root deployment) and must not be treated as missing.
  const [basePath, setBasePath] = useState<string | null>(null);
  const [allowUrl, setAllowUrl] = useState("");

  useEffect(() => {
    const bp = window.location.pathname.replace(/\/frame-check\/?$/, "");
    setBasePath(bp);
    setAllowUrl(from ? `${window.location.origin}${bp}/?allow=${encodeURIComponent(from)}` : "");
  }, [from]);

  useEffect(() => {
    // basePath is "" on a root deployment and "/dev" under a sub-path: empty is valid, so wait only
    // for the mount-time value (gating on a truthy basePath left root installs stuck on "waiting for
    // confirmation" after the allow was granted).
    if (!from || basePath === null) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await fetch(
          `${basePath}/api/frame-ancestors/status?origin=${encodeURIComponent(from)}`,
          { cache: "no-store" },
        );
        const body = (await res.json()) as Status;
        if (cancelled) return;
        setStatus(body);
        if (body.allowed) window.location.replace(safeRedirect(redirect, basePath));
      } catch {
        /* transient network error: the next tick retries */
      }
    };
    void tick();
    const timer = window.setInterval(tick, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [basePath, from, redirect]);

  // The confirmation page posts here the moment it succeeds, so the user does not wait for the next
  // poll tick (and does not have to reload the embedding page).
  useEffect(() => {
    if (basePath === null) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string } | null;
      if (data?.type !== "aiti-frame-ancestors-allowed") return;
      window.location.replace(safeRedirect(redirect, basePath));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [basePath, redirect]);

  const copy = async () => {
    try {
      // This page runs inside a frame, where the Clipboard API is refused by
      // permissions policy — copyText falls back to execCommand there.
      await copyText(allowUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable: the link is visible and selectable */
    }
  };

  return (
    <main style={wrap}>
      <section style={card}>
        <div style={badge}>嵌入被拒绝</div>
        <h1 style={title}>这个页面暂时不能嵌入 Pi Web</h1>
        <p style={para}>
          Pi Web 的嵌入策略（CSP <code style={code}>frame-ancestors</code>）没有允许下面这个来源加载它的页面。
        </p>

        <div style={field}>
          <span style={fieldLabel}>嵌入来源</span>
          <code style={code}>{from || "未知（浏览器没有发送 Referer）"}</code>
        </div>

        {from ? (
          <>
            <p style={para}>
              在<strong>新窗口</strong>打开下面这个链接，核对来源后点按钮确认（授权 1 小时，可选择长期保留）：
            </p>
            <p style={{ ...muted, margin: "4px 0 0" }}>
              只对你自己控制的地址确认；确认页会再次显示这个来源。
            </p>
            <div style={linkBox}>
              {allowUrl ? (
                <a href={allowUrl} target="_blank" rel="noreferrer" style={link}>
                  {allowUrl}
                </a>
              ) : (
                <span style={muted}>正在生成确认链接…</span>
              )}
            </div>
            <div style={row}>
              <a
                href={allowUrl || "#"}
                target="_blank"
                rel="noreferrer"
                style={{ ...primaryBtn, textDecoration: "none" }}
              >
                在新窗口确认允许
              </a>
              <button type="button" onClick={copy} style={btn}>
                {copied ? "已复制" : "复制链接"}
              </button>
            </div>
            <p style={muted}>
              {status?.allowed
                ? "已允许，正在载入…"
                : status
                  ? "等待确认中…（确认后本页会自动跳转，无需手动刷新）"
                  : "正在检查状态…"}
            </p>
          </>
        ) : (
          <p style={para}>
            浏览器没有上报嵌入来源，无法自动生成确认链接。请在 Pi Web 实例的
            <code style={code}>PI_WEB_FRAME_ANCESTORS</code> 里加上这个页面的来源后重启。
          </p>
        )}

        <p style={foot}>
          目标页：<code style={code}>{redirect || "—"}</code>
        </p>
      </section>
    </main>
  );
}

// Theme variables come from app/globals.css (:root / [data-theme=...]); no hard-coded colours so
// the page is readable on light, dark and the extra themes.
const wrap: React.CSSProperties = {
  minHeight: "100vh",
  display: "grid",
  placeItems: "center",
  padding: "24px",
  boxSizing: "border-box",
};

const card: React.CSSProperties = {
  width: "100%",
  maxWidth: 640,
  padding: "26px 30px",
  border: "1px solid var(--border)",
  borderRadius: 14,
  background: "var(--bg-panel)",
  color: "var(--text)",
  fontSize: 15,
  lineHeight: 1.65,
};

const badge: React.CSSProperties = {
  display: "inline-block",
  fontSize: 12,
  fontWeight: 600,
  letterSpacing: 0.3,
  padding: "2px 9px",
  borderRadius: 999,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text-muted)",
};

const title: React.CSSProperties = { fontSize: 20, lineHeight: 1.35, margin: "12px 0 10px" };

const para: React.CSSProperties = { margin: "10px 0", color: "var(--text)" };

const muted: React.CSSProperties = { margin: "14px 0 0", fontSize: 13.5, color: "var(--text-muted)" };

const field: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
  margin: "14px 0",
  padding: "10px 12px",
  border: "1px solid var(--border)",
  borderRadius: 10,
  background: "var(--bg)",
};

const fieldLabel: React.CSSProperties = { fontSize: 12.5, color: "var(--text-muted)" };

const code: React.CSSProperties = {
  fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
  fontSize: 12.5,
  padding: "1px 6px",
  border: "1px solid var(--border)",
  borderRadius: 6,
  background: "var(--bg)",
  color: "var(--text)",
  wordBreak: "break-all",
};

const linkBox: React.CSSProperties = {
  margin: "10px 0",
  padding: "10px 12px",
  border: "1px dashed var(--border)",
  borderRadius: 10,
  background: "var(--bg)",
  wordBreak: "break-all",
  fontSize: 13,
};

const link: React.CSSProperties = { color: "var(--accent)", textDecoration: "underline" };

const row: React.CSSProperties = { display: "flex", gap: 10, flexWrap: "wrap", margin: "14px 0 0" };

const primaryBtn: React.CSSProperties = {
  display: "inline-block",
  border: "1px solid var(--accent)",
  background: "var(--accent)",
  color: "var(--accent-contrast)",
  borderRadius: 9,
  padding: "8px 16px",
  fontSize: 14.5,
  fontWeight: 600,
  cursor: "pointer",
};

const btn: React.CSSProperties = {
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text)",
  borderRadius: 9,
  padding: "8px 16px",
  fontSize: 14.5,
  cursor: "pointer",
  font: "inherit",
};

const foot: React.CSSProperties = {
  margin: "18px 0 0",
  paddingTop: 12,
  borderTop: "1px solid var(--border)",
  fontSize: 12.5,
  color: "var(--text-dim)",
};
