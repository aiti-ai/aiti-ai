/**
 * git-ops-client · REST wrapper (plan docs/aiti-git-ops-shared-plan.md §2).
 *
 * Shared via bundle-source inlining by the two extensions (session-manager / aiti-folder; built at
 * build time, ext-float-dock pattern).
 * apiUrl is injected by the consumer (exposed via host-shim, basePath-aware); everything is POST +
 * JSON body (cwd never lands in a URL).
 * Returns a uniform { status, data }; network failure → { status: 0, data: { ok:false, error } } — never throws.
 */
const BASE = "/api/extensions/aiti-git-ops/git";

export function createGitOpsApi({ apiUrl = (p) => p, fetchImpl = (...a) => fetch(a[0], a[1]) } = {}) {
  /**
   * One POST + JSON round trip. Never throws: network failure → status 0, and a caller abort
   * (timeout / panel closed) → status 0 with data.aborted, so the UI can tell "gave up" from
   * "the request itself failed".
   * @param {string} path
   * @param {object} [body]
   * @param {{signal?: AbortSignal}} [opts]
   */
  const call = async (path, body, opts) => {
    try {
      const res = await fetchImpl(apiUrl(BASE + path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
      return { status: res.status, data };
    } catch (e) {
      if (e && typeof e === "object" && e.name === "AbortError") {
        return { status: 0, data: { ok: false, aborted: true, error: "aborted" } };
      }
      return { status: 0, data: { ok: false, error: e instanceof Error ? e.message : String(e) } };
    }
  };
  return {
    refs: (cwd, opts) => call("/refs", { cwd }, opts),
    log: (cwd, cursor, opts) => {
      const { signal, ...rest } = opts ?? {};
      return call("/log", { cwd, cursor: cursor || 0, ...rest }, { signal });
    },
    tags: (cwd) => call("/tags", { cwd }),
    checkout: (cwd, ref, mode) => call("/checkout", { cwd, ref, mode }),
    branchCreate: (cwd, name, from, checkout = true) => call("/branch-create", { cwd, name, from, checkout }),
    branchDelete: (cwd, name, force = false) => call("/branch-delete", { cwd, name, force }),
    branchRename: (cwd, name, newName) => call("/branch-rename", { cwd, name, newName }),
    mergeBase: (cwd, refs) => call("/merge-base", { cwd, refs }),
    tagCreate: (cwd, name, ref, opts) => call("/tag-create", { cwd, name, ref, ...opts }),
    commitShow: (cwd, sha) => call("/commit-show", { cwd, sha }),
    commitDiff: (cwd, sha, paths) => call("/commit-diff", { cwd, sha, paths }),
    cherryPick: (cwd, sha, opts) => call("/cherry-pick", { cwd, sha, ...opts }),
    stage: (cwd, paths) => call("/stage", { cwd, paths }),
    resolveConflict: (cwd, path, side) => call("/resolve-conflict", { cwd, path, side }),
    opContinue: (cwd) => call("/op/continue", { cwd }),
    opAbort: (cwd) => call("/op/abort", { cwd }),
    unstage: (cwd, paths) => call("/unstage", { cwd, paths }),
    discard: (cwd, paths) => call("/discard", { cwd, paths }),
    ignoreAdd: (cwd, paths) => call("/ignore-add", { cwd, paths }),
    init: (cwd, opts) => call("/init", { cwd, ...(opts && typeof opts === "object" ? opts : {}) }),
    remoteList: (cwd) => call("/remote/list", { cwd }),
    remoteAdd: (cwd, name, url) => call("/remote/add", { cwd, name, url }),
    remoteRename: (cwd, name, newName) => call("/remote/rename", { cwd, name, newName }),
    remoteSetUrl: (cwd, name, url, opts) => call("/remote/set-url", { cwd, name, url, ...(opts && typeof opts === "object" ? opts : {}) }),
    remoteRemove: (cwd, name) => call("/remote/remove", { cwd, name }),
    aheadBehind: (cwd, ref, opts) => call("/ahead-behind", { cwd, ref, ...(opts && typeof opts === "object" ? opts : {}) }),
    commit: (cwd, message, amend) => call("/commit", { cwd, message, amend }),
    planExecute: (cwd, groups) => call("/plan/execute", { cwd, groups }),
    planRollback: (cwd, baseHEAD) => call("/plan/rollback", { cwd, baseHEAD }),
    stashList: (cwd, opts) => call("/stash/list", { cwd }, opts),
    stashFiles: (cwd, index) => call("/stash/files", { cwd, index }),
    stashPush: (cwd, opts) => call("/stash/push", { cwd, ...opts }),
    stashApply: (cwd, index, opts) => call("/stash/apply", { cwd, index, ...opts }),
    stashDrop: (cwd, index) => call("/stash/drop", { cwd, index }),
    stashBranch: (cwd, index, name) => call("/stash/branch", { cwd, index, name }),
    push: (cwd, opts) => call("/push", { cwd, ...opts }),
    fetch: (cwd, remote) => call("/fetch", { cwd, remote }),
    pull: (cwd, mode, opts) => call("/pull", { cwd, mode, ...(opts && typeof opts === "object" ? opts : {}) }),
    // history surface (aiti-git-history plan §4)
    history: (cwd, opts) => call("/history", { cwd, ...(opts && typeof opts === "object" ? opts : {}) }),
    fileHistory: (cwd, path, opts) => call("/file-history", { cwd, path, ...(opts && typeof opts === "object" ? opts : {}) }),
    blame: (cwd, path, opts) => call("/blame", { cwd, path, ...(opts && typeof opts === "object" ? opts : {}) }),
    fileShow: (cwd, rev, path) => call("/file-show", { cwd, rev, path }),
    compare: (cwd, base, target, opts) => call("/compare", { cwd, base, target, ...(opts && typeof opts === "object" ? opts : {}) }),
    diffFile: (cwd, base, target, path, oldPath) => call("/diff-file", { cwd, base, target, path, oldPath }),
    reflog: (cwd, opts) => call("/reflog", { cwd, ...(opts && typeof opts === "object" ? opts : {}) }),
    revert: (cwd, sha, opts) => call("/revert", { cwd, sha, ...(opts && typeof opts === "object" ? opts : {}) }),
    resetSoft: (cwd, ref, mode) => call("/reset-soft", { cwd, ref, mode }),
  };
}

/** Engine presence probe (mount gate): any call returning 404 = aiti-git-ops absent/disabled. */
export async function probeGitOps(apiUrl, fetchImpl) {
  const api = createGitOpsApi({ apiUrl, fetchImpl });
  const r = await api.refs("");
  return r.status !== 404;
}
