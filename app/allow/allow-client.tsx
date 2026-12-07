"use client";

import { useEffect, useState } from "react";

type Result = { ok: boolean; origin?: string; ttlMs?: number; persisted?: boolean; expiresAt?: number | null; error?: string };

/**
 * Confirmation page body. Deliberately manual: no auto-submit, one explicit click, and the
 * allowance is time-boxed (1h) unless the user opts into persisting it.
 *
 * The POST carries the same-origin check server-side; on success we tell the opener (the
 * /frame-check page inside the embedding iframe) to navigate immediately, so the user does not
 * have to reload anything.
 */
export function AllowClient({ origin }: { origin: string }) {
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  // basePath is read after mount only: SSR has no location, and a subpath deployment (/dev) must
  // still POST to its own API instead of the host root (404).
  const [basePath, setBasePath] = useState("");
  useEffect(() => {
    setBasePath(window.location.pathname.replace(/\/allow\/?$/, ""));
  }, []);

  const target = origin.trim().replace(/\/+$/, "");
  const valid = /^(?:\*|[a-z][a-z0-9+.-]*:|(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::(?:\d{1,5}|\*))?\/?)$/i.test(target);

  const confirm = async () => {
    if (busy || !valid) return;
    setBusy(true);
    try {
      const res = await fetch(`${basePath}/api/frame-ancestors/allow`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: target, remember }),
      });
      const body = (await res.json().catch(() => ({ ok: false, error: "bad response" }))) as Result;
      setResult(body);
      if (body.ok) {
        try {
          window.opener?.postMessage(
            { type: "aiti-frame-ancestors-allowed", origin: target },
            window.location.origin,
          );
        } catch {
          /* no opener (user opened the link directly): the polling page still notices */
        }
      }
    } catch (err) {
      setResult({ ok: false, error: String((err as Error)?.message || err) });
    } finally {
      setBusy(false);
    }
  };

  if (!valid) {
    return (
      <main style={wrap}>
        <section style={card}>
          <div style={badge}>参数错误</div>
          <h1 style={title}>无法确认这个来源</h1>
          <p style={para}>
            <code style={code}>{origin || "（空）"}</code> 不是合法的 CSP 来源。请回到原来的页面重新复制确认链接。
          </p>
        </section>
      </main>
    );
  }

  if (result?.ok) {
    return (
      <main style={wrap}>
        <section style={card}>
          <div style={badgeOk}>已允许</div>
          <h1 style={title}>
            <code style={code}>{result.origin}</code> 现在可以嵌入 Pi Web
          </h1>
          <p style={para}>
            {result.persisted
              ? "已写入配置文件，重启后仍然有效（可随时手动删除该条目）。"
              : "本次授权 1 小时后自动失效；需要长期有效请重新确认并勾选「同时写入配置文件」。"}
          </p>
          <p style={para}>回到原来的页面即可——它会自动刷新并载入。也可以关闭这个窗口。</p>
          <div style={row}>
            <button type="button" onClick={() => window.close()} style={btn}>
              关闭窗口
            </button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main style={wrap}>
      <section style={card}>
        <div style={badge}>需要你确认</div>
        <h1 style={title}>允许这个页面嵌入 Pi Web？</h1>
        <div style={field}>
          <span style={fieldLabel}>来源</span>
          <code style={code}>{target}</code>
        </div>
        <p style={para}>
          确认后，<strong>该站点</strong>可以把 Pi Web 的页面放进它的 iframe（例如 AI 窗）。它因此能在自己的页面里
          展示 Pi Web 的内容并覆盖界面元素——请只对你自己控制的地址这样做。
        </p>
        <p style={para}>
          授权<strong>默认 1 小时</strong>后失效；期间再次使用会续期。确认前请核对上面的来源地址。
        </p>
        <label style={checkRow}>
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>同时写入配置文件（重启后仍有效，可手动删除）</span>
        </label>
        {result && !result.ok ? <p style={errText}>失败：{result.error || "未知错误"}</p> : null}
        <div style={row}>
          <button type="button" onClick={confirm} disabled={busy} style={{ ...primaryBtn, opacity: busy ? 0.6 : 1 }}>
            {busy ? "正在授权…" : "我确认允许"}
          </button>
        </div>
      </section>
    </main>
  );
}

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
  padding: "2px 9px",
  borderRadius: 999,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text-muted)",
};

const badgeOk: React.CSSProperties = { ...badge, color: "var(--ok, #15803d)", borderColor: "var(--ok, #15803d)" };

const title: React.CSSProperties = { fontSize: 20, lineHeight: 1.35, margin: "12px 0 10px" };
const para: React.CSSProperties = { margin: "10px 0", color: "var(--text)" };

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

const checkRow: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  margin: "14px 0 4px",
  fontSize: 13.5,
  color: "var(--text-muted)",
};

const errText: React.CSSProperties = { margin: "10px 0 0", color: "var(--danger, #b91c1c)", fontSize: 13.5 };

const row: React.CSSProperties = { display: "flex", gap: 10, flexWrap: "wrap", margin: "16px 0 0" };

const primaryBtn: React.CSSProperties = {
  border: "1px solid var(--accent)",
  background: "var(--accent)",
  color: "var(--accent-contrast)",
  borderRadius: 9,
  padding: "9px 18px",
  fontSize: 15,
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
