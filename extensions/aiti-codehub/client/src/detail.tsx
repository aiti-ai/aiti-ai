/**
 * Work item detail dialog (floating). Opened from the list/recent/hub via openWorkItem().
 */
import { useEffect, useRef, useState, t } from "./host-shim";
import { closePanel, openFloat, useGate } from "../../../_shared/ext-float-dock-lite";
/* In-page confirm (never window.confirm): a git write must be an explicit choice. */
import { uiConfirm } from "../../../_shared/ui-dialogs";
import { addDiscussionComment, addPullRequestComment, addWorkItemComment, archiveWorkItem, deleteWorkItem, getActivity, getWorkItem, markUsage, mergePullRequest, setPullRequestState, updateWorkItem, type Activity, type Repo, type Scope, type WorkItem } from "./api";
import { aliasOf, loadConfig, platformLabelOf } from "./store";
import { apiUrl, currentCwd, extSvc, setComposer, stageNewSession } from "./host-shim";
import { isBound, isPicked, submitPick, usePickMode } from "./workitem-picker";
import { formatBranchName, formatWorkItemText } from "../../server/format.ts";
import { Btn, clip, ErrBox, FloatShell, friendlyError, fmtTime, Ic, ICONS, Input, S, Spinner, StateBadge, Tag, toast, useLocaleTick } from "./ui";
import { fileIdentifierOf, fileProxyUrl, RichBody } from "./rich";
import { DETAIL_KEY, SETTINGS_KEY } from "./keys";

export interface DetailTarget {
  provider: string;
  scope: Scope;
  /** List row or a stub from recents; the full item is fetched on open. */
  item: WorkItem;
  /** What the provider allows for this item; absent in surfaces that do not know it. */
  caps?: { comment?: boolean; update?: boolean; archive?: boolean; delete?: boolean };
}

let target: DetailTarget | null = null;
const listeners = new Set<() => void>();

export function openWorkItem(tgt: DetailTarget): void {
  target = tgt;
  for (const l of listeners) {
    try { l(); } catch { /* ignore */ }
  }
  openFloat(DETAIL_KEY);
}

function useTarget(): DetailTarget | null {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return target;
}

export function WorkItemDetailFace() {
  const gate = useGate(DETAIL_KEY, "float");
  useLocaleTick();
  const tgt = useTarget();
  if (!gate || !tgt) return null;
  return (
    <FloatShell title={`#${tgt.item.key} ${tgt.item.title}`} floatKey={DETAIL_KEY} width={860} height={660} onClose={() => closePanel(DETAIL_KEY)}>
      <DetailBody key={`${tgt.provider}:${tgt.scope.id}:${tgt.item.id}`} target={tgt} />
    </FloatShell>
  );
}

/** Detail body, shared by the detail float and the picker overlay (pass
 * onBack there). While a pick is active the toolbar gains a primary Select. */
export function DetailBody(p: { target: DetailTarget; onBack?: () => void }) {
  useLocaleTick();
  const picking = usePickMode();
  const { provider, scope, item: stub } = p.target;
  const [item, setItem] = useState<WorkItem | null>(null);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [kind, setKind] = useState<"all" | "comment" | "event">("all");
  const [caps, setCaps] = useState<{ activities: boolean; timelineIncludesComments: boolean } | null>(null);
  const [partial, setPartial] = useState<{ comments?: string; activities?: string }>({});
  const [platformNote, setPlatformNote] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [usage, setUsage] = useState<any>(null);
  const [commentText, setCommentText] = useState("");
  const [editing, setEditing] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editForm, setEditForm] = useState({ title: "", status: "", priority: "", labels: "", assignees: "", ac: "" });
  const aliveRef = useRef(true);

  const itemKind = stub.kind === "pr" || stub.kind === "discussion" ? stub.kind : undefined;
  const repoOfScope = (): Repo => ({ id: scope.id, name: scope.id.split("/").pop() || scope.id, path: scope.id });
  const canComment = (!!itemKind && scope.kind === "repo") || (!itemKind && p.target.caps?.comment === true);
  const canUpdate = !itemKind && p.target.caps?.update === true;
  const canArchive = !itemKind && p.target.caps?.archive === true;
  const canDelete = !itemKind && p.target.caps?.delete === true;

  async function load(refresh = false): Promise<void> {
    setLoading(true);
    setErr(null);
    setPartial({});
    setPlatformNote(null);
    try {
      const [a, b] = await Promise.all([
        getWorkItem(provider, scope, stub.id, itemKind),
        getActivity(provider, scope, stub.id, refresh, itemKind),
      ]);
      if (!aliveRef.current) return;
      setItem(a.item);
      setUsage(a.usage || null);
      setActivities(b.activities || []);
      setCaps(b.capabilities || null);
      setPartial(b.partial || {});
      setPlatformNote(b.platformNote || null);
      setTruncated(!!b.truncated);
    } catch (e) {
      if (aliveRef.current) setErr(friendlyError(e));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    aliveRef.current = true;
    void load();
    return () => { aliveRef.current = false; };
  }, []);

  async function templates(): Promise<{ paste: string; ai: string; branch: string }> {
    try {
      const c = await loadConfig();
      return (c as any)?.global?.templates || { paste: "#{id} {type} {title}", ai: "#{id} {type} {title}", branch: "{type}_{id}" };
    } catch {
      return { paste: "#{id} {type} {title}", ai: "#{id} {type} {title}", branch: "{type}_{id}" };
    }
  }

  async function copyMessage(): Promise<void> {
    if (!item) return;
    const tpl = await templates();
    await clip(formatWorkItemText(item, platformLabelOf(provider), tpl.paste, aliasOf(provider)));
    const u = await markUsage(provider, item.id, "paste").catch(() => null);
    if (u?.usage) setUsage(u.usage);
  }

  async function writeCommit(): Promise<void> {
    if (!item) return;
    const cwd = currentCwd();
    if (!cwd) { toast(t("ch.detail.needWorkspace")); return; }
    const tpl = await templates();
    const message = formatWorkItemText(item, platformLabelOf(provider), tpl.paste, aliasOf(provider));
    const svc = extSvc<{ open?: (p: { cwd?: string; message: string }) => boolean | Promise<boolean> }>("aiti-folder.commit");
    if (svc && typeof svc.open === "function") {
      const ok = await svc.open({ cwd, message });
      if (ok) {
        const u = await markUsage(provider, item.id, "paste").catch(() => null);
        if (u?.usage) setUsage(u.usage);
        toast(t("ch.detail.commitWritten"));
        return;
      }
    }
    await clip(message);
    toast(t("ch.detail.commitSvcMissing"));
  }

  async function createBranch(): Promise<void> {
    if (!item) return;
    const cwd = currentCwd();
    if (!cwd) { toast(t("ch.detail.needWorkspace")); return; }
    const tpl = await templates();
    const name = formatBranchName(item, platformLabelOf(provider), tpl.branch, aliasOf(provider));
    /* git write: show the exact branch name (taken from the template) before touching the repo. */
    const confirmed = await uiConfirm({
      title: t("ch.detail.branchConfirmTitle"),
      message: t("ch.detail.branchConfirm", { name }),
      detail: cwd,
      confirmText: t("ch.detail.branchConfirmYes"),
    });
    if (!confirmed) return;
    setBusy("branch");
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-git-ops/git/branch-create"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, name }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d?.ok) {
        toast(d?.error || t("ch.detail.branchFail", { code: r.status }));
        return;
      }
      setBranch(name);
      const u = await markUsage(provider, item.id, "branch", name).catch(() => null);
      if (u?.usage) setUsage(u.usage);
      toast(t("ch.detail.branchCreated", { name }));
    } finally {
      setBusy(null);
    }
  }

  /** Fill the composer (never sends). `delayMs` waits out a host remount — the
   * new-session flow remounts the composer on setCwd, so the write lands one tick later.
   * `fallback` is what the clipboard receives when no composer service is present. */
  function fillComposer(text: string, delayMs = 0, fallback = text): void {
    const put = (): void => { if (!setComposer(text)) void clip(fallback); };
    if (delayMs > 0) setTimeout(put, delayMs);
    else put();
  }

  /** Keep the composer lean: long bodies and image/attachment payloads are persisted
   * into the workspace and referenced via @path. Returns the reference, `inline` when
   * the text fits, or `failed` (the caller falls back to the inline text). */
  async function persistNote(
    it: WorkItem,
    text: string,
  ): Promise<{ status: "note"; ref: string } | { status: "inline" } | { status: "failed" }> {
    const cwd = currentCwd();
    if (!cwd) return { status: "inline" };
    const imgRefs = (it.images || [])
      .map((src) => ({ src, fileId: fileIdentifierOf(src) }))
      .filter((r): r is { src: string; fileId: string } => !!r.fileId);
    const attFiles = (it.attachments || []).map((a) => ({ fileId: a.id, name: a.name, kind: "attachment" }));
    const files = [
      ...imgRefs.map((r, i) => ({ fileId: r.fileId, src: r.src, name: `image-${i + 1}.png`, kind: "image" })),
      ...attFiles,
    ];
    const heavy = files.length > 0 || text.length > 1500;
    if (!heavy) return { status: "inline" };
    const r = await fetch(apiUrl("/api/extensions/aiti-codehub/note"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider,
        cwd,
        id: it.key || it.id,
        title: it.title || `${it.type} ${it.key}`,
        text,
        files,
      }),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d?.ok) {
      toast(d?.error || t("ch.detail.noteFail", { err: String(d?.error || r.status) }));
      return { status: "failed" };
    }
    toast(t("ch.detail.noteSaved", { path: String(d.relPath) }));
    return { status: "note", ref: `@${String(d.relPath)}` };
  }

  /** Stage the work item into a composer without sending. Current session and new
   * session share one path: same note persistence, same inline fallback, same usage mark. */
  async function stageItem(kind: "current" | "new"): Promise<void> {
    if (!item) return;
    const cwd = currentCwd();
    const tpl = await templates();
    let text = formatWorkItemText(item, platformLabelOf(provider), tpl.ai, aliasOf(provider));
    if (kind === "new") {
      /* Trailing platform URL — the same link the Open button opens. */
      const url = item.webUrl || stub.webUrl;
      if (url) text += `\n\n${url}`;
    }
    if (kind === "new") {
      if (!cwd) { toast(t("ch.detail.needWorkspace")); return; }
      if (!stageNewSession(cwd)) {
        /* Old host without pi-web.newSession: still never auto-creates a session —
         * fill whatever composer is present and let the user pick the target. */
        fillComposer(text);
        toast(t("ch.detail.newPrepared"));
        return;
      }
    }
    setBusy("note");
    try {
      const prepared = await persistNote(item, text);
      fillComposer(prepared.status === "note" ? prepared.ref : text, kind === "new" ? 120 : 0, text);
      if (prepared.status !== "note") {
        toast(t(kind === "new" ? "ch.detail.newPrepared" : "ch.detail.composerFilled"));
      }
      const u = await markUsage(provider, item.id, "ai").catch(() => null);
      if (u?.usage) setUsage(u.usage);
    } finally {
      setBusy(null);
    }
  }

  function openWeb(): void {
    const url = item?.webUrl || stub.webUrl;
    if (!url) { toast(t("ch.detail.noWebUrl")); return; }
    try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* ignore */ }
  }

  async function sendComment(): Promise<void> {
    const text = commentText.trim();
    if (!text) return;
    setBusy("comment");
    try {
      if (itemKind === "pr") await addPullRequestComment(provider, repoOfScope(), stub.id, text);
      else if (itemKind === "discussion") await addDiscussionComment(provider, repoOfScope(), stub.id, text);
      else await addWorkItemComment(provider, scope, stub.id, text);
      setCommentText("");
      toast(t("ch.pr.commentDone"));
      await load(true);
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  function startEdit(): void {
    if (!item) return;
    setEditForm({
      title: item.title || "",
      status: item.status || "",
      priority: item.priority || "",
      labels: (item.tags || []).join(", "),
      assignees: (item.assignees || (item.assignee ? [item.assignee] : [])).join(", "),
      ac: (item.acceptanceCriteria || []).map((row) => row.text).join("\n"),
    });
    setEditing(true);
  }

  async function archiveItem(): Promise<void> {
    if (!item) return;
    const confirmed = await uiConfirm({
      title: t("ch.wi.archiveConfirmTitle"),
      message: t("ch.wi.archiveConfirm", { key: item.key }),
      confirmText: t("ch.wi.archive"),
    });
    if (!confirmed) return;
    setBusy("archive");
    try {
      await archiveWorkItem(provider, scope, item.id);
      toast(t("ch.wi.archived"));
      setItem(null);
      if (p.onBack) p.onBack();
      else closePanel(DETAIL_KEY);
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  async function removeItem(): Promise<void> {
    if (!item) return;
    const confirmed = await uiConfirm({
      title: t("ch.wi.deleteConfirmTitle"),
      message: t("ch.wi.deleteConfirm", { key: item.key }),
      confirmText: t("ch.wi.delete"),
    });
    if (!confirmed) return;
    setBusy("delete");
    try {
      await deleteWorkItem(provider, scope, item.id);
      toast(t("ch.wi.deleted"));
      setItem(null);
      if (p.onBack) p.onBack();
      else closePanel(DETAIL_KEY);
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  async function saveEdit(): Promise<void> {
    if (!item) return;
    setEditBusy(true);
    try {
      const split = (value: string): string[] => value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      await updateWorkItem(provider, scope, item.id, {
        title: editForm.title.trim() || undefined,
        status: editForm.status.trim() || undefined,
        priority: editForm.priority.trim() || null,
        labels: split(editForm.labels),
        assignees: split(editForm.assignees),
        acceptanceCriteria: editForm.ac.split(/\n/).map((s) => s.trim()).filter(Boolean),
      });
      setEditing(false);
      toast(t("ch.wi.updated"));
      await load(true);
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      setEditBusy(false);
    }
  }

  async function mergePr(): Promise<void> {
    if (!item) return;
    const confirmed = await uiConfirm({
      title: t("ch.pr.mergeConfirmTitle"),
      message: t("ch.pr.mergeConfirm", { key: item.key }),
      confirmText: t("ch.pr.merge"),
    });
    if (!confirmed) return;
    setBusy("merge");
    try {
      await mergePullRequest(provider, repoOfScope(), item.id);
      toast(t("ch.pr.mergeDone"));
      await load(true);
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  async function togglePrState(): Promise<void> {
    if (!item) return;
    const next: "open" | "closed" = item.state === "closed" ? "open" : "closed";
    setBusy("state");
    try {
      await setPullRequestState(provider, repoOfScope(), item.id, next);
      toast(t(next === "open" ? "ch.pr.reopenDone" : "ch.pr.closeDone"));
      await load(true);
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  const it = item || stub;

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
      <div style={{ display: "flex", gap: 6, padding: "4px 14px 8px", flexWrap: "wrap", alignItems: "center", borderBottom: "1px solid var(--border, #3a3a3a)" }}>
        {p.onBack ? <Btn small onClick={() => p.onBack?.()}>{t("ch.pick.back")}</Btn> : null}
        {picking ? <Btn small primary disabled={(loading && !item) || isBound(it, provider)} onClick={() => void submitPick(it, provider)}>{isBound(it, provider) ? t("ch.pick.bound") : isPicked(it, provider) ? t("ch.pick.selected") : t("ch.pick.choose")}</Btn> : null}
        <Btn small primary onClick={() => void copyMessage()} title={t("ch.detail.copyTip")}><Ic paths={ICONS.copy} /> {t("ch.detail.copy")}</Btn>
        <Btn small onClick={() => void writeCommit()} title={t("ch.detail.writeCommitTip")}><Ic paths={ICONS.commit} /> {t("ch.detail.writeCommit")}</Btn>
        <Btn small onClick={() => void createBranch()} disabled={busy === "branch"} title={t("ch.detail.branchTip")}><Ic paths={ICONS.branch} /> {busy === "branch" ? t("ch.detail.branchCreating") : t("ch.detail.branchCreate")}</Btn>
        <span style={{ width: 1, height: 18, background: "var(--border, #3a3a3a)", margin: "0 2px" }} />
        {it.kind === "pr" && !it.pr?.merged ? (
          <>
            <Btn small onClick={() => void mergePr()} disabled={busy === "merge"}><Ic paths={ICONS.commit} /> {busy === "merge" ? t("ch.pr.merging") : t("ch.pr.merge")}</Btn>
            <Btn small onClick={() => void togglePrState()} disabled={busy === "state"}>{it.state === "closed" ? t("ch.pr.reopen") : t("ch.pr.close")}</Btn>
          </>
        ) : null}
        <Btn small onClick={() => void stageItem("current")} disabled={busy === "note"} title={t("ch.detail.sendCurrentTip")}><Ic paths={ICONS.send} /> {busy === "note" ? t("ch.detail.preparing") : t("ch.detail.sendCurrent")}</Btn>
        <Btn small onClick={() => void stageItem("new")} disabled={busy === "note"} title={t("ch.detail.sendNewTip")}><Ic paths={ICONS.robot} /> {busy === "note" ? t("ch.detail.preparing") : t("ch.detail.sendNew")}</Btn>
        <span style={{ flex: 1 }} />
        {usage?.sentToAIAt ? <Tag title={t("ch.wi.tagSentAI")}>{t("ch.detail.tagSentAI")}</Tag> : null}
        {usage?.pastedAt ? <Tag title={t("ch.wi.tagPasted")}>{t("ch.detail.tagWritten")}</Tag> : null}
        {branch || usage?.branch ? <Tag title={t("ch.detail.tagBranch")}>⎇ {branch || usage.branch}</Tag> : null}
        <Btn small onClick={openWeb} title={t("ch.detail.openWebTip")}><Ic paths={ICONS.external} /> {t("ch.common.open")}</Btn>
        <Btn small onClick={() => void load(true)} disabled={loading} title={t("ch.activity.refresh")}><Ic paths={ICONS.refresh} /></Btn>
        {canUpdate ? <Btn small onClick={() => (editing ? setEditing(false) : startEdit())}>{editing ? t("ch.common.cancel") : t("ch.wi.edit")}</Btn> : null}
        {canArchive ? <Btn small primary onClick={() => void archiveItem()} disabled={busy === "archive"}>{busy === "archive" ? t("ch.common.loading") : t("ch.wi.archive")}</Btn> : null}
        {canDelete ? <Btn small onClick={() => void removeItem()} disabled={busy === "delete"}>{busy === "delete" ? t("ch.common.loading") : t("ch.wi.delete")}</Btn> : null}
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "10px 16px 18px" }}>
        {loading && !item ? <Spinner /> : null}
        {err ? <ErrBox text={err} onRetry={() => void load()} onSetup={err === t("ch.err.authInvalid") ? () => openFloat(SETTINGS_KEY) : undefined} /> : null}

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
          <span style={{ fontSize: 15, fontWeight: 600, marginRight: 6 }}>#{it.key} {it.title}</span>
          <StateBadge state={it.state} status={it.status} />
          {it.kind === "pr" && it.pr ? (
            <>
              {it.pr.sourceBranch ? <Tag title={t("ch.pr.branches")}>{`${it.pr.sourceBranch} → ${it.pr.targetBranch || "?"}`}</Tag> : null}
              {it.pr.draft ? <Tag>{t("ch.pr.draft")}</Tag> : null}
              {it.pr.merged ? <Tag>{t("ch.pr.merged")}</Tag> : null}
              {it.pr.mergeable === false ? <Tag>{t("ch.pr.conflict")}</Tag> : null}
              {typeof it.pr.additions === "number" ? <Tag>{`+${it.pr.additions} −${it.pr.deletions || 0}`}</Tag> : null}
              {typeof it.pr.changedFiles === "number" ? <Tag>{t("ch.pr.changedFiles", { n: it.pr.changedFiles })}</Tag> : null}
              {typeof it.pr.commitCount === "number" ? <Tag>{t("ch.pr.commits", { n: it.pr.commitCount })}</Tag> : null}
            </>
          ) : null}
          {it.type ? <Tag>{it.type}</Tag> : null}
          {it.priority ? <Tag>P{it.priority}</Tag> : null}
          {it.assignee ? <Tag>@{it.assignee}</Tag> : null}
          {it.tags?.map((t) => <Tag key={t}>{t}</Tag>)}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8, marginBottom: 10 }}>
          <Field label={t("ch.detail.fieldScope")} value={`${scope.label}${scope.kind === "project" ? t("ch.detail.scopeProjectSuffix") : ""}`} />
          <Field label={t("ch.detail.fieldCreator")} value={it.creator || "—"} />
          <Field label={t("ch.detail.fieldCreatedAt")} value={fmtTime(it.createdAt) || "—"} />
          <Field label={t("ch.detail.fieldUpdatedAt")} value={fmtTime(it.updatedAt) || "—"} />
          {(it.extraFields || []).map((f) => <Field key={f.label} label={f.label} value={f.value} />)}
        </div>

        {it.attachments?.length ? (
          <>
            <div style={{ ...S.sectionTitle }}>{t("ch.detail.attachments", { n: it.attachments.length })}</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 10 }}>
              {it.attachments.map((a) => (
                <a key={a.id} href={fileProxyUrl(a.id, it.id, provider, true)} target="_blank" rel="noreferrer"
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--accent, #2563eb)", fontSize: 12, textDecoration: "none" }}>
                  <Ic paths={ICONS.external} /> {a.name}{a.size ? ` · ${Math.max(1, Math.round(a.size / 1024))} KB` : ""}
                </a>
              ))}
            </div>
          </>
        ) : null}

        <div style={{ ...S.sectionTitle }}>{t("ch.detail.description")}</div>
        {editing && canUpdate ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 5, marginBottom: 10 }}>
            <Input value={editForm.title} onChange={(v) => setEditForm({ ...editForm, title: v })} placeholder={t("ch.wi.newTitle")} />
            <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
              <Input value={editForm.status} onChange={(v) => setEditForm({ ...editForm, status: v })} placeholder={t("ch.wi.newStatus")} style={{ width: 130 }} />
              <Input value={editForm.priority} onChange={(v) => setEditForm({ ...editForm, priority: v })} placeholder={t("ch.wi.newPriority")} style={{ width: 110 }} />
              <Input value={editForm.labels} onChange={(v) => setEditForm({ ...editForm, labels: v })} placeholder={t("ch.wi.newLabels")} style={{ width: 140 }} />
              <Input value={editForm.assignees} onChange={(v) => setEditForm({ ...editForm, assignees: v })} placeholder={t("ch.wi.newAssignees")} style={{ width: 140 }} />
            </div>
            <textarea
              value={editForm.ac}
              onChange={(e: any) => setEditForm({ ...editForm, ac: e.target.value })}
              placeholder={t("ch.wi.newAc")}
              rows={3}
              style={{ width: "100%", boxSizing: "border-box", resize: "vertical", font: "inherit", fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border, #3a3a3a)", background: "var(--bg-input, transparent)", color: "inherit" }}
            />
            <div>
              <Btn small primary onClick={() => void saveEdit()} disabled={editBusy}>{editBusy ? t("ch.common.loading") : t("ch.common.save")}</Btn>
            </div>
          </div>
        ) : null}
        {it.description || it.descriptionHtml ? (
          <RichBody text={it.description} html={it.descriptionHtml} format={it.descriptionFormat} workitemId={it.id} instance={provider} />
        ) : (
          <div style={S.muted}>{t("ch.detail.noDescription")}</div>
        )}
        {it.images?.length && !it.descriptionHtml && it.descriptionFormat !== "markdown" ? (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            {it.images.map((src, i) => (
              <a key={src + i} href={src} target="_blank" rel="noreferrer" title={src}>
                <img src={src} alt={`image ${i + 1}`} referrerPolicy="no-referrer" loading="lazy" style={{ maxWidth: 260, maxHeight: 180, borderRadius: 6, border: "1px solid var(--border, #3a3a3a)" }} />
              </a>
            ))}
          </div>
        ) : null}

        <div style={{ ...S.sectionTitle, marginTop: 14 }}>{t("ch.activity.title", { n: activities.length })}</div>
        <div style={{ display: "flex", gap: 4, marginBottom: 8 }}>
          {([["all", "ch.activity.all"], ["comment", "ch.activity.comments"], ["event", "ch.activity.events"]] as const).map(([id, key]) => (
            <Btn key={id} small primary={kind === id} onClick={() => setKind(id)}>{t(key)}</Btn>
          ))}
        </div>
        {platformNote === "issues_removed" ? <ErrBox text={t("ch.activity.issuesRemoved")} /> : null}
        {partial.comments ? <ErrBox text={t("ch.activity.commentError", { err: partial.comments })} onRetry={() => void load(true)} /> : null}
        {partial.activities ? <ErrBox text={t("ch.activity.activityError", { err: partial.activities })} onRetry={() => void load(true)} /> : null}
        {caps && caps.activities === false && !platformNote ? <div style={S.muted}>{t("ch.activity.noActivity")}</div> : null}
        {activities.filter((a) => kind === "all" || a.kind === kind).length === 0 ? (
          <div style={S.muted}>{kind === "comment" ? t("ch.detail.noComments") : kind === "event" ? t("ch.activity.noEvents") : t("ch.activity.empty")}</div>
        ) : null}
        {activities.filter((a) => kind === "all" || a.kind === kind).map((a) => (
          <div key={a.id} style={{ padding: "7px 9px", border: "1px solid var(--border, #3a3a3a)", borderRadius: 7, marginBottom: 6 }}>
            <div style={{ display: "flex", gap: 8, ...S.dim, marginBottom: 3, flexWrap: "wrap" }}>
              <span style={{ color: "var(--accent, #2563eb)" }}>{activityLabel(a)}</span>
              <span style={{ color: "var(--text-muted, #bbb)" }}>{a.actor || "?"}</span>
              <span>{fmtTime(a.createdAt)}</span>
              {a.webUrl ? <a href={a.webUrl} target="_blank" rel="noreferrer" style={{ color: "var(--accent, #2563eb)" }}>{t("ch.common.open")}</a> : null}
            </div>
            {a.kind === "comment" ? (
              <RichBody text={a.body || ""} html={a.bodyHtml} format={a.bodyFormat} workitemId={it.id} instance={provider} />
            ) : (
              <>
                {a.body ? <div style={{ fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{a.body}</div> : null}
                {(a.fields || []).map((f, i) => (
                  <div key={`${f.label}-${i}`} style={{ fontSize: 12, marginTop: 2 }}>
                    <b>{f.label}</b>{f.oldValue ? `: ${f.oldValue} → ` : ": "}{f.newValue || "—"}
                  </div>
                ))}
              </>
            )}
          </div>
        ))}
        {truncated ? <div style={S.muted}>{t("ch.activity.truncated")}</div> : null}

        {canComment ? (
          <div style={{ marginTop: 12 }}>
            <div style={{ ...S.sectionTitle }}>{t("ch.pr.commentTitle")}</div>
            <textarea
              value={commentText}
              onChange={(e: any) => setCommentText(e.target.value)}
              placeholder={t("ch.pr.commentPlaceholder")}
              rows={3}
              style={{ width: "100%", boxSizing: "border-box", resize: "vertical", font: "inherit", fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border, #3a3a3a)", background: "var(--bg-input, transparent)", color: "inherit" }}
            />
            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
              <Btn small primary disabled={!commentText.trim() || busy === "comment"} onClick={() => void sendComment()}>
                {busy === "comment" ? t("ch.pr.commentSending") : t("ch.pr.commentSend")}
              </Btn>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function activityLabel(a: Activity): string {
  const key = `ch.activity.action.${a.action}`;
  const label = t(key);
  return label === key ? (a.rawAction || t("ch.activity.action.other")) : label;
}

function Field(p: { label: string; value: string }) {
  return (
    <div>
      <div style={{ ...S.label, marginBottom: 1 }}>{p.label}</div>
      <div style={{ fontSize: 12, wordBreak: "break-word" }}>{p.value}</div>
    </div>
  );
}
