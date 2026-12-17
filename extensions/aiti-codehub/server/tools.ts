/**
 * Agent tools: read-only by default, writes require confirm=true and a feature gate
 * (tool.<name>; managed by the extension manager, default off).
 */
import type { ForgeRepo, ForgeWorkItem, ForgeWorkItemScope, WorkItemFilter } from "./contract.ts";
import { activityForAgent, collectActivity } from "./activity.ts";
import { bind, type InstanceBinding } from "./binding.ts";
import { instanceLabel } from "./instances.ts";
import { ForgeHttpError } from "./http.ts";
import { refreshIfNeeded } from "./oauth.ts";
import { withGhToken } from "./gh-cli.ts";
import { getRegistry, getServices, getStore, runtime } from "./runtime.ts";
import { formatBranchName } from "./format.ts";

function ok(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

function fail(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], isError: true };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Tool params: `provider` = platform id or instance id; optional `account` = alias/slug. */
function target(params: Record<string, any> | undefined): InstanceBinding {
  return bind(String(params?.provider || ""), params?.account ? String(params.account) : undefined);
}

async function cfgOf(inst: InstanceBinding) {
  let cfg = getStore().provider(inst.id);
  if (cfg.authType === "oauth" && cfg.token) cfg = await refreshIfNeeded(runtime(), inst.id);
  if (cfg.authType === "gh") cfg = await withGhToken(cfg);
  // Local providers (Backlog.md) have no credentials at all.
  if (!cfg.token && (inst.adapter.capabilities.auth?.length ?? 0) > 0) throw new ForgeHttpError(`${inst.id} is not configured (no token)`, { status: 401, code: "auth" });
  return cfg;
}

function displayLabel(inst: InstanceBinding): string {
  const platformLabel = inst.adapter.label;
  return instanceLabel({ id: inst.id, platform: inst.platform, alias: getStore().provider(inst.id).alias || "" }, platformLabel);
}

function scopeOf(params: Record<string, unknown>): ForgeWorkItemScope {
  const id = String(params.scopeId || "").trim();
  if (!id) throw new ForgeHttpError("scopeId is required", { status: 400, code: "bad_request" });
  return {
    kind: params.scopeKind === "repo" ? "repo" : "project",
    id,
    label: String(params.scopeLabel || id),
  };
}

function filterOf(params: Record<string, unknown>): WorkItemFilter {
  const arr = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String).filter(Boolean) : typeof v === "string" && v.trim() ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  return {
    keyword: params.keyword ? String(params.keyword) : undefined,
    types: arr(params.types),
    statuses: arr(params.statuses),
    states: arr(params.states),
    assignee: params.assignee ? String(params.assignee) : undefined,
    labels: arr(params.labels),
    excludeTerminal: params.excludeTerminal === undefined ? getStore().global().excludeClosed : params.excludeTerminal === true,
  };
}

function repoOf(params: Record<string, unknown>): ForgeRepo {
  const path = String(params.repoPath || params.repoId || "").trim();
  if (!path) throw new ForgeHttpError("repoPath is required", { status: 400, code: "bad_request" });
  return {
    id: String(params.repoId || path),
    name: String(params.repoName || path.split("/").pop() || path),
    path,
    defaultBranch: params.defaultBranch ? String(params.defaultBranch) : undefined,
  };
}

function summary(item: ForgeWorkItem) {
  return {
    id: item.id,
    key: item.key,
    number: item.number,
    kind: item.kind || "issue",
    title: item.title,
    type: item.type,
    status: item.status,
    state: item.state,
    assignee: item.assignee,
    tags: item.tags,
    url: item.webUrl,
    scope: item.scope,
    updatedAt: item.updatedAt,
    ...(item.pr ? { pr: item.pr } : {}),
  };
}

export interface AgentToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (id: string, params: Record<string, any>, ...rest: any[]) => Promise<unknown>;
}

export function agentTools(info: { sessionId: string; cwd: string }): AgentToolDefinition[] {
  const defaultCwd = String(info.cwd || "");

  return [
    {
      name: "aiti_codehub_providers",
      label: "aiti_codehub_providers",
      description:
        "List CodeHub platforms and their configured accounts (instances). Pass an instance id (or provider + account) to every other tool.",
      parameters: { type: "object", properties: {} },
      async execute() {
        try {
          const platforms = getRegistry().list().map((p) => ({
            platform: p.id,
            label: p.label,
            capabilities: p.capabilities,
          }));
          const instances = getStore().instances().map((i) => {
            const cfg = getStore().provider(i.id);
            const adapter = getRegistry().get(i.platform);
            const platformLabel = adapter?.label || i.platform;
            return {
              id: i.id,
              platform: i.platform,
              alias: instanceLabel({ ...i, alias: cfg.alias || i.alias }, platformLabel),
              configured: !!cfg.token || ((adapter?.capabilities.auth?.length ?? 0) === 0 && !!cfg.backlog?.storePath),
              authType: cfg.authType || "pat",
              account: cfg.account?.username || null,
              orgId: cfg.orgId || "",
            };
          });
          return ok({ platforms, instances });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitems",
      label: "aiti_codehub_workitems",
      description:
        "Search/list work items or issues on any configured platform (Yunxiao and CODING use project-scoped work items; GitHub/Gitee/GitLab/AtomGit|GitCode/CNB/Gitea/Bitbucket use repository-scoped issues). " +
        "Provide provider + scope (project name/id for project-scoped platforms, owner/repo for the others). " +
        "Returns normalized items with key/title/state/assignee/url and the usage markers recorded in the UI.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts (ignored when provider is already an instance id)" },
          scopeKind: { type: "string", description: "project (Yunxiao, CODING) | repo (issues platforms)" },
          scopeId: { type: "string", description: "Project id/name (project-scoped platforms) or owner/repo" },
          scopeLabel: { type: "string" },
          keyword: { type: "string", description: "Title/description keyword, or #123 / ABC-123" },
          types: { type: "array", items: { type: "string" }, description: "Work item types (Yunxiao category ids; CODING: ALL/REQUIREMENT/DEFECT/MISSION/EPIC)" },
          statuses: { type: "array", items: { type: "string" }, description: "Status stage filter (CODING: TODO/PROCESSING/COMPLETED)" },
          states: { type: "array", items: { type: "string" }, description: "Issues: open/closed/all" },
          assignee: { type: "string" },
          labels: { type: "array", items: { type: "string" } },
          excludeTerminal: { type: "boolean" },
          page: { type: "number" },
          pageSize: { type: "number" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems) return fail({ ok: false, error: "provider has no work items" });
          const cfg = await cfgOf(inst);
          const page = await p.workItems.list(cfg, p.httpFor(cfg), scopeOf(params), filterOf(params), {
            page: Number(params?.page || 1) || 1,
            pageSize: Number(params?.pageSize || getStore().global().pageSize) || 50,
          });
          const usage = Object.fromEntries(
            page.items.map((i) => [i.id, getStore().usage(inst.id, i.id)]),
          );
          return ok({ ok: true, total: page.total, hasMore: page.hasMore, items: page.items.map(summary), usage });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitem",
      label: "aiti_codehub_workitem",
      description: "Get one work item / issue with its description (plain text + image URLs) and optionally its comments.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "id"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts (ignored when provider is already an instance id)" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          id: { type: "string", description: "Work item id / issue number (platform key)" },
          comments: { type: "boolean", description: "Include comments (default false)" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems) return fail({ ok: false, error: "provider has no work items" });
          const cfg = await cfgOf(inst);
          const scope = scopeOf(params);
          const item = await p.workItems.get(cfg, p.httpFor(cfg), scope, String(params?.id || ""));
          let comments;
          if (params?.comments) comments = await p.workItems.comments(cfg, p.httpFor(cfg), item);
          getStore().addRecent({ provider: inst.id, kind: "workitem", id: item.id, label: `#${item.key} ${item.title}`, sub: scope.label, scopeKind: scope.kind, scopeId: scope.id });
          return ok({
            ok: true,
            item: {
              ...summary(item),
              description: item.description,
              images: item.images,
              extraFields: item.extraFields,
              creator: item.creator,
              priority: item.priority,
              createdAt: item.createdAt,
              comments,
            },
            usage: getStore().usage(inst.id, item.id),
          });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitem_activity",
      label: "aiti_codehub_workitem_activity",
      description:
        "Read a work item's conversation and activity timeline (comments + system events such as status/label/assignee changes), newest last. Read-only.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "id"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts (ignored when provider is already an instance id)" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          id: { type: "string", description: "Work item id / issue number (platform key)" },
          kind: { type: "string", description: "Filter: all (default), comment or event" },
          limit: { type: "number", description: "Max entries returned from the tail of the timeline (default 50, max 200)" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems) return fail({ ok: false, error: "provider has no work items" });
          const cfg = await cfgOf(inst);
          const http = p.httpFor(cfg);
          const scope = scopeOf(params);
          const item = await p.workItems.get(cfg, http, scope, String(params?.id || ""));
          const collected = await collectActivity({ provider: p, cfg, http, item, platform: inst.platform || p.id });
          const kind = params?.kind === "comment" || params?.kind === "event" ? params.kind : "all";
          /* The tool works on the merged timeline: the caller can filter by kind and take the
           * tail (a clean error message is more useful than silently dropping the newest rows). */
          const filtered = kind === "all" ? collected.activities : collected.activities.filter((r) => r.kind === kind);
          const limit = Math.min(200, Math.max(1, Number(params?.limit) || 50));
          const tail = filtered.slice(-limit);
          return ok({
            ok: true,
            item: summary(item),
            capabilities: collected.capabilities,
            total: filtered.length,
            returned: tail.length,
            truncated: tail.length < filtered.length || collected.truncated,
            ...(Object.keys(collected.partial).length ? { partial: collected.partial } : {}),
            ...(collected.platformNote ? { platformNote: collected.platformNote } : {}),
            activities: tail.map(activityForAgent),
          });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_repos",
      label: "aiti_codehub_repos",
      description: "List/search repositories for a provider (optionally inside a namespace/group/org).",
      parameters: {
        type: "object",
        required: ["provider"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts (ignored when provider is already an instance id)" },
          namespace: { type: "string" },
          q: { type: "string" },
          page: { type: "number" },
          pageSize: { type: "number" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code) return fail({ ok: false, error: "provider has no code" });
          const cfg = await cfgOf(inst);
          const page = await p.code.listRepos(cfg, p.httpFor(cfg), params?.namespace ? String(params.namespace) : undefined, {
            page: Number(params?.page || 1) || 1,
            pageSize: Number(params?.pageSize || getStore().global().pageSize) || 50,
            q: params?.q ? String(params.q) : undefined,
          });
          return ok({
            ok: true,
            total: page.total,
            hasMore: page.hasMore,
            items: page.items.map((r) => ({
              id: r.id, name: r.name, path: r.path, defaultBranch: r.defaultBranch,
              url: r.webUrl, cloneSsh: r.cloneSsh, cloneHttp: r.cloneHttp, updatedAt: r.updatedAt,
            })),
          });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_branches",
      label: "aiti_codehub_branches",
      description: "List/search branches of a repository.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts (ignored when provider is already an instance id)" },
          repoId: { type: "string" },
          repoPath: { type: "string" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          q: { type: "string" },
          page: { type: "number" },
          pageSize: { type: "number" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code) return fail({ ok: false, error: "provider has no code" });
          const cfg = await cfgOf(inst);
          const page = await p.code.listBranches(cfg, p.httpFor(cfg), repoOf(params), {
            page: Number(params?.page || 1) || 1,
            pageSize: Number(params?.pageSize || getStore().global().pageSize) || 50,
            q: params?.q ? String(params.q) : undefined,
          });
          return ok({
            ok: true,
            total: page.total,
            hasMore: page.hasMore,
            items: page.items.map((b) => ({ name: b.name, default: b.default, protected: b.protected, commit: b.commit })),
          });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_branch_create",
      label: "aiti_codehub_branch_create",
      description:
        "Create (and check out) a git branch for a work item in the current working directory, using the provider branch template. " +
        "Writes to git: requires confirm=true. Uses the shared git-ops engine when available.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "id"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts (ignored when provider is already an instance id)" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          id: { type: "string" },
          cwd: { type: "string", description: "Defaults to the session cwd" },
          template: { type: "string", description: "Defaults to the configured branch template" },
          confirm: { type: "boolean", description: "Must be true to perform the write" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for git writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems) return fail({ ok: false, error: "provider has no work items" });
          const cfg = await cfgOf(inst);
          const scope = scopeOf(params);
          const item = await p.workItems.get(cfg, p.httpFor(cfg), scope, String(params?.id || ""));
          const template = String(params?.template || getStore().global().templates.branch || p.format?.defaults.branch || "{type}_{id}");
          const branch = formatBranchName(item, displayLabel(inst), template, getStore().provider(inst.id).alias || "");
          const cwd = String(params?.cwd || defaultCwd || "");
          if (!cwd) return fail({ ok: false, error: "cwd is required" });

          const svc = getServices()?.get?.("aiti-git-ops.api") as
            | { refs?: (cwd: string) => Promise<{ current?: string; branches?: string[] }>; branchCreate?: (cwd: string, name: string) => Promise<{ ok: boolean; branch?: string }> }
            | undefined;
          if (!svc?.branchCreate) return fail({ ok: false, error: "aiti-git-ops is not available" });
          const refs = svc.refs ? await svc.refs(cwd).catch(() => null) : null;
          const exists = Array.isArray(refs?.branches) && refs!.branches!.includes(branch);
          if (exists) return fail({ ok: false, error: `branch already exists: ${branch}`, branch });
          const res = await svc.branchCreate(cwd, branch);
          if (!res?.ok) return fail({ ok: false, error: "branch creation failed", branch });
          getStore().markUsage(inst.id, item.id, "branch", branch);
          return ok({ ok: true, branch, cwd, item: summary(item) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_mr_create",
      label: "aiti_codehub_mr_create",
      description: "Create a merge request (Yunxiao and CODING in this version). Requires confirm=true.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "sourceBranch", "targetBranch", "title"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts (ignored when provider is already an instance id)" },
          repoId: { type: "string" },
          repoPath: { type: "string" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          sourceBranch: { type: "string" },
          targetBranch: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          workItemIds: { type: "array", items: { type: "string" } },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for merge requests" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.createMR) return fail({ ok: false, error: "provider does not support merge requests" });
          const cfg = await cfgOf(inst);
          const mr = await p.code.createMR(cfg, p.httpFor(cfg), repoOf(params), {
            sourceBranch: String(params?.sourceBranch || ""),
            targetBranch: String(params?.targetBranch || ""),
            title: String(params?.title || ""),
            description: params?.description ? String(params.description) : undefined,
            workItemIds: Array.isArray(params?.workItemIds) ? params.workItemIds.map(String) : undefined,
          });
          return ok({ ok: true, mr });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    /* ───────── pull requests ───────── */
    {
      name: "aiti_codehub_prs",
      label: "aiti_codehub_prs",
      description:
        "List pull requests / merge requests of a repository (GitHub / Gitee / GitLab / Gitea). Read-only. " +
        "Returns normalized items with kind=pr, branch pair, merged/draft flags and ±line stats when the platform exposes them.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          state: { type: "string", description: "open | closed | all (default all; closed includes merged)" },
          keyword: { type: "string" },
          author: { type: "string" },
          page: { type: "number" },
          pageSize: { type: "number" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.listPullRequests) return fail({ ok: false, error: "provider does not support pull requests" });
          const cfg = await cfgOf(inst);
          const st = params?.state;
          const page = await p.code.listPullRequests(cfg, p.httpFor(cfg), repoOf(params), {
            state: st === "open" || st === "closed" || st === "all" ? st : undefined,
            keyword: params?.keyword ? String(params.keyword) : undefined,
            author: params?.author ? String(params.author) : undefined,
            page: Number(params?.page || 1) || 1,
            pageSize: Number(params?.pageSize || getStore().global().pageSize) || 50,
          });
          return ok({ ok: true, total: page.total, hasMore: page.hasMore, items: page.items.map(summary) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_pr",
      label: "aiti_codehub_pr",
      description: "Get one pull request / merge request (description, branch pair, merge state) and optionally its conversation comments. Read-only.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "id"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          id: { type: "string", description: "PR/MR number (platform key)" },
          comments: { type: "boolean", description: "Include conversation comments (default false)" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.getPullRequest) return fail({ ok: false, error: "provider does not support pull requests" });
          const cfg = await cfgOf(inst);
          const http = p.httpFor(cfg);
          const repo = repoOf(params);
          const id = String(params?.id || "");
          const pr = await p.code.getPullRequest(cfg, http, repo, id);
          let comments;
          if (params?.comments && p.code.pullRequestComments) comments = await p.code.pullRequestComments(cfg, http, repo, id);
          getStore().addRecent({ provider: inst.id, kind: "workitem", id: pr.id, label: `#${pr.key} ${pr.title}`, sub: repo.path, scopeKind: "repo", scopeId: repo.path, itemKind: "pr" });
          return ok({ ok: true, item: { ...summary(pr), description: pr.description, creator: pr.creator, createdAt: pr.createdAt, comments } });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_pr_comment",
      label: "aiti_codehub_pr_comment",
      description: "Post a conversation comment on a pull request / merge request. Remote write: requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "id", "body"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          id: { type: "string" },
          body: { type: "string" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for pull request writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.addPullRequestComment) return fail({ ok: false, error: "provider does not support pull request comments" });
          const text = String(params?.body || "").trim();
          if (!text) return fail({ ok: false, error: "body is required" });
          const cfg = await cfgOf(inst);
          const comment = await p.code.addPullRequestComment(cfg, p.httpFor(cfg), repoOf(params), String(params?.id || ""), text);
          return ok({ ok: true, comment });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_pr_create",
      label: "aiti_codehub_pr_create",
      description: "Create a pull request / merge request from a source branch into a target branch. Remote write: requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "sourceBranch", "targetBranch", "title"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          sourceBranch: { type: "string" },
          targetBranch: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for pull request writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.createPullRequest) return fail({ ok: false, error: "provider does not support creating pull requests" });
          const title = String(params?.title || "").trim();
          const sourceBranch = String(params?.sourceBranch || "").trim();
          const targetBranch = String(params?.targetBranch || "").trim();
          if (!title || !sourceBranch || !targetBranch) return fail({ ok: false, error: "title / sourceBranch / targetBranch are required" });
          const cfg = await cfgOf(inst);
          const pr = await p.code.createPullRequest(cfg, p.httpFor(cfg), repoOf(params), {
            title,
            sourceBranch,
            targetBranch,
            description: params?.description ? String(params.description) : undefined,
          });
          return ok({ ok: true, item: summary(pr) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_pr_merge",
      label: "aiti_codehub_pr_merge",
      description: "Merge a pull request / merge request. Remote write: requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "id"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          id: { type: "string" },
          mergeMethod: { type: "string", description: "merge | squash | rebase (provider default when omitted)" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for pull request writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.mergePullRequest) return fail({ ok: false, error: "provider does not support merging pull requests" });
          const mm = params?.mergeMethod;
          const mergeMethod = mm === "merge" || mm === "squash" || mm === "rebase" ? mm : undefined;
          const cfg = await cfgOf(inst);
          const pr = await p.code.mergePullRequest(cfg, p.httpFor(cfg), repoOf(params), String(params?.id || ""), mergeMethod ? { mergeMethod } : {});
          return ok({ ok: true, item: summary(pr) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_pr_state",
      label: "aiti_codehub_pr_state",
      description: "Close or reopen a pull request / merge request. Remote write: requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "id", "state"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          id: { type: "string" },
          state: { type: "string", description: "open | closed" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for pull request writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.setPullRequestState) return fail({ ok: false, error: "provider does not support pull request state changes" });
          const state = params?.state === "open" || params?.state === "closed" ? params.state : null;
          if (!state) return fail({ ok: false, error: "state must be open or closed" });
          const cfg = await cfgOf(inst);
          const pr = await p.code.setPullRequestState(cfg, p.httpFor(cfg), repoOf(params), String(params?.id || ""), state);
          return ok({ ok: true, item: summary(pr) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    /* ───────── discussions (GitHub) ───────── */
    {
      name: "aiti_codehub_discussions",
      label: "aiti_codehub_discussions",
      description: "List GitHub Discussions of a repository (read-only; GitHub only).",
      parameters: {
        type: "object",
        required: ["provider", "repoPath"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          keyword: { type: "string" },
          category: { type: "string", description: "Category name filter (applied within the page)" },
          page: { type: "number" },
          pageSize: { type: "number" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.listDiscussions) return fail({ ok: false, error: "provider does not support discussions" });
          const cfg = await cfgOf(inst);
          const page = await p.code.listDiscussions(cfg, p.httpFor(cfg), repoOf(params), {
            keyword: params?.keyword ? String(params.keyword) : undefined,
            category: params?.category ? String(params.category) : undefined,
            page: Number(params?.page || 1) || 1,
            pageSize: Number(params?.pageSize || getStore().global().pageSize) || 50,
          });
          return ok({ ok: true, total: page.total, hasMore: page.hasMore, items: page.items.map(summary) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_discussion",
      label: "aiti_codehub_discussion",
      description: "Get one GitHub Discussion with its body and optionally its comments (read-only; GitHub only).",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "id"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          id: { type: "string", description: "Discussion number" },
          comments: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.getDiscussion) return fail({ ok: false, error: "provider does not support discussions" });
          const cfg = await cfgOf(inst);
          const http = p.httpFor(cfg);
          const repo = repoOf(params);
          const id = String(params?.id || "");
          const discussion = await p.code.getDiscussion(cfg, http, repo, id);
          let comments;
          if (params?.comments && p.code.discussionComments) comments = await p.code.discussionComments(cfg, http, repo, id);
          return ok({ ok: true, item: { ...summary(discussion), description: discussion.description, extraFields: discussion.extraFields, creator: discussion.creator, createdAt: discussion.createdAt, comments } });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_discussion_comment",
      label: "aiti_codehub_discussion_comment",
      description: "Post a comment on a GitHub Discussion (GraphQL). Remote write: requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "repoPath", "id", "body"],
        properties: {
          provider: { type: "string", description: "Instance id (e.g. \"github\" or \"github~work\") or platform id" },
          account: { type: "string", description: "Account alias/slug when the platform has several accounts" },
          repoId: { type: "string" },
          repoPath: { type: "string", description: "owner/repo" },
          repoName: { type: "string" },
          defaultBranch: { type: "string" },
          id: { type: "string" },
          body: { type: "string" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for discussion writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.code?.addDiscussionComment) return fail({ ok: false, error: "provider does not support discussion comments" });
          const text = String(params?.body || "").trim();
          if (!text) return fail({ ok: false, error: "body is required" });
          const cfg = await cfgOf(inst);
          const comment = await p.code.addDiscussionComment(cfg, p.httpFor(cfg), repoOf(params), String(params?.id || ""), text);
          return ok({ ok: true, comment });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitem_create",
      label: "aiti_codehub_workitem_create",
      description:
        "Create a work item on any provider that declares write support (project or repo scoped). Requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "title"],
        properties: {
          provider: { type: "string", description: "Instance id or platform id" },
          account: { type: "string" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          status: { type: "string" },
          type: { type: "string" },
          priority: { type: "string" },
          assignees: { type: "array", items: { type: "string" } },
          labels: { type: "array", items: { type: "string" } },
          milestone: { type: "string" },
          parentId: { type: "string" },
          dependencies: { type: "array", items: { type: "string" } },
          acceptanceCriteria: { type: "array", items: { type: "string" } },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for work item writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems?.create) return fail({ ok: false, error: "provider does not support creating work items" });
          const cfg = await cfgOf(inst);
          const item = await p.workItems.create(cfg, p.httpFor(cfg), scopeOf(params), {
            title: String(params?.title || ""),
            ...(params?.description ? { description: String(params.description) } : {}),
            ...(params?.status ? { status: String(params.status) } : {}),
            ...(params?.type ? { type: String(params.type) } : {}),
            ...(params?.priority ? { priority: String(params.priority) } : {}),
            ...(Array.isArray(params?.assignees) ? { assignees: params.assignees.map(String) } : {}),
            ...(Array.isArray(params?.labels) ? { labels: params.labels.map(String) } : {}),
            ...(params?.milestone ? { milestone: String(params.milestone) } : {}),
            ...(params?.parentId ? { parentId: String(params.parentId) } : {}),
            ...(Array.isArray(params?.dependencies) ? { dependencies: params.dependencies.map(String) } : {}),
            ...(Array.isArray(params?.acceptanceCriteria) ? { acceptanceCriteria: params.acceptanceCriteria.map(String) } : {}),
          });
          return ok({ ok: true, item: summary(item) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitem_update",
      label: "aiti_codehub_workitem_update",
      description:
        "Update fields of a work item (status, title, labels, assignees, priority, description, acceptance criteria...). Requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "id"],
        properties: {
          provider: { type: "string" },
          account: { type: "string" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          id: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          status: { type: "string" },
          type: { type: "string" },
          priority: { type: "string" },
          assignees: { type: "array", items: { type: "string" } },
          labels: { type: "array", items: { type: "string" } },
          milestone: { type: "string" },
          dependencies: { type: "array", items: { type: "string" } },
          acceptanceCriteria: { type: "array", items: { type: "string" } },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for work item writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems?.update) return fail({ ok: false, error: "provider does not support updating work items" });
          const cfg = await cfgOf(inst);
          const http = p.httpFor(cfg);
          const scope = scopeOf(params);
          const item = await p.workItems.get(cfg, http, scope, String(params?.id || ""));
          const patch: Record<string, unknown> = {};
          for (const key of ["title", "description", "status", "type", "priority", "milestone"]) {
            if (params?.[key] !== undefined) patch[key] = String(params[key]);
          }
          for (const key of ["assignees", "labels", "dependencies", "acceptanceCriteria"]) {
            if (Array.isArray(params?.[key])) patch[key] = params[key].map(String);
          }
          const updated = await p.workItems.update(cfg, http, item, patch);
          return ok({ ok: true, item: summary(updated) });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitem_archive",
      label: "aiti_codehub_workitem_archive",
      description: "Archive a work item where the platform supports it (off the board, id kept, reversible). Requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "id"],
        properties: {
          provider: { type: "string" },
          account: { type: "string" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          id: { type: "string" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for work item writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems?.archive) return fail({ ok: false, error: "provider does not support archiving work items" });
          const cfg = await cfgOf(inst);
          const http = p.httpFor(cfg);
          const scope = scopeOf(params);
          const item = await p.workItems.get(cfg, http, scope, String(params?.id || ""));
          await p.workItems.archive(cfg, http, item);
          return ok({ ok: true, id: item.id });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitem_delete",
      label: "aiti_codehub_workitem_delete",
      description: "Delete a work item where the platform supports it (irreversible on remote platforms; the local store keeps a trash copy). Requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "id"],
        properties: {
          provider: { type: "string" },
          account: { type: "string" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          id: { type: "string" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for work item writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems?.delete) return fail({ ok: false, error: "provider does not support deleting work items" });
          const cfg = await cfgOf(inst);
          const http = p.httpFor(cfg);
          const scope = scopeOf(params);
          const item = await p.workItems.get(cfg, http, scope, String(params?.id || ""));
          await p.workItems.delete(cfg, http, item);
          return ok({ ok: true, id: item.id });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },

    {
      name: "aiti_codehub_workitem_comment",
      label: "aiti_codehub_workitem_comment",
      description: "Add a comment to a work item. Requires confirm=true and the tool feature enabled.",
      parameters: {
        type: "object",
        required: ["provider", "scopeId", "id", "body"],
        properties: {
          provider: { type: "string" },
          account: { type: "string" },
          scopeKind: { type: "string" },
          scopeId: { type: "string" },
          scopeLabel: { type: "string" },
          id: { type: "string" },
          body: { type: "string" },
          confirm: { type: "boolean" },
        },
      },
      async execute(_id, params) {
        if (params?.confirm !== true) return fail({ ok: false, error: "confirm=true is required for work item writes" });
        try {
          const inst = target(params);
          const p = inst.adapter;
          if (!p.workItems?.addComment) return fail({ ok: false, error: "provider does not support comments through codehub" });
          const text = String(params?.body || "").trim();
          if (!text) return fail({ ok: false, error: "body is required" });
          const cfg = await cfgOf(inst);
          const http = p.httpFor(cfg);
          const scope = scopeOf(params);
          const item = await p.workItems.get(cfg, http, scope, String(params?.id || ""));
          const comment = await p.workItems.addComment(cfg, http, item, text);
          return ok({ ok: true, comment });
        } catch (e) {
          return fail({ ok: false, error: msg(e) });
        }
      },
    },
  ];
}
