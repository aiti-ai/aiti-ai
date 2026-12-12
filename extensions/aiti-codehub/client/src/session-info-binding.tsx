/**
 * sessionInfoPanel slot section (plan §9.1 ②): inside the session-info popover,
 * right after the project info block — the session's bound work items (bind/unbind/detail)
 * plus a one-line commit-rule summary ("rule from 〈X〉 · mode").
 * Lazy-materialization caveat (R13): if this section is opened before the
 * codehub client mounts, the section simply does not render — the composer
 * button (statically declared) stays as the guaranteed entry.
 */
import { useEffect, useState } from "react";
import { t } from "./host-shim";
import { currentSession, getBinding, unbindItems, bindItems, resolveRule, type SessionBinding } from "./session-binding";
import { openRulePanel, openBoundItem } from "./rule-panel";
import { pickWorkItem } from "./workitem-picker";
import { BINDING_CHANGE_EVENT } from "./binding-events";

export function SessionInfoBindingSection(props: Record<string, unknown>) {
  const sess = currentSession();
  const sessionId = typeof props.sessionId === "string" && props.sessionId ? props.sessionId : sess.sessionId;
  const cwd = typeof props.cwd === "string" && props.cwd ? props.cwd : sess.cwd;
  const [binding, setBinding] = useState<SessionBinding | null>(null);
  const [resolved, setResolved] = useState<{ resolvedFrom: string; rule: any; items: any[] } | null>(null);

  const load = (): void => {
    void getBinding(sessionId).then((b) => setBinding(b));
    void resolveRule(cwd, sessionId).then((r) => setResolved(r));
  };
  useEffect(() => {
    load();
    const onChange = (): void => load();
    try { window.addEventListener(BINDING_CHANGE_EVENT, onChange); } catch { /* ignore */ }
    return () => {
      try { window.removeEventListener(BINDING_CHANGE_EVENT, onChange); } catch { /* ignore */ }
    };
  }, [sessionId, cwd]);

  if (!sessionId) return null;
  const items = binding?.items || [];
  const rule = resolved?.rule;

  const bindMore = async (): Promise<void> => {
    const picked = await pickWorkItem();
    if (!picked) return;
    const item = picked.item as unknown as Record<string, unknown>;
    await bindItems(sessionId, cwd, [{
      key: String(item.key ?? item.id ?? ""),
      number: typeof item.number === "number" ? item.number : undefined,
      title: item.title,
      type: item.type,
      status: item.status,
      provider: picked.provider,
      url: item.webUrl,
      scope: item.scope,
    }]);
    load();
  };

  return (
    <div style={{ borderTop: "1px solid var(--border)", marginTop: 6, paddingTop: 6, fontSize: 11.5 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, marginBottom: 2 }}>
        <span style={{ flex: 1 }}>{t("ch.rule.boundTitle", { count: items.length })}</span>
        <button type="button" onClick={() => void bindMore()}
          style={{ border: "none", background: "none", color: "var(--accent)", cursor: "pointer", fontSize: 11, padding: "1px 4px" }}>
          ＋ {t("ch.rule.bindShort")}
        </button>
      </div>
      {items.length === 0 ? (
        <div style={{ color: "var(--text-dim)", padding: "2px 0" }}>{t("ch.rule.noneBound")}</div>
      ) : items.map((it) => (
        <div key={it.ref} style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 0" }}>
          <span
            onClick={() => { openBoundItem(it); }}
            style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, cursor: it.provider && it.key ? "pointer" : "default", fontFamily: "var(--font-mono)" }}
          >
            {it.ref}<span style={{ color: "var(--text-dim)" }}> {it.title || ""}</span>
          </span>
          <button type="button" title={t("ch.rule.unbind")} onClick={() => void (async () => { setBinding(await unbindItems(sessionId, [it.ref])); })()}
            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: "1px 4px" }}>✕</button>
        </div>
      ))}
      {rule ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4, paddingTop: 4, borderTop: "1px dashed var(--border)", color: "var(--text-dim)", fontSize: 11 }}>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
            {t("ch.rule.sessionInfoLine", { from: resolved?.resolvedFrom || "default", mode: rule.mode })}
          </span>
          <button type="button" onClick={() => openRulePanel(cwd)}
            style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", borderRadius: 5, fontSize: 10.5, cursor: "pointer", padding: "1px 7px" }}>
            {t("ch.rule.ruleEntry")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
