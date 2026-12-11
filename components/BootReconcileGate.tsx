"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { apiUrl } from "@/lib/base-path";
import { translateMessage } from "@/lib/i18n/format";
import { resolveBrowserLocale } from "@/lib/i18n/registry";
import { enLocale } from "@/lib/i18n/messages/en";
import { zhCNLocale } from "@/lib/i18n/messages/zh-CN";
import { zhTWLocale } from "@/lib/i18n/messages/zh-TW";
import { koLocale } from "@/lib/i18n/messages/ko";
import { needsReloadAfterReconcile } from "@/lib/boot-reconcile";

// The gate renders above the page's I18nProvider (the root layout mounts it, the
// provider lives inside each page), so it resolves its own locale exactly the way
// the provider does: the server-stamped __PI_LOCALE__, then <html lang>, then the
// browser's preference list.
const MESSAGES_BY_LOCALE: Record<string, Record<string, string>> = {
  en: enLocale.messages,
  "zh-CN": zhCNLocale.messages,
  "zh-TW": zhTWLocale.messages,
  ko: koLocale.messages,
};

function bootLocale(): string {
  const stamped = (window as unknown as { __PI_LOCALE__?: string }).__PI_LOCALE__;
  const fromDom = typeof document !== "undefined" ? document.documentElement.lang : "";
  const candidate = (stamped || fromDom || "").trim();
  if (candidate && MESSAGES_BY_LOCALE[candidate]) return candidate;
  const langs = typeof navigator !== "undefined"
    ? (navigator.languages?.length ? navigator.languages : [navigator.language])
    : [];
  return resolveBrowserLocale(langs.filter(Boolean));
}

interface BootReconcileState {
  state: "running" | "failed" | "idle";
  at?: string;
  pkg?: string;
  count?: number;
  reused?: number;
  packages?: string[];
  /** `name@range` specs npm was called with; absent on markers from older builds. */
  specs?: string[];
  /** Registry the install used (shown in the copied command when known). */
  registry?: string;
  /** Directory whose node_modules is the install prefix. */
  root?: string;
  error?: string;
}

/**
 * Rebuild the npm line the server ran, so an operator can replay or adapt it
 * (`bin/bundled-extensions-reconcile.js` builds the same one: same flags, same
 * double-quoted args — quoting keeps semver `^` literal in both sh and cmd).
 */
function npmInstallCommand(state: BootReconcileState, packages: string[], specs: string[]): string {
  const parts = ["npm install"];
  if (state.root) parts.push(`--prefix "${state.root}"`);
  if (state.registry) parts.push(`--registry "${state.registry}"`);
  parts.push("--omit=dev", "--legacy-peer-deps", "--no-save", "--no-audit", "--no-fund", "--loglevel=error");
  // Specs carry the declared ranges; fall back to bare names (older progress markers).
  const list = specs.length ? specs : packages;
  parts.push(...list.map((spec) => `"${spec}"`));
  return parts.join(" ");
}

/**
 * Write to the clipboard, with the execCommand fallback: a plain-http LAN host
 * (not localhost) is not a secure context, so navigator.clipboard is undefined there.
 */
async function copyText(value: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch { /* denied or insecure context — try the legacy path */ }
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Copies `value`, briefly relabelling itself so the click has visible feedback. */
function CopyButton({ label, doneLabel, value }: { label: string; doneLabel: string; value: string }) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button
      onClick={() => {
        void copyText(value).then((ok) => {
          if (!ok) return;
          setDone(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setDone(false), 1600);
        });
      }}
      style={{
        border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)",
        color: done ? "var(--accent)" : "var(--text-muted)",
        padding: "4px 10px", fontSize: 11, cursor: "pointer", font: "inherit",
      }}
    >
      {done ? doneLabel : label}
    </button>
  );
}

/**
 * First-run gate for the bundled-extension dependency install.
 *
 * A clean install ships the extensions but none of their runtime dependencies;
 * the server installs them in the background right after boot, so the first page
 * used to draw a half-empty UI (no session manager, no extension manager, ~29
 * extensions missing) with no explanation. This shows what the install is doing
 * and reloads the page when it finishes: while the gate is up it holds one
 * `/api/extensions/boot-status?wait=1` request (the server watches the shared root
 * with fs.watch and answers when the progress marker disappears), so nothing is
 * polled and the completion does not depend on the extension event bus — which is
 * half-loaded exactly while the install runs. A completion frame
 * (`boot:reconcile-done`) is also published on the page-event bus, but the gate
 * deliberately does not wait for it (see the idle branch below, which covers the
 * case where a fast install ends before this page even hydrates).
 *
 * A slow or failed install keeps the app usable behind a dismissible notice: the
 * overlay is only for the running state, and the failed state leaves a small
 * banner with the retry pointer.
 */
export function BootReconcileGate() {
  const pathname = usePathname();
  // Strings follow the host UI language (which itself defaults to the browser's),
  // so a first run in any locale explains the install in that locale.
  const t = useMemo(() => {
    const locale = typeof window === "undefined" ? "en" : bootLocale();
    return (key: string, params?: Record<string, unknown>) =>
      translateMessage(locale as never, key, MESSAGES_BY_LOCALE, params as never);
  }, []);
  const [state, setState] = useState<BootReconcileState | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(apiUrl("/api/extensions/boot-status"), { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { reconcile?: BootReconcileState } | null) => {
        if (!live || !body?.reconcile) return;
        setState(body.reconcile);
        // The gate's running state can be missed outright: a fast install (warm npm
        // cache) finishes before this page hydrates, so the read above already says
        // `idle`. The manifest this page fetched a moment earlier can predate that
        // finish, and no other client path refetches it — the server's
        // `boot:reconcile-done` notice has no listener. Reload once when the install
        // finished after this page started; pages started later are already current.
        if (!needsReloadAfterReconcile(body.reconcile, performance.timeOrigin)) return;
        const mark = "pi:boot-reconcile-reload-at";
        try {
          if (sessionStorage.getItem(mark) === body.reconcile.at) return;
          sessionStorage.setItem(mark, body.reconcile.at as string);
        } catch { /* storage unavailable: the timeOrigin check already prevents a loop */ }
        window.location.reload();
      })
      .catch(() => { /* an unreachable status endpoint just means no gate */ });
    return () => { live = false; };
  }, []);

  // Completion: one held request per wait cycle (`?wait=1` answers when the install
  // ends, capped at a minute) — no polling, and no dependency on the extension event
  // bus, which is half-loaded exactly while this install runs.
  useEffect(() => {
    if (state?.state !== "running") return;
    let live = true;
    const cycle = async () => {
      while (live) {
        try {
          const res = await fetch(apiUrl("/api/extensions/boot-status?wait=1"), { cache: "no-store" });
          if (!res.ok) return;
          const body = (await res.json()) as { reconcile?: BootReconcileState };
          if (!live) return;
          const next = body?.reconcile;
          if (!next) return;
          if (next.state !== "running") {
            // The install ended: the registry reload lands with this same window.
            window.location.reload();
            return;
          }
        } catch {
          return;
        }
      }
    };
    void cycle();
    return () => { live = false; };
  }, [state?.state]);

  // /frame-check is the embed guide shown inside a foreign iframe: a fixed, blurred install
  // overlay would hide the explanation the user needs, so the gate never renders there.
  if (pathname && pathname.replace(/\/+$/, "").endsWith("/frame-check")) return null;

  if (!state || dismissed) return null;

  if (state.state === "failed") {
    return (
      <Notice tone="warn" dismissLabel={t("boot.dismiss")} onDismiss={() => setDismissed(true)}>
        {t("boot.reconcileFailed")}
        <pre style={{ margin: "6px 0 0", maxHeight: 120, overflow: "auto", whiteSpace: "pre-wrap", fontSize: 10 }}>
          {(state.error || "").slice(-600)}
        </pre>
        {t("boot.reconcileRetry")}
      </Notice>
    );
  }

  if (state.state !== "running") return null;

  const packages = state.packages ?? [];
  const specs = state.specs ?? [];
  return (
    <div
      style={{
        position: "fixed", inset: 0, zIndex: 5000, display: "flex",
        alignItems: "center", justifyContent: "center", padding: 24,
        background: "color-mix(in srgb, var(--bg) 92%, transparent)", backdropFilter: "blur(2px)",
      }}
      role="status"
      aria-live="polite"
    >
      <div style={{ maxWidth: 560, width: "100%", display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 15, fontWeight: 600 }}>
          <span className="boot-reconcile-spinner" aria-hidden style={{
            width: 14, height: 14, borderRadius: "50%", flex: "none",
            border: "2px solid var(--border)", borderTopColor: "var(--accent)",
            display: "inline-block", animation: "spin 0.9s linear infinite",
          }} />
          {t("boot.reconcileTitle")}
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.55 }}>
          {t("boot.reconcileBody", {
            target: t("boot.reconcileTarget", { path: state.root || "~/.pi/web", version: state.pkg || "?" }),
          })}
        </div>
        {packages.length > 0 && (
          <>
            <div style={{
              fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-dim)",
              border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px",
              // The complete list — never a first-screen sample: a clean install
              // resolves ~30 packages and this is the only place that names them.
              maxHeight: "min(60vh, 720px)", overflow: "auto", lineHeight: 1.6,
            }}>
              {packages.map((name) => <div key={name}>{name}</div>)}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <CopyButton
                label={t("boot.reconcileCopyList")}
                doneLabel={t("boot.reconcileCopied")}
                value={packages.join("\n")}
              />
              <CopyButton
                label={t("boot.reconcileCopyCmd")}
                doneLabel={t("boot.reconcileCopied")}
                value={npmInstallCommand(state, packages, specs)}
              />
            </div>
          </>
        )}
        <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
          {t("boot.reconcileMeta", {
            count: state.count ?? packages.length,
            time: state.at ? new Date(state.at).toLocaleTimeString() : "—",
          })}
          {" · "}
          <button
            onClick={() => setDismissed(true)}
            style={{ background: "none", border: 0, padding: 0, color: "var(--accent)", cursor: "pointer", font: "inherit" }}
          >
            {t("boot.reconcileContinue")}
          </button>
        </div>
      </div>
    </div>
  );
}

function Notice({ tone, onDismiss, dismissLabel, children }: { tone: "warn"; onDismiss: () => void; dismissLabel: string; children: React.ReactNode }) {
  return (
    <div style={{
      position: "fixed", left: 12, right: 12, bottom: 12, zIndex: 4999,
      border: `1px solid ${tone === "warn" ? "var(--warn)" : "var(--border)"}`,
      borderRadius: 10, padding: "10px 12px", background: "var(--bg-panel)",
      fontSize: 12, color: "var(--text-muted)", boxShadow: "0 6px 24px rgba(0,0,0,0.18)",
    }}>
      <button
        onClick={onDismiss}
        style={{ float: "right", background: "none", border: 0, color: "var(--text-dim)", cursor: "pointer", fontSize: 14, lineHeight: 1 }}
        aria-label={dismissLabel}
      >
        ×
      </button>
      {children}
    </div>
  );
}
