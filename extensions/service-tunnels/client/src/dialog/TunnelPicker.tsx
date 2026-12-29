/**
 * Grouped tunnel/provider picker: a featured VPN group (EasyTier, Tailscale
 * with live status) followed by compact tunnel options. Pure controlled
 * component; replaces the native <select> in PortsTab / SelfTab.
 */
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Badge, Icon, StatusDot, toneColor, type Tone } from "../ui-kit";
import { groupTunnelOptions, type TunnelGroupDef, type TunnelMetaLike } from "../tunnel-groups";
import { easytierStatusMeta, tailscaleStatusMeta, useVpnStatus, type VpnStatusResponse } from "../vpn-status";
import type { ParamSpec } from "../types-shim";

export interface TunnelPickerProps {
  value: string;
  onChange: (value: string) => void;
  types: string[];
  schemas: Record<string, ParamSpec[]> | null;
  metas: Record<string, TunnelMetaLike> | null;
  groups: TunnelGroupDef[] | null;
  vpnStatus?: VpnStatusResponse | null;
  t: (key: string, params?: Record<string, string>) => string;
  disabled?: boolean;
}

function providerLabel(type: string, t: (k: string) => string): string {
  if (type === "easytier") return t("vpn.easytier");
  if (type === "tailscale") return t("vpn.tailscale");
  return type;
}

export function TunnelPicker({ value, onChange, types, schemas, metas, groups, vpnStatus: vpnStatusProp, t, disabled }: TunnelPickerProps) {
  // Live VPN status unless the caller supplies one (both tabs render the picker without the prop).
  const { status: liveVpnStatus } = useVpnStatus({ enabled: vpnStatusProp === undefined });
  const vpnStatus = vpnStatusProp ?? liveVpnStatus;
  const counts: Record<string, number> = Object.fromEntries(types.map((k) => [k, (schemas?.[k] ?? []).length]));
  const grouped = groupTunnelOptions(types, metas, groups, counts);
  if (grouped.length === 0) return null;
  const vpnStatusFor = (type: string): { tone: Tone; label: string } | null => {
    if (type === "tailscale" && vpnStatus) {
      const m = tailscaleStatusMeta(vpnStatus.tailscale);
      return { tone: m.tone, label: t(m.key) };
    }
    if (type === "easytier" && vpnStatus) {
      const m = easytierStatusMeta(vpnStatus.easytier);
      return { tone: m.tone, label: t(m.key) };
    }
    return null;
  };
  const onGroupKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const native = event.nativeEvent;
    if (event.ctrlKey || event.metaKey || event.altKey || native?.isComposing || native?.keyCode === 229) return;
    const key = event.key;
    if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(key)) return;
    const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])'));
    if (radios.length === 0) return;
    const target = event.target as Element | null;
    const currentEl = target?.closest?.('[role="radio"]') as HTMLButtonElement | null;
    const current = currentEl ? radios.indexOf(currentEl) : -1;
    let next = 0;
    if (key === "Home") next = 0;
    else if (key === "End") next = radios.length - 1;
    else {
      const dir = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
      next = current >= 0 ? (current + dir + radios.length) % radios.length : dir > 0 ? 0 : radios.length - 1;
    }
    event.preventDefault();
    event.stopPropagation();
    const nextEl = radios[next];
    nextEl.focus();
    const nextValue = nextEl.getAttribute("data-tunnel-type");
    if (nextValue && nextValue !== value) onChange(nextValue);
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", minWidth: 0 }} role="radiogroup" aria-label={t("picker.tunnels")} onKeyDown={onGroupKeyDown}>
      {grouped.map((g) => {
        if (g.id === "vpn") {
          return (
            <div key={g.id}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>{t("picker.vpn")}</span>
                <span style={{ flex: 1, height: 1, background: "var(--border)", opacity: 0.7 }} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(168px, 1fr))", gap: 8 }}>
                {g.types.map((type) => {
                  const selected = value === type;
                  const meta = vpnStatusFor(type);
                  const isEasy = type === "easytier";
                  const icon = isEasy ? "network" : type === "tailscale" ? "shield" : "globe";
                  const hint = isEasy ? t("picker.easyTierHint") : type === "tailscale" ? t("picker.tailscaleHint") : "";
                  const accent = toneColor("accent");
                  return (
                    <button
                      key={type}
                      type="button"
                      role="radio"
                      data-tunnel-type={type}
                      aria-checked={selected}
                      aria-label={providerLabel(type, t)}
                      disabled={disabled}
                      onClick={() => onChange(type)}
                      style={{
                        display: "flex", alignItems: "center", gap: 9,
                        textAlign: "left", padding: "9px 10px",
                        borderRadius: 9,
                        border: `1px solid ${selected ? "var(--accent)" : "var(--border)"}`,
                        background: selected ? "color-mix(in srgb, var(--accent) 8%, var(--bg-panel, var(--bg)))" : "var(--bg-panel, var(--bg))",
                        color: "var(--text)", cursor: disabled ? "wait" : "pointer",
                        opacity: disabled ? 0.65 : 1, minWidth: 0,
                        boxShadow: selected ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
                        transition: "border-color 0.12s, background 0.12s, box-shadow 0.12s",
                      }}
                    >
                      <span style={{
                        width: 30, height: 30, borderRadius: 8, flexShrink: 0,
                        display: "flex", alignItems: "center", justifyContent: "center",
                        background: selected ? "color-mix(in srgb, var(--accent) 16%, transparent)" : "var(--bg-hover)",
                        color: selected ? accent : "var(--text-muted)",
                      }}>
                        <Icon name={icon} size={15} />
                      </span>
                      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
                        <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, lineHeight: 1.35 }}>
                          {providerLabel(type, t)}
                          {meta && (
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, fontWeight: 500, color: toneColor(meta.tone) }}>
                              <StatusDot tone={meta.tone} size={6} />
                              {meta.label}
                            </span>
                          )}
                        </span>
                        {hint && <span style={{ fontSize: 10.5, color: "var(--text-muted)", lineHeight: 1.35 }}>{hint}</span>}
                      </span>
                      {selected && <Icon name="check" size={15} style={{ color: accent }} />}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        }
        return (
          <div key={g.id}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>{g.label || t("picker.tunnels")}</span>
              <span style={{ flex: 1, height: 1, background: "var(--border)", opacity: 0.7 }} />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(106px, 1fr))", gap: 5 }}>
              {g.types.map((type) => {
                const selected = value === type;
                const fav = !!metas?.[type]?.favorite;
                return (
                  <button
                    key={type}
                    type="button"
                    role="radio"
                    data-tunnel-type={type}
                    aria-checked={selected}
                    aria-label={type}
                    disabled={disabled}
                    onClick={() => onChange(type)}
                    style={{
                      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 3,
                      height: 28, padding: "0 6px", borderRadius: 7,
                      border: `1px solid ${selected ? "var(--accent)" : "var(--border)"}`,
                      background: selected ? "color-mix(in srgb, var(--accent) 10%, var(--bg-panel, var(--bg)))" : "var(--bg-panel, var(--bg))",
                      color: "var(--text)", fontSize: 10.5, cursor: disabled ? "wait" : "pointer",
                      opacity: disabled ? 0.65 : 1, minWidth: 0, textAlign: "left",
                      fontFamily: "var(--font-mono)",
                      transition: "border-color 0.12s, background 0.12s",
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{type}</span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                      {fav && <Badge tone="accent" title={t("services.recommended")} style={{ fontSize: 8.5, padding: "0 3px", lineHeight: "13px" }}>★</Badge>}
                      {selected && <Icon name="check" size={11} style={{ color: "var(--accent)" }} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
