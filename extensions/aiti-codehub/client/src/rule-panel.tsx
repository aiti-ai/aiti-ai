/**
 * Commit-rule panel + session-binding manager (plan §9.2 / §9.1).
 *
 * Two floating faces mounted through the dialogs slot:
 *   - RuleFace: the "commit rule" editor (scope selector, mode, template, layout,
 *     first-line pattern with a live test box, hook install/uninstall, preview).
 *   - BindingFace: the session's bound work items (unbind / bind more / open detail).
 *
 * Both are reachable from three entries (composer button popover, session-info
 * section, commit-dialog buttons) — this module owns the UI, session-binding.ts
 * owns the data access.
 */
import { useEffect, useMemo, useState } from "react";
import { apiUrl, t, getLocale } from "./host-shim";
import { closePanel, openFloat, useGate } from "../../../_shared/ext-float-dock";
import { Btn, Input, Select, Section, S, FloatShell, TextArea, toast } from "./ui";
import { currentSession, getBinding, unbindItems, bindPicked, resolveRule, saveRule, previewCommit, hookInstall, hookUninstall, hookInstallMany, hookUninstallMany, loadProjectSettings, type SessionBinding, type CommitRule, type ResolvedRuleInfo } from "./session-binding";
import { commitTemplateVars, expandCommitTemplate, exampleCommitMessage, SAMPLE_POLICY_ITEM, type PolicyItem } from "../../../_shared/commit-policy";
import { openWorkItem } from "./detail";
import { pickWorkItems } from "./workitem-picker";
import { RULE_KEY, BINDING_KEY } from "./keys";

/* ───────────────────────── scope plumbing ───────────────────────── */

/** Which repo the rule panel targets (set by the opener: commit dialog root, settings cwd...). */
let ruleScopeCwd = "";
const ruleScopeListeners = new Set<() => void>();

export function openRulePanel(cwd: string): void {
  ruleScopeCwd = cwd || currentSession().cwd;
  notifyRuleScope();
  openFloat(RULE_KEY);
}

/** Pin the rule panel's scope from outside (project-settings shell passes cwd). */
export function setRuleScopeCwd(cwd: string): void {
  ruleScopeCwd = cwd || currentSession().cwd;
  notifyRuleScope();
}

function notifyRuleScope(): void {
  for (const l of [...ruleScopeListeners]) {
    try { l(); } catch { /* ignore */ }
  }
}

export function onRuleScopeChange(cb: () => void): () => void {
  ruleScopeListeners.add(cb);
  return () => { ruleScopeListeners.delete(cb); };
}

/* ───────────────────────── shared helpers ───────────────────────── */

const LAYOUTS = ["auto", "inline", "lines", "refs", "trailer"] as const;
const TEMPLATE_VARS = ["ref", "title", "type", "status", "provider", "url", "key", "number"];
/** One-click template presets (write into the Template input as-is). */
const TEMPLATE_PRESETS: Array<{ label: string; template: string; desc?: string }> = [
  { label: "#123 title", template: "[{ref}] {title}", desc: "ch.rule.preset.hash" },
  { label: "fix(#123) title", template: "fix({ref}) {title}", desc: "ch.rule.preset.fix" },
  { label: "feat(#123) title", template: "feat({ref}) {title}", desc: "ch.rule.preset.feat" },
  { label: "type #123: title", template: "{type} {ref}: {title}", desc: "ch.rule.preset.type" },
  { label: "(#123) title", template: "({ref}) {title}", desc: "ch.rule.preset.paren" },
];
/** Yunxiao Codeup push-rule example regex (research doc §2.2) — one click fills it. */
const YUNXIAO_PATTERN = "^(#\\[?[0-9]+\\]?|Merge |Revert |release-)";
const btn = { border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", borderRadius: 6, fontSize: 11, padding: "3px 9px", cursor: "pointer" } as const;

function rowStyle(): Record<string, unknown> {
  return { display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 11.5 };
}

/** One-line row (shared by the binding list and the watched-repo list). */
function ItemRow(p: { onRemove?: () => void; onClick?: () => void; children?: any; tail?: any }) {
  return (
    <div style={{ ...rowStyle(), borderBottom: "1px solid var(--border)" }}>
      <span
        onClick={p.onClick}
        style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, cursor: p.onClick ? "pointer" : "default", color: p.onClick ? "var(--text)" : "var(--text-muted)" }}
      >
        {p.children}
      </span>
      {p.tail}
      {p.onRemove ? <Btn small onClick={p.onRemove} title={t("ch.rule.unbind")}>✕</Btn> : null}
    </div>
  );
}


/** Open a bound item's detail from its offline snapshot (DetailTarget shape). */
export function openBoundItem(it: { ref: string; key?: string; title?: string; provider?: string; scope?: { kind: string; id: string; label: string } }): void {
  if (!it.provider || !it.key) return;
  openWorkItem({
    provider: it.provider,
    scope: (it.scope || { kind: "project", id: "", label: "" }) as any,
    item: { id: it.key, key: it.key, title: it.title || "", scope: it.scope || { kind: "project", id: "", label: "" } } as any,
  });
}

/* ───────────────────────── BindingFace ───────────────────────── */

export function BindingPanel(p: { compact?: boolean }) {
  const [binding, setBinding] = useState<SessionBinding | null>(null);
  const [busy, setBusy] = useState(false);
  const sess = useMemo(() => currentSession(), []);

  const load = (): void => {
    void getBinding(sess.sessionId).then((b) => setBinding(b));
  };
  useEffect(() => { load(); }, [sess.sessionId]);

  const bindMore = async (): Promise<void> => {
    setBusy(true);
    try {
      // Multi-select overlay: pick 1..N items once, then bind them in one call.
      const picked = await pickWorkItems({
        bound: binding?.items,
        projectCwd: sess.cwd,
        onUnbind: async (b) => { setBinding(await unbindItems(sess.sessionId, [b.ref])); },
      });
      if (!picked?.length) return;
      setBinding(await bindPicked(sess.sessionId, sess.cwd, picked));
    } catch (e) {
      toast(String((e as Error)?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const unbind = async (ref: string): Promise<void> => {
    setBinding(await unbindItems(sess.sessionId, [ref]));
  };

  if (!sess.sessionId) {
    return <div style={{ ...S.muted, padding: "8px 0" }}>{t("ch.rule.noSession")}</div>;
  }
  const items = binding?.items || [];
  return (
    <div>
      <Section title={t("ch.rule.boundTitle", { count: items.length })} right={<Btn small primary onClick={() => void bindMore()} disabled={busy}>＋ {t("ch.rule.bindMore")}</Btn>}>
        {items.length === 0 ? <div style={{ ...S.muted, padding: "4px 0" }}>{t("ch.rule.noneBound")}</div> : items.map((it) => (
          <ItemRow
            key={it.ref}
            onClick={() => openBoundItem(it)}
            onRemove={() => void unbind(it.ref)}
          >
            <span style={{ fontFamily: "var(--font-mono)" }}>{it.ref}</span>
            <span style={{ color: "var(--text-dim)" }}> {it.title || ""}</span>
          </ItemRow>
        ))}
      </Section>
    </div>
  );
}

export function BindingFace() {
  // dialogs-slot faces are mounted always; the gate decides whether this one is open.
  const gate = useGate(BINDING_KEY, "float");
  if (!gate) return null;
  return (
    <FloatShell title={t("ch.rule.bindingTitle")} floatKey={BINDING_KEY} width={520} height={380} onClose={() => closePanel(BINDING_KEY)}>
      <BindingPanel compact />
    </FloatShell>
  );
}

/* ───────────────────────── RulePanel ───────────────────────── */

export function RulePanel(p: { scopeCwd?: string; compact?: boolean }) {
  const cwd = p.scopeCwd || ruleScopeCwd || currentSession().cwd;
  const sess = useMemo(() => currentSession(), []);
  const [resolved, setResolved] = useState<ResolvedRuleInfo | null>(null);
  const [scopeKind, setScopeKind] = useState<"repo" | "meta" | "workspace">("repo");
  const [scopeKey, setScopeKey] = useState(cwd);
  const [rule, setRule] = useState<CommitRule | null>(null);
  const [testLine, setTestLine] = useState("");
  const [preview, setPreview] = useState<string>("");
  const [saveErr, setSaveErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = (): void => {
    void resolveRule(cwd, sess.sessionId).then((r) => {
      setResolved(r);
      // The scope selector preselects where the rule actually resolves from.
      const from = r?.resolvedFrom || cwd;
      const kind = r?.kind === "meta" ? "meta" : r?.kind === "workspace" ? "workspace" : "repo";
      setScopeKind(kind);
      setScopeKey(from === "default" ? cwd : from);
      setRule(r?.rule || null);
    });
  };
  useEffect(() => { load(); }, [cwd, sess.sessionId]);

  const patch = (over: Partial<CommitRule>): void => {
    setRule((prev) => ({ ...(prev || ({} as CommitRule)), ...over }));
  };

  const save = async (): Promise<void> => {
    if (!rule) return;
    if (!scopeKey) {
      // Without a scope the server can only answer 400 "scope is required"; say it here.
      setSaveErr(t("ch.rule.noScope"));
      return;
    }
    setBusy(true);
    setSaveErr("");
    try {
      const r = await saveRule(scopeKey, scopeKind, rule);
      if (!r.ok) setSaveErr(r.error || "save failed");
      else load();
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async (): Promise<void> => {
    const out = await previewCommit(cwd, sess.sessionId, testLine || "fix: sample subject");
    setPreview(String(out?.message ?? ""));
  };

  const testPattern = (): boolean | null => {
    const pat = rule?.pattern;
    if (!pat || !testLine.trim()) return null;
    try {
      return new RegExp(pat).test(testLine.split("\n")[0]);
    } catch {
      return null;
    }
  };

  if (!rule) {
    return <div style={{ ...S.muted, padding: "8px 0" }}>{t("ch.common.loading")}</div>;
  }
  const patternHit = testPattern();
  const ruleEnabled = rule.enabled === true;
  // Examples follow the session's real bound items; the #123 placeholder keeps the
  // preset row meaningful when nothing is bound yet.
  const boundItems: PolicyItem[] = (resolved?.items || []).filter((i) => i && i.ref);
  const sampleItems: PolicyItem[] = boundItems.length ? boundItems : [SAMPLE_POLICY_ITEM];

  /** Fill the test input + preview from the CURRENT (possibly unsaved) rule and the bound items.
   *  The full message goes in (the test box wraps), so layouts that put refs on their own
   *  lines are visible; `inline` stays one line because the layout asks for it. */
  const generateExample = (): void => {
    const msg = exampleCommitMessage(rule, sampleItems);
    setTestLine(msg);
    setPreview(msg);
  };

  return (
    <div>
      <Section title={t("ch.rule.resolveTitle")}>
        <div style={{ ...S.dim, fontSize: 11, padding: "2px 0" }}>
          {t("ch.rule.resolveFrom", { from: resolved?.resolvedFrom || "default" })}
          {resolved?.chain?.length ? ` · ${t("ch.rule.chain", { chain: resolved.chain.join(" → ") })}` : ""}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4 }}>
          <Select
            value={scopeKind}
            onChange={(v) => {
              const kind = v as "repo" | "meta" | "workspace";
              setScopeKind(kind);
              setScopeKey(kind === "repo" ? (resolved?.repoKey || cwd) : kind === "meta" ? sess.cwd : cwd);
            }}
            options={[
              { value: "repo", label: t("ch.rule.scopeRepo") },
              { value: "meta", label: t("ch.rule.scopeMeta", { cwd: sess.cwd ? sess.cwd.split("/").pop() || sess.cwd : "—" }) },
              { value: "workspace", label: t("ch.rule.scopeWorkspace") },
            ]}
          />
          <span style={{ ...S.dim, fontSize: 10.5, fontFamily: "var(--font-mono)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{scopeKey || t("ch.rule.noScope")}</span>
        </div>
      </Section>

      <Section title={t("ch.rule.behaviorTitle")}>
        <div style={rowStyle()}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
            <input type="checkbox" checked={ruleEnabled} onChange={(e) => patch({ enabled: e.target.checked })} style={{ accentColor: "var(--accent)" }} />
            {t("ch.rule.enabled")}
          </label>
          <span style={{ flex: 1 }} />
          <Select value={rule.mode} onChange={(v) => patch({ mode: v as CommitRule["mode"] })} options={[
            { value: "off", label: "off" },
            { value: "warn", label: "warn" },
            { value: "require", label: "require" },
          ]} style={{ width: 110 }} />
        </div>
        <div style={{ ...S.dim, fontSize: 10.5, padding: "2px 0 4px", lineHeight: 1.5 }}>{t("ch.rule.enabledHint")}</div>
        <div style={rowStyle()}>
          <span style={{ width: 76, ...S.label }}>{t("ch.rule.template")}</span>
          <Input value={rule.template} onChange={(v) => patch({ template: v })} style={{ flex: 1 }} />
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", padding: "0 0 2px 84px" }}>
          {TEMPLATE_VARS.map((v) => (
            <button
              key={v}
              type="button"
              title={t("ch.rule.insertVar")}
              onClick={() => patch({ template: `${rule.template || ""}{${v}}` })}
              style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-muted)", borderRadius: 8, fontSize: 10, fontFamily: "var(--font-mono)", cursor: "pointer", padding: "1px 7px" }}
            >{"{" + v + "}"}</button>
          ))}
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", padding: "2px 0 4px 84px" }}>
          <span style={{ ...S.dim, fontSize: 10 }}>{t("ch.rule.presets")}</span>
          {TEMPLATE_PRESETS.map((p) => {
            const example = expandCommitTemplate(p.template, commitTemplateVars(sampleItems[0])).trim();
            return (
              <button
                key={p.template}
                type="button"
                title={`${p.template}${p.desc ? " · " + t(p.desc) : ""}`}
                onClick={() => patch({ template: p.template })}
                style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", borderRadius: 8, fontSize: 10, fontFamily: "var(--font-mono)", cursor: "pointer", padding: "1px 7px", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}
              >{example || p.label}</button>
            );
          })}
        </div>
        <div style={rowStyle()}>
          <span style={{ width: 76, ...S.label }}>{t("ch.rule.layout")}</span>
          <Select value={rule.layout} onChange={(v) => patch({ layout: v })} options={LAYOUTS.map((l) => ({ value: l, label: t(`ch.rule.layout.${l}`) }))} style={{ width: 130 }} />
          <span style={{ flex: 1 }} />
          {rule.layout === "trailer" ? (
            <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <span style={{ ...S.label, width: "auto" }}>{t("ch.rule.trailerKey")}</span>
              <Input value={rule.trailerKey || "Refs"} onChange={(v) => patch({ trailerKey: v })} style={{ width: 90 }} />
            </span>
          ) : null}
        </div>
        <div style={rowStyle()}>
          <span style={{ width: 76, ...S.label }}>{t("ch.rule.pattern")}</span>
          <Input value={rule.pattern} onChange={(v) => patch({ pattern: v })} style={{ flex: 1 }} placeholder={t("ch.rule.patternAuto")} />
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "flex-start", padding: "2px 0 2px 84px" }}>
          <TextArea value={testLine} onChange={setTestLine} rows={2} placeholder={t("ch.rule.testPlaceholder")} style={{ flex: 1 }} />
          <span style={{ fontSize: 12, width: 16, textAlign: "center" }}>{patternHit === null ? "" : patternHit ? "✓" : "✗"}</span>
          <Btn small onClick={() => void runPreview()}>{t("ch.rule.previewBtn")}</Btn>
          <Btn small onClick={() => patch({ pattern: YUNXIAO_PATTERN })} title={t("ch.rule.yunxiaoFillTitle")}>{t("ch.rule.yunxiaoFill")}</Btn>
        </div>
        <div style={{ ...S.dim, fontSize: 10, padding: "0 0 4px 84px", lineHeight: 1.5 }}>{t("ch.rule.yunxiaoAlign")}</div>
        {preview ? (
          <pre style={{ margin: "4px 0 0 84px", padding: "6px 8px", background: "var(--bg-hover)", borderRadius: 6, fontSize: 10.5, fontFamily: "var(--font-mono)", whiteSpace: "pre-wrap" as const, color: "var(--text-muted)" }}>{preview}</pre>
        ) : null}
        <div style={rowStyle()}>
          <span style={{ width: 76, ...S.label }}>{t("ch.rule.allowPrefixes")}</span>
          <Input
            value={(rule.allowPrefixes || []).join(", ")}
            onChange={(v) => patch({ allowPrefixes: v.split(/[,]/).map((s) => s.trim()).filter(Boolean) })}
            style={{ flex: 1 }}
            placeholder="release-, chore(release)"
          />
        </div>
        <div style={{ ...S.dim, fontSize: 10, padding: "0 0 4px 84px" }}>{t("ch.rule.allowPrefixesHint")}</div>
        <div style={{ display: "flex", gap: 12, alignItems: "center", padding: "2px 0", marginLeft: 84 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, cursor: "pointer" }}>
            <input type="checkbox" checked={rule.allowAutoCommits !== false} onChange={(e) => patch({ allowAutoCommits: e.target.checked })} style={{ accentColor: "var(--accent)" }} />
            {t("ch.rule.allowAutoCommits")}
          </label>
          {rule.mode === "require" ? (
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, cursor: "pointer" }} title={t("ch.rule.requireNeedsSessionTitle")}>
              <input type="checkbox" checked={rule.requireNeedsSession === false} onChange={(e) => patch({ requireNeedsSession: !e.target.checked })} style={{ accentColor: "var(--accent)" }} />
              {t("ch.rule.requireNeedsSessionOff")}
            </label>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6, marginLeft: 84 }}>
          <Btn small primary onClick={() => void save()} disabled={busy}>{t("ch.rule.save")}</Btn>
          <Btn small onClick={load}>{t("ch.common.retry")}</Btn>
          <Btn small onClick={generateExample} title={t("ch.rule.generateTitle")}>{t("ch.rule.generate")}</Btn>
          {saveErr ? <span style={{ color: "var(--text)", fontSize: 11 }}>⚠ {saveErr}</span> : null}
        </div>
        <div style={{ ...S.dim, fontSize: 10, margin: "2px 0 0 84px" }}>
          {boundItems.length
            ? t("ch.rule.exampleUsing", { items: sampleItems.slice(0, 3).map((i) => i.ref).join(" ") + (sampleItems.length > 3 ? " …" : "") })
            : t("ch.rule.examplePlaceholder", { ref: SAMPLE_POLICY_ITEM.ref })}
        </div>
      </Section>

      <HookSection cwd={cwd} resolved={resolved} />
    </div>
  );
}

/* ───────────────────────── hook install surface (§9.2 hook row) ───────────────────────── */

export function HookSection(p: { cwd: string; resolved?: ResolvedRuleInfo | null }) {
  const [watch, setWatch] = useState<{ available: boolean; repos: Array<{ path: string; repoRoot: string | null }>; reason?: string }>({ available: false, repos: [] });
  const [statuses, setStatuses] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState(false);
  const sess = useMemo(() => currentSession(), []);

  const load = (): void => {
    void loadProjectSettings(p.cwd, sess.sessionId).then((d) => {
      if (d) {
        setWatch({ available: d.watch?.available === true, repos: d.watch?.repos || [], reason: d.watch?.reason });
        const map: Record<string, any> = {};
        for (const h of d.hooks || []) map[h.repoRoot || h.path] = h.status;
        setStatuses(map);
      }
    });
  };
  useEffect(() => { load(); }, [p.cwd, sess.sessionId]);

  const installOne = async (repoRoot: string): Promise<void> => {
    setBusy(true);
    try {
      await hookInstall(repoRoot);
      load();
    } finally {
      setBusy(false);
    }
  };
  const uninstallOne = async (repoRoot: string): Promise<void> => {
    setBusy(true);
    try {
      const r = await hookUninstall(repoRoot);
      if (r?.code === "modified") {
        await hookUninstall(repoRoot, { force: true });
      }
      load();
    } finally {
      setBusy(false);
    }
  };
  const installAll = async (): Promise<void> => {
    setBusy(true);
    try {
      const roots = watch.repos.map((r) => r.repoRoot || r.path);
      await hookInstallMany(roots);
      load();
    } finally {
      setBusy(false);
    }
  };
  const uninstallAll = async (): Promise<void> => {
    setBusy(true);
    try {
      const roots = watch.repos.map((r) => r.repoRoot || r.path).filter((r) => statuses[r]?.installed);
      if (roots.length) await hookUninstallMany(roots);
      load();
    } finally {
      setBusy(false);
    }
  };

  const badgeOf = (st: any): { text: string; color: string } => {
    if (!st || !st.repo) return { text: t("ch.rule.hookNonGit"), color: "var(--text-dim)" };
    if (!st.installed) return { text: t("ch.rule.hookOff"), color: "var(--text-dim)" };
    if (st.chainNeedsManualRestore) return { text: t("ch.rule.hookManual"), color: "var(--text)" };
    if (st.outdated) return { text: t("ch.rule.hookOutdated"), color: "var(--text)" };
    return { text: t("ch.rule.hookOn"), color: "var(--ok, #22c55e)" };
  };

  return (
    <Section
      title={t("ch.rule.hookTitle")}
      right={
        <span style={{ display: "flex", gap: 6 }}>
          <Btn small onClick={() => void installAll()} disabled={busy || !watch.available || watch.repos.length === 0}>{t("ch.rule.hookInstallAll")}</Btn>
          <Btn small onClick={() => void uninstallAll()} disabled={busy || !watch.repos.some((r) => statuses[r.repoRoot || r.path]?.installed)}>{t("ch.rule.hookUninstallAll")}</Btn>
          <Btn small onClick={load} title={t("ch.common.retry")}>⟳</Btn>
        </span>
      }
    >
      {!watch.available ? (
        <div style={{ ...S.muted, padding: "2px 0" }}>{t("ch.rule.hookNoWatch", { reason: watch.reason || "" })}</div>
      ) : watch.repos.length === 0 ? (
        <div style={{ ...S.muted, padding: "2px 0" }}>{t("ch.rule.hookNoRepos")}</div>
      ) : watch.repos.slice(0, 30).map((r) => {
        const root = r.repoRoot || r.path;
        const st = statuses[root];
        const badge = badgeOf(st);
        return (
          <ItemRow key={r.path} onClick={undefined}>
            <span style={{ fontFamily: "var(--font-mono)" }}>{r.path.split("/").pop() || r.path}</span>
            <span style={{ color: badge.color, fontSize: 10.5 }}>{badge.text}</span>
            <span style={{ flex: 1 }} />
            {r.repoRoot ? (
              st?.installed ? (
                <Btn small onClick={() => void uninstallOne(root)} disabled={busy}>{t("ch.rule.hookRemove")}</Btn>
              ) : (
                <Btn small onClick={() => void installOne(root)} disabled={busy || st?.repo === false}>{t("ch.rule.hookAdd")}</Btn>
              )
            ) : (
              <span style={{ ...S.dim, fontSize: 10 }}>{t("ch.rule.hookTrackOnly")}</span>
            )}
          </ItemRow>
        );
      })}
    </Section>
  );
}

/* ───────────────────────── floating faces (dialogs slot) ───────────────────────── */

export function RuleFace() {
  const [cwd, setCwd] = useState(ruleScopeCwd || currentSession().cwd);
  useEffect(() => onRuleScopeChange(() => setCwd(ruleScopeCwd || currentSession().cwd)), []);
  // dialogs-slot faces are mounted always; the gate decides whether this one is open.
  // (All hooks run before the gate: conditional hooks would break the render order.)
  const gate = useGate(RULE_KEY, "float");
  if (!gate) return null;
  return (
    <FloatShell title={t("ch.rule.panelTitle")} floatKey={RULE_KEY} width={680} height={560} onClose={() => closePanel(RULE_KEY)}>
      <div style={{ padding: "4px 2px" }}>
        <BindingPanel compact />
        <div style={{ borderTop: "1px solid var(--border)", margin: "6px 0" }} />
        <RulePanel scopeCwd={cwd} compact />
      </div>
    </FloatShell>
  );
}
