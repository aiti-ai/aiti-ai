/**
 * SessionPermissionRow — the card's "session permission" line (shared by the tool-auth card
 * and the permission card).
 *
 * Rendered only when `request.permissionModes` is non-empty: an agent that declares no modes
 * (local pi, backends without the capability) gets no extra buttons at all, so those cards
 * behave exactly as before.
 *
 * Two actions, both carried by new SessionRequestAnswer fields:
 *   - "allow all (this session)": accept + permissionMode=<trust mode>; the host switches the
 *     mode first and answers the pending request only on success;
 *   - "switch mode": switch_mode + permissionMode — switches only, answers nothing; the card
 *     stays up and its label follows permission_mode_changed.
 *
 * The label always comes from request.permissionMode (the agent's own account of the mode in
 * effect). Nothing is written optimistically here: a rejected switch leaves the label alone
 * and shows an inline reason, so "clicked, nothing happened" is visible instead of silent.
 */

import { useState } from "react";
import type { SessionRequestAnswer, SessionRequestCardProps } from "./types";

/**
 * Trust-mode preference order. Same meaning and order as `TRUST_MODE_PREFERENCE` in
 * `extensions/_shared/permission-policy.ts` (the server uses that one to decide which mode
 * an automatic answer switches to).
 *
 * Deliberately not imported from the shared package: a client bundle resolves bare
 * specifiers through node resolution to the *deployed* shared copy, which does not carry a
 * new subpath until the next deploy (observed: `Package subpath './permission-policy' is not
 * defined by "exports"`). Repeating three strings beats making the card build depend on
 * deploy order.
 */
const TRUST_MODE_ORDER = ["bypassPermissions", "fullAccess", "yolo"] as const;

/** Display name for a mode id (the backend's own name wins for unknown ids).
 *  Known ids are localized here because a CLI announces its modes in English — the card itself
 *  is Chinese, so "Bypass Permissions" in the middle of it read as a stray string. */
const KNOWN_MODE_LABELS: Record<string, { label: string; hint?: string }> = {
  default: { label: "默认", hint: "需要批准后才执行" },
  acceptEdits: { label: "接受编辑", hint: "自动批准编辑类工具" },
  plan: { label: "计划", hint: "先出计划，批准前不改动" },
  dontAsk: { label: "不再询问", hint: "不弹窗，直接拒绝" },
  bypassPermissions: { label: "绕过权限", hint: "自动批准所有工具" },
  fullAccess: { label: "绕过权限", hint: "自动批准所有工具" },
  yolo: { label: "绕过权限", hint: "自动批准所有工具" },
  auto: { label: "自动", hint: "由安全分类器自动批准" },
};

function modeLabel(id: string, modes: Array<{ id: string; name?: string }>): string {
  const known = KNOWN_MODE_LABELS[id];
  if (known) return known.label;
  return modes.find((m) => m.id === id)?.name ?? id;
}

/** Tooltip for a mode: the localized hint for known ids, the backend's own description otherwise. */
function modeHint(m: { id: string; description?: string }): string | undefined {
  return KNOWN_MODE_LABELS[m.id]?.hint ?? m.description;
}

export function SessionPermissionRow({
  request,
  respond,
  busy = false,
  optionId,
}: Pick<SessionRequestCardProps, "request" | "respond"> & {
  /** The card's own in-flight state (buttons stay disabled while an answer is on its way). */
  busy?: boolean;
  /** permission family: the protocol optionId sent along with accept (interaction has none). */
  optionId?: string;
}) {
  const modes = request.permissionModes ?? [];
  const current = request.permissionMode;
  const trust = TRUST_MODE_ORDER.find((m) => modes.some((d) => d.id === m));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [switched, setSwitched] = useState<string | null>(null);

  if (!modes.length) return null;

  const send = async (answer: SessionRequestAnswer) => {
    if (busy || pending) return;
    setError(null);
    setSwitched(null);
    setPending(String(answer.permissionMode ?? ""));
    try {
      const ok = await respond(answer);
      if (ok) {
        setSwitched(String(answer.permissionMode ?? ""));
        setPickerOpen(false);
      } else {
        setError(answer.permissionMode ? `切换失败：${modeLabel(String(answer.permissionMode), modes)}` : "操作失败");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  };

  const rowStyle = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" as const };
  const textButton = {
    padding: "3px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "none",
    color: "var(--text-muted)", cursor: busy || pending ? "not-allowed" : "pointer", fontSize: 11,
    opacity: busy || pending ? 0.55 : 1,
  };

  return (
    <div style={{ borderTop: "1px solid var(--border)", marginTop: 8, paddingTop: 8, display: "grid", gap: 6 }}>
      <div style={rowStyle}>
        <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
          会话权限：{current ? modeLabel(current, modes) : "未知"}
        </span>
        {trust && current !== trust && (
          <button
            type="button"
            disabled={busy || pending !== null}
            style={{ ...textButton, color: "var(--accent)", borderColor: "var(--accent)" }}
            title={`切到 ${modeLabel(trust, modes)} 并放行本次请求（本会话后续普通工具不再逐条询问）`}
            onClick={() => void send({ action: "accept", permissionMode: trust, ...(optionId ? { optionId } : {}) })}
          >
            {pending === trust ? "切换中…" : "全部允许（本会话）"}
          </button>
        )}
        <button
          type="button"
          disabled={busy || pending !== null}
          style={textButton}
          onClick={() => setPickerOpen((v) => !v)}
        >
          {pickerOpen ? "收起模式" : "切换模式"}
        </button>
        {switched && !error && (
          <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
            已切换为 {modeLabel(switched, modes)}
          </span>
        )}
        {error && <span style={{ fontSize: 11, color: "var(--danger, #ef4444)" }}>{error}</span>}
      </div>
      {pickerOpen && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {modes.map((m) => {
            const active = m.id === current;
            return (
              <button
                key={m.id}
                type="button"
                disabled={busy || pending !== null || active}
                title={modeHint(m)}
                style={{
                  ...textButton,
                  cursor: active ? "default" : textButton.cursor,
                  borderColor: active ? "var(--accent)" : "var(--border)",
                  color: active ? "var(--accent)" : "var(--text)",
                  fontWeight: active ? 600 : 400,
                }}
                // switch_mode answers nothing: the request stays pending, only the session's
                // mode moves (the card's label follows the host's permission_mode_changed).
                onClick={() => void send({ action: "switch_mode", permissionMode: m.id })}
              >
                {pending === m.id ? `${modeLabel(m.id, modes)}…` : modeLabel(m.id, modes)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}