/**
 * Small shared UI primitives for the service-tunnels extension client.
 * Uses host CSS custom properties; no external dependencies.
 */
import type { ReactNode, CSSProperties } from "react";

export type Tone = "neutral" | "accent" | "ok" | "warn" | "danger" | "dim";

export function toneColor(tone: Tone): string {
  switch (tone) {
    case "ok": return "var(--ok, #16a34a)";
    case "warn": return "var(--warn, #d97706)";
    case "danger": return "var(--danger, #f87171)";
    case "accent": return "var(--accent, #4c8bf5)";
    case "dim": return "var(--text-dim, var(--text-muted))";
    default: return "var(--text-muted)";
  }
}

export function toneSoft(tone: Tone): string {
  const c = toneColor(tone);
  return `color-mix(in srgb, ${c} 12%, transparent)`;
}

const ICONS: Record<string, string[]> = {
  globe: ["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20", "M2 12h20", "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"],
  refresh: ["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5"],
  shield: ["M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6z", "M9 12l2 2 4-4"],
  network: ["M5 12h14", "M12 5v14", "M5 5l14 14", "M19 5L5 19"],
  phone: ["M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z", "M11 18h2"],
  lock: ["M5 11h14v10H5z", "M8 11V7a4 4 0 0 1 8 0v4"],
  check: ["M20 6L9 17l-5-5"],
  chevronDown: ["M6 9l6 6 6-6"],
  chevronRight: ["M9 6l6 6-6 6"],
  external: ["M14 3h7v7", "M10 14L21 3", "M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"],
  copy: ["M9 9h11v11H9z", "M5 15V5a2 2 0 0 1 2-2h10"],
  stop: ["M6 6h12v12H6z"],
  server: ["M3 4h18v7H3z", "M3 13h18v7H3z", "M7 7.5h.01", "M7 16.5h.01"],
  wifi: ["M5 12.55a11 11 0 0 1 14.08 0", "M8.53 16.11a6 6 0 0 1 6.95 0", "M12 20h.01"],
  alert: ["M12 2L2 20h20z", "M12 9v4", "M12 17h.01"],
  x: ["M18 6L6 18", "M6 6l12 12"],
  play: ["M6 4l14 8-14 8z"],
  info: ["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20", "M12 11v5", "M12 7h.01"],
  plus: ["M12 5v14", "M5 12h14"],
  trash: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13"],
};

export function Icon({ name, size = 14, style }: { name: keyof typeof ICONS | string; size?: number; style?: CSSProperties }) {
  const paths = ICONS[name] ?? ICONS.info;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, ...style }}>
      {paths.map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}

export function StatusDot({ tone = "neutral", title, size = 8 }: { tone?: Tone; title?: string; size?: number }) {
  const c = toneColor(tone);
  return (
    <span
      title={title}
      aria-hidden={title ? undefined : true}
      style={{ display: "inline-block", width: size, height: size, borderRadius: "50%", background: c, boxShadow: `0 0 0 3px color-mix(in srgb, ${c} 16%, transparent)`, flexShrink: 0 }}
    />
  );
}

export function Badge({ children, tone = "neutral", mono = false, title, style }: { children: ReactNode; tone?: Tone; mono?: boolean; title?: string; style?: CSSProperties }) {
  const c = toneColor(tone);
  return (
    <span
      title={title}
      style={{
        display: "inline-flex", alignItems: "center", gap: 4,
        padding: "1px 7px", borderRadius: 999,
        border: `1px solid ${tone === "neutral" ? "var(--border)" : `color-mix(in srgb, ${c} 35%, transparent)`}`,
        background: tone === "neutral" ? "var(--bg-hover)" : toneSoft(tone),
        color: tone === "neutral" ? "var(--text-muted)" : c,
        fontSize: 10, lineHeight: "16px", fontWeight: 500,
        fontFamily: mono ? "var(--font-mono)" : undefined,
        whiteSpace: "nowrap", flexShrink: 0,
        ...style,
      }}
    >
      {children}
    </span>
  );
}

export function Card({ title, subtitle, right, children, style, padding = "12px 14px" }: {
  title?: ReactNode;
  subtitle?: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  style?: CSSProperties;
  padding?: string;
}) {
  return (
    <section style={{
      border: "1px solid var(--border)", borderRadius: 10,
      background: "var(--bg-panel, var(--bg))",
      padding, boxSizing: "border-box", minWidth: 0, ...style,
    }}>
      {(title || right) && (
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, marginBottom: children ? 10 : 0 }}>
          <div style={{ minWidth: 0 }}>
            {title && <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text)", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>{title}</div>}
            {subtitle && <div style={{ fontSize: 11, color: "var(--text-dim, var(--text-muted))", marginTop: 2, lineHeight: 1.5 }}>{subtitle}</div>}
          </div>
          {right && <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>{right}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Alert({ tone = "neutral", children, style }: { tone?: Tone; children: ReactNode; style?: CSSProperties }) {
  const c = toneColor(tone);
  return (
    <div role={tone === "danger" ? "alert" : "status"} style={{
      display: "flex", alignItems: "flex-start", gap: 8,
      border: `1px solid ${tone === "neutral" ? "var(--border)" : `color-mix(in srgb, ${c} 38%, transparent)`}`,
      background: tone === "neutral" ? "var(--bg-hover)" : toneSoft(tone),
      color: tone === "neutral" ? "var(--text-muted)" : c,
      borderRadius: 8, padding: "8px 10px", fontSize: 11.5, lineHeight: 1.55,
      wordBreak: "break-word", ...style,
    }}>
      {tone !== "neutral" && <Icon name={tone === "danger" || tone === "warn" ? "alert" : "info"} size={13} style={{ marginTop: 1 }} />}
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
    </div>
  );
}

export function SectionLabel({ children, right, style }: { children: ReactNode; right?: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6, ...style }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", letterSpacing: 0.1 }}>{children}</div>
      {right}
    </div>
  );
}

export const inputStyle: CSSProperties = {
  width: "100%", height: 30, padding: "0 8px", boxSizing: "border-box",
  borderRadius: 7, border: "1px solid var(--border)",
  background: "var(--bg)", color: "var(--text)",
  fontSize: 12, fontFamily: "inherit", outline: "none",
};

export function btnStyle(variant: "primary" | "secondary" | "ghost" | "danger" = "secondary", small = false): CSSProperties {
  const base: CSSProperties = {
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5,
    height: small ? 26 : 30, padding: small ? "0 9px" : "0 12px",
    borderRadius: 7, border: "1px solid var(--border)",
    background: "var(--bg-panel, var(--bg))", color: "var(--text)",
    fontSize: small ? 11 : 12, fontWeight: 500, fontFamily: "inherit",
    cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0,
    transition: "background 0.12s, border-color 0.12s, color 0.12s, opacity 0.12s",
  };
  if (variant === "primary") return { ...base, background: "var(--accent)", borderColor: "var(--accent)", color: "var(--accent-contrast, #fff)", fontWeight: 600 };
  if (variant === "ghost") return { ...base, background: "none", borderColor: "transparent", color: "var(--text-muted)" };
  if (variant === "danger") return { ...base, background: "none", borderColor: "color-mix(in srgb, var(--danger, #f87171) 38%, var(--border))", color: "var(--danger, #f87171)" };
  return base;
}

export const selectStyle: CSSProperties = { ...inputStyle, paddingRight: 6, cursor: "pointer" };

export const monoText: CSSProperties = { fontFamily: "var(--font-mono)", fontSize: 11, overflowWrap: "anywhere" };
