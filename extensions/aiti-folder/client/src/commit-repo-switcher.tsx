/**
 * RepoSwitcher · the commit dialog's repository chip + dropdown (dialog header).
 *
 * Lists where to commit next without leaving the dialog, in priority order: sub-repositories of
 * the current repo (direct children carrying .git — the folder tree's nested-git scan, cached),
 * then sibling repositories around it (children of the parent directory and of the session cwd),
 * then the known working directories (recent session cwds, same source as the folder switcher),
 * then "Browse folder…" (shared directory picker). Picking only hands the directory to `onPick`:
 * the owner resolves it through the git-ops engine (refs → repo toplevel + dirty files) and swaps
 * the dialog; a false result keeps the picker open with the owner's error line.
 *
 * Popup placement follows folder-switcher's WorkspaceDropdown: position:fixed anchored to the
 * trigger rect, corrected for a transformed (float panel) ancestor, clamped to the viewport.
 *
 * useRepoSwitch (below) is the state behind the chip — one instance per commit surface (the manual
 * commit dialog and the group-commit plan share it).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { clampToViewport, fixedOrigin, zoomFactorOf } from "@aiti-ai/ext-shared/popup-anchor";
import { dedupeFetch } from "@aiti-ai/ext-shared/dedupe-fetch";
import { isDirectoryPickerTarget } from "@aiti-ai/ext-shared/directory-picker-dom";
import { createGitOpsApi } from "@aiti-ai/ext-shared/git-ops-client/api";
import { apiUrl, extSvc } from "./host-shim";
import { ct } from "./comp-i18n";
import { displayCwd, dirOf, IS_WIN, lastSeg, recentProjects } from "./lib";
import { CaretIcon, FolderIcon, PathLabel, PlusIcon } from "./icons";
import { DirectoryPicker } from "./directory-picker";
import { fetchNestedRepos, peekNestedRepos } from "./nested-git";
import { buildCommitRepoList, filterRepoList, repoKey, siblingScanDirs, type RepoListSection } from "./commit-repo-list";

const SECTION_LABEL: Record<RepoListSection["key"], string> = {
  sub: "git.repoSwitchSectionSub",
  sibling: "git.repoSwitchSectionSibling",
  cwd: "git.repoSwitchSectionCwd",
};
/** Filter box appears from this many candidate rows (same rule as the folder switcher's ≥8 projects). */
const FILTER_MIN_ROWS = 8;
/** Working-directory rows shown without a filter (a long-lived instance accumulates hundreds of session cwds);
 *  typing a filter searches the whole list and may show up to FILTER_MATCH_CAP matches. */
const CWD_DISPLAY_CAP = 30;
const FILTER_MATCH_CAP = 120;

/** Session cwd (authoritative = the session workspace); empty without a session / service. */
function sessionCwd(): string {
  try {
    const sess = extSvc<{ get?: () => { session?: { cwd?: string } | null } }>("pi-web.session");
    return sess?.get?.()?.session?.cwd || "";
  } catch { return ""; }
}

/** Home directory through the host-shared service (one request for every consumer), self-fetched fallback. */
function useHome(): string {
  const [home, setHome] = useState("");
  useEffect(() => {
    let alive = true;
    const svc = extSvc<{ ensure: () => Promise<string | null> }>("pi-web.home");
    const p = svc?.ensure
      ? svc.ensure()
      : dedupeFetch(apiUrl("/api/home")).then((r) => r.json()).then((d: any) => (d?.home as string) ?? null).catch(() => null);
    void p.then((dir) => { if (alive && dir) setHome(dir); });
    return () => { alive = false; };
  }, []);
  return home;
}

export interface CommitDirtyFile { xy: string; path: string }

interface SwitchedRepo { repo: string; files: CommitDirtyFile[]; branch: string | null }

/** Engine refs.dirtyFiles → dialog rows (blank / malformed entries dropped). */
export function dirtyRows(raw: unknown): CommitDirtyFile[] {
  return (Array.isArray(raw) ? raw : [])
    .map((f: any) => ({ xy: String(f?.xy || "  "), path: String(f?.path || "") }))
    .filter((f: CommitDirtyFile) => f.path);
}

export interface RepoSwitch {
  /** Repo the surface is acting on: the opener's root, or the switched repo. */
  root: string;
  branch: string | null;
  /** Dirty rows of `root`: the opener's live props, or the switched repo's refs snapshot. */
  files: CommitDirtyFile[];
  /** true while the surface is on the repo it was opened on. */
  isOrigin: boolean;
  /** A pick is being resolved through the engine. */
  switching: boolean;
  /** Last pick error (the browse dialog shows it while it is open). */
  error: string | null;
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  clearError: () => void;
  /** Resolve a picked directory through the engine (refs → toplevel), then act on that repo from now on. */
  switchTo: (dir: string) => Promise<boolean>;
}

/**
 * useRepoSwitch · the state behind RepoSwitcher for one commit surface (manual commit dialog,
 * group-commit plan). The opener's repo keeps whatever live props its host bar feeds it; a
 * switched repo starts from the refs snapshot taken at the switch and then follows the engine's
 * change topic (`aiti-git-ops:changed:*`, the same frames useFolderGit listens to), so an agent
 * writing in that repo shows up without polling. Switching back to the opener is `switched = null`,
 * so the surface's body key returns to the opener's root.
 */
export function useRepoSwitch(p: { root: string; files: CommitDirtyFile[]; branch?: string | null }): RepoSwitch {
  const api = useMemo(() => createGitOpsApi({ apiUrl }), []);
  const [switched, setSwitched] = useState<SwitchedRepo | null>(null);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const switchingRef = useRef(false);
  // The opener's repo is never a "switch": a pick that resolves back to it just resets.
  const cur: SwitchedRepo | null = switched && repoKey(switched.repo) !== repoKey(p.root) ? switched : null;
  const isOrigin = cur === null;
  const root = cur ? cur.repo : p.root;
  const rootRef = useRef(root);
  rootRef.current = root;

  const switchTo = useCallback(async (dir: string): Promise<boolean> => {
    if (switchingRef.current) return false;
    switchingRef.current = true;
    setSwitching(true);
    setError(null);
    try {
      const r = await api.refs(dir);
      if (r.status !== 200 || r.data?.ok === false) {
        setError(r.status === 400 ? ct("git.repoSwitchNotRepo", { path: dir }) : String(r.data?.error || "HTTP " + r.status));
        return false;
      }
      // refs answers with the toplevel: a sub-directory pick lands on its repo.
      const repo = String(r.data.repo || dir);
      if (repoKey(repo) === repoKey(rootRef.current)) return true;
      if (repoKey(repo) === repoKey(p.root)) { setSwitched(null); return true; }
      setSwitched({ repo, files: dirtyRows(r.data.dirtyFiles), branch: r.data.current ? String(r.data.current) : null });
      return true;
    } finally {
      switchingRef.current = false;
      setSwitching(false);
    }
  }, [api, p.root]);

  // Live rows for a switched repo: re-probe refs on each engine change frame for that repo.
  const switchedRepo = cur ? cur.repo : null;
  useEffect(() => {
    if (!switchedRepo) return;
    const svc = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
    if (!svc) return;
    return svc((f: any) => {
      if (!f || typeof f.repo !== "string" || repoKey(f.repo) !== repoKey(switchedRepo)) return;
      void api.refs(switchedRepo).then((r) => {
        if (r.status !== 200 || r.data?.ok === false) return;
        setSwitched((prev) => (prev && repoKey(prev.repo) === repoKey(switchedRepo)
          ? { repo: prev.repo, files: dirtyRows(r.data.dirtyFiles), branch: r.data.current ? String(r.data.current) : null }
          : prev));
      });
    }, ["aiti-git-ops:changed:*"]).off;
  }, [switchedRepo, api]);

  const clearError = useCallback(() => setError(null), []);
  return {
    root,
    branch: cur ? cur.branch : (p.branch ?? null),
    files: cur ? cur.files : p.files,
    isOrigin,
    switching,
    error,
    pickerOpen,
    setPickerOpen,
    clearError,
    switchTo,
  };
}

function handleRepoMenuKey(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
  const target = event.target as Element | null;
  const inText = Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || (target as HTMLElement).isContentEditable));
  if (inText && key !== "ArrowDown" && key !== "ArrowUp") return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'))
    .filter((el) => !el.hidden && !el.closest('[hidden], [aria-hidden="true"]'));
  if (items.length === 0) return;
  let next = 0;
  if (inText) {
    next = key === "ArrowDown" ? 0 : items.length - 1;
  } else {
    const activeEl = target?.closest?.('[role="menuitem"]') as HTMLElement | null;
    const current = activeEl ? items.indexOf(activeEl as HTMLButtonElement) : -1;
    if (key === "Home") next = 0;
    else if (key === "End") next = items.length - 1;
    else if (key === "ArrowDown") next = current >= 0 ? (current + 1) % items.length : 0;
    else next = current >= 0 ? (current - 1 + items.length) % items.length : items.length - 1;
  }
  event.preventDefault();
  event.stopPropagation();
  items[next].focus();
}

export function RepoSwitcher(p: {
  /** Repo the dialog is committing on right now (the chip). */
  current: string;
  branch?: string | null;
  /** Repo the dialog was opened on; offered as a "back to" row while the dialog is elsewhere. */
  origin?: string;
  /** Session cwd override (defaults to the pi-web.session service). */
  cwd?: string;
  /** The owner is resolving a pick (engine refs). */
  busy?: boolean;
  /** The owner's last pick error (kept visible inside the picker). */
  error?: string | null;
  /** Resolve + swap. true = the dialog switched (the picker closes); false keeps the picker open. */
  onPick: (path: string) => Promise<boolean>;
  onClearError?: () => void;
  /** The browse dialog opened / closed (the owner hides its own copy of the error meanwhile). */
  onPickerOpenChange?: (open: boolean) => void;
}) {
  const { current } = p;
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState<string[]>(() => peekNestedRepos(current) ?? []);
  const [sib, setSib] = useState<string[]>([]);
  const [cwds, setCwds] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [filter, setFilter] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const ddRef = useRef<HTMLDivElement | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);
  const home = useHome();

  // Scan on open: nested-git of the current repo (sub-repos, usually already cached by the tree)
  // and of the surrounding directories (siblings), plus the working-directory list. The repo scans
  // are metadata-only and settle in milliseconds, so they land on their own — a slow session list
  // (a long-lived instance carries thousands of sessions) never holds the sub / sibling rows back.
  // Each source degrades to [] on its own.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setScanning(true);
    setFilter("");
    const none: string[] = [];
    const scanDirs = siblingScanDirs(current, p.cwd || sessionCwd(), IS_WIN);
    void Promise.all([
      fetchNestedRepos(apiUrl, current).catch(() => none),
      ...scanDirs.map((d) => fetchNestedRepos(apiUrl, d).catch(() => none)),
    ]).then(([s, ...rest]) => {
      if (cancelled) return;
      setSub(s);
      setSib(rest.flat());
      setScanning(false);
    });
    void dedupeFetch(apiUrl("/api/sessions"), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => recentProjects(Array.isArray(d?.sessions) ? d.sessions : []).map((x) => x.root))
      .then((list) => { if (!cancelled) setCwds(list); })
      .catch(() => { /* keep the previous list */ });
    return () => { cancelled = true; };
    // p.cwd is a plain override read at open time (sessionCwd() is a service read, not a dep)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, current]);

  // Outside press closes the menu; the picker dialog portals to <body> and owns its own clicks.
  useEffect(() => {
    if (!open) return;
    const openedAt = Date.now();
    const onDown = (e: MouseEvent) => {
      if (Date.now() - openedAt < 150) return; // the opening click's own trailing mousedown
      const t = e.target as Node | null;
      if (t && wrapRef.current && wrapRef.current.contains(t)) return;
      if (isDirectoryPickerTarget(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setFilter(""); setOpen(false); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  useEffect(() => {
    if (!open || filterRef.current === null) return;
    if (window.matchMedia("(max-width: 640px)").matches) return; // no keyboard pop on phones
    filterRef.current.focus();
  }, [open]);

  // Place the fixed popup against the trigger rect on every render (list height changes follow);
  // identical placement bails so this never loops.
  useLayoutEffect(() => {
    const el = ddRef.current;
    const anchor = wrapRef.current;
    if (!el || !anchor) return;
    const a = anchor.getBoundingClientRect();
    const gap = 4, pad = 8;
    el.style.width = Math.min(340, window.innerWidth - pad * 2) + "px";
    const m = el.getBoundingClientRect();
    let left = a.left;
    let top = a.bottom + gap;
    const below = window.innerHeight - pad - top;
    const above = a.top - gap - pad;
    if (m.height > below && above > below) top = a.top - gap - m.height; // flip up when cramped
    const c = clampToViewport(left, top, m.width, m.height, pad);
    const o = fixedOrigin(el);
    const z = zoomFactorOf(el);
    const next = { left: (c.left - o.x) / z, top: (c.top - o.y) / z };
    setPos((cur) => (cur && cur.left === next.left && cur.top === next.top ? cur : next));
  });

  const backTo = p.origin && repoKey(p.origin) !== repoKey(current) ? p.origin : null;
  const sections = useMemo(() => {
    const q = filter.trim();
    return filterRepoList(buildCommitRepoList({
      current, subRepos: sub, siblingRepos: sib, cwds, isWin: IS_WIN,
      cwdLabel: (x) => displayCwd(x, home) || x,
    }), filter).map((s) => {
      const cap = s.key === "cwd" ? (q ? FILTER_MATCH_CAP : CWD_DISPLAY_CAP) : Infinity;
      return cap >= s.items.length ? { section: s, hidden: 0 } : { section: { ...s, items: s.items.slice(0, cap) }, hidden: s.items.length - cap };
    });
  }, [current, sub, sib, cwds, home, filter]);
  const total = sections.reduce((n, s) => n + s.section.items.length, 0);
  const showFilter = sub.length + sib.length + cwds.length + (backTo ? 1 : 0) >= FILTER_MIN_ROWS;

  const pick = (path: string) => { setOpen(false); setFilter(""); void p.onPick(path); };
  const setPicker = (open: boolean) => { setPickerOpen(open); p.onPickerOpenChange?.(open); };

  const row = (key: string, label: string, title: string, onClick: () => void, o: { hint?: string; folder?: boolean; accent?: boolean }) => (
    <button key={key} type="button" role="menuitem" title={title} onClick={onClick}
      style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "6px 10px", background: "var(--bg)",
        border: "none", borderBottom: "1px solid var(--border)", color: "var(--text-muted)", cursor: "pointer", textAlign: "left",
        fontSize: 11, fontFamily: "var(--font-mono)" }}>
      {o.folder ? <FolderIcon open={false} /> : <BranchGlyph />}
      <PathLabel text={label} style={{ flex: "0 1 auto", color: o.accent ? "var(--accent)" : "var(--text)" }} />
      {o.hint ? (
        <span title={o.hint} style={{ flex: "1 1 0", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const,
          fontSize: 10, color: "var(--text-dim)", textAlign: "right" }}>{o.hint}</span>
      ) : null}
    </button>
  );

  const ddStyle: Record<string, any> = {
    position: "fixed", zIndex: 10, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8,
    boxShadow: "0 6px 20px rgba(0,0,0,0.18)", overflow: "hidden",
    ...(pos ? { left: pos.left, top: pos.top } : { left: -99999, top: -99999 }),
  };

  return (
    <div ref={wrapRef} data-aiti-no-dialog-ai style={{ position: "relative", flex: "0 1 auto", minWidth: 0, maxWidth: "62%", fontWeight: 400 }}>
      <button type="button" onClick={() => setOpen((v) => !v)} disabled={p.busy}
        title={ct("git.repoSwitchTitle") + "\n" + current + (p.branch ? " · " + p.branch : "")} aria-haspopup="menu" aria-expanded={open}
        style={{ display: "inline-flex", alignItems: "center", gap: 4, maxWidth: "100%", minWidth: 0, height: 22, padding: "0 7px", borderRadius: 5,
          cursor: p.busy ? "wait" : "pointer", fontFamily: "var(--font-mono)", fontSize: 10.5,
          color: open ? "var(--accent)" : "var(--text)", border: "1px solid " + (open ? "var(--accent)" : "var(--border)"),
          background: "var(--bg-hover)", opacity: p.busy ? 0.7 : 1 }}>
        <BranchGlyph />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, minWidth: 0 }}>{lastSeg(current) || current}</span>
        {p.branch ? (
          // The name wins the space race when the chip is squeezed: the branch shrinks twice as fast.
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, minWidth: 0, flexShrink: 2, fontSize: 10, color: "var(--text-dim)" }}>{p.branch}</span>
        ) : null}
        {p.busy ? <span style={{ color: "var(--text-dim)" }}>…</span> : <CaretIcon />}
      </button>
      {open ? (
        <div ref={ddRef} role="menu" onKeyDown={handleRepoMenuKey} style={ddStyle}>
          {showFilter ? (
            <div style={{ padding: "6px 8px", borderBottom: "1px solid var(--border)" }}>
              <input ref={filterRef} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={ct("git.repoSwitchFilter")}
                style={{ width: "100%", fontSize: 11, fontFamily: "var(--font-mono)", padding: "5px 8px", border: "1px solid var(--border)",
                  borderRadius: 5, outline: "none", background: "var(--bg)", color: "var(--text)", boxSizing: "border-box" as const }} />
            </div>
          ) : null}
          <div style={{ maxHeight: "min(50vh, 360px)", overflowY: "auto" }}>
            {backTo ? row("__back__", "↩ " + ct("git.repoSwitchBack", { name: lastSeg(backTo) || backTo }), backTo, () => pick(backTo), { accent: true }) : null}
            {sections.map(({ section: s, hidden }) => (
              <div key={s.key} role="group" aria-label={ct(SECTION_LABEL[s.key])}>
                <div style={{ padding: "6px 10px 2px", fontSize: 10, fontWeight: 600, color: "var(--text-dim)" }}>{ct(SECTION_LABEL[s.key])}</div>
                {s.items.map((it) => row(it.path, it.label, it.path, () => pick(it.path),
                  s.key === "cwd" ? { folder: true } : { hint: displayCwd(dirOf(it.path), home) || "" }))}
                {hidden > 0 ? (
                  <div style={{ padding: "4px 10px 6px", fontSize: 10, color: "var(--text-dim)" }}>{ct("git.repoSwitchMore", { count: hidden })}</div>
                ) : null}
              </div>
            ))}
            {total === 0 ? (
              <div style={{ padding: "8px 10px", fontSize: 11, color: "var(--text-dim)" }}>
                {scanning ? ct("git.repoSwitchScanning") : ct("git.repoSwitchEmpty")}
              </div>
            ) : null}
          </div>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); p.onClearError?.(); setPicker(true); }}
            style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "8px 10px", background: "none",
              border: "none", borderTop: "1px solid var(--border)", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>
            <PlusIcon />
            {ct("git.repoSwitchBrowse")}
          </button>
        </div>
      ) : null}
      {pickerOpen ? (
        <DirectoryPicker initialPath={current} busy={p.busy} error={p.error}
          onSelect={(path) => { void p.onPick(path).then((ok) => { if (ok) setPicker(false); }); }}
          onCancel={() => { setPicker(false); p.onClearError?.(); }} />
      ) : null}
    </div>
  );
}

/** Branch glyph (same shape as the GitBar chip): a repo row / the trigger. */
function BranchGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" style={{ flexShrink: 0 }} aria-hidden>
      <circle cx="4" cy="3.5" r="1.8" /><circle cx="4" cy="12.5" r="1.8" /><circle cx="12" cy="3.5" r="1.8" />
      <path d="M4 5.3v5.4M12 5.3c0 3-3 3.6-6 4.1" />
    </svg>
  );
}
