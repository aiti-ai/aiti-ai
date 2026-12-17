/**
 * aiti-codehub · platform contract (the meta-model shared by every provider).
 *
 * Everything the generic routes / UI / agent tools need is expressed here. Provider
 * adapters only map their own API onto these types; no provider-specific branching is
 * allowed above this layer.
 */

export type ProviderId = "yunxiao" | "github" | "gitee" | "gitlab" | (string & {});

export interface ForgeAccount {
  provider: ProviderId;
  userId: string;
  username: string;
  displayName?: string;
  avatarUrl?: string;
  /** Free-form extras shown in settings (org name, plan, ...). */
  extra?: Record<string, string>;
}

export interface ForgeNamespace {
  id: string;
  name: string;
  path?: string;
  kind: "org" | "group" | "team";
}

export interface ForgeProject {
  id: string;
  name: string;
  key?: string;
  description?: string;
  webUrl?: string;
}

export interface ForgeRepo {
  id: string;
  name: string;
  /** Namespace-qualified path (owner/repo, group/repo, org/group/repo); used for operations. */
  path: string;
  /** User-facing path without provider-internal prefixes (e.g. Yunxiao org id). Falls back to path. */
  displayPath?: string;
  namespace?: string;
  description?: string;
  defaultBranch?: string;
  webUrl?: string;
  cloneSsh?: string;
  cloneHttp?: string;
  archived?: boolean;
  updatedAt?: number;
}

export interface ForgeBranchCommit {
  id: string;
  shortId?: string;
  title?: string;
  author?: string;
  date?: string;
}

export interface ForgeBranch {
  name: string;
  default: boolean;
  protected: boolean;
  commit?: ForgeBranchCommit;
}

export type WorkItemState = "open" | "closed" | "other";

export interface ForgeWorkItemScope {
  kind: "project" | "repo";
  id: string;
  label: string;
}

/** Per-scope work-item counters for the tree badges. */
export interface WICounts {
  open: number;
  /** Items updated after the last "seen" mark; never seen → equals open (all new). */
  changed: number;
  openCapped?: boolean;
  changedCapped?: boolean;
}

export interface ForgeWorkItem {
  id: string;
  /** Human-facing key: Yunxiao serial number, issue number for the others. */
  key: string;
  number?: number;
  title: string;
  type: string;
  status: string;
  state: WorkItemState;
  /** Entry kind; absent means "issue". PR/MR entries use "pr", GitHub Discussions use "discussion". */
  kind?: "issue" | "pr" | "discussion";
  /** Structured PR/MR extras when kind === "pr" (all optional; providers fill what they expose). */
  pr?: {
    sourceBranch: string;
    targetBranch: string;
    draft?: boolean;
    /** Display flag; `state` stays normalized to open/closed/other. */
    merged?: boolean;
    /** null = the platform did not report mergeability. */
    mergeable?: boolean | null;
    /** GitHub review decision: approved | changes_requested | review_required. */
    reviewDecision?: string;
    additions?: number;
    deletions?: number;
    changedFiles?: number;
    commitCount?: number;
  };
  statusStage?: string;
  assignee?: string;
  /** Every assignee, for platforms (or local stores) that allow more than one. */
  assignees?: string[];
  creator?: string;
  priority?: string;
  /** Milestone / iteration title, when the platform has them. */
  milestone?: string;
  /** Ids of items this one is blocked by. */
  dependencies?: string[];
  /** Parent work item id (sub-issue / subtask). */
  parentId?: string;
  /** Due date (epoch ms). */
  dueAt?: number;
  /** Acceptance criteria rows (text + checked state). */
  acceptanceCriteria?: Array<{ text: string; done: boolean }>;
  tags: string[];
  description?: string;
  /** Rich description form: "markdown" (render markdown), "richtext" (sanitized HTML in descriptionHtml), "text". */
  descriptionFormat?: "markdown" | "richtext" | "text";
  /** Sanitized-by-client HTML for RICHTEXT providers (raw provider HTML; the client sanitizes it). */
  descriptionHtml?: string;
  /** Image URLs extracted from rich text (for fallbacks / attachment lists). */
  images?: string[];
  /** Work item attachments (metadata only; downloads go through the provider file proxy). */
  attachments?: Array<{ id: string; name: string; size?: number; suffix?: string }>;
  createdAt?: number;
  updatedAt?: number;
  webUrl?: string;
  scope: ForgeWorkItemScope;
  /** Provider-specific read-only fields (Yunxiao custom fields, sprint, participants...). */
  extraFields?: Array<{ label: string; value: string }>;
}

export interface ForgeComment {
  id: string;
  author?: string;
  body: string;
  /** Rich comment body (same semantics as the work item description). */
  bodyFormat?: "markdown" | "richtext" | "text";
  bodyHtml?: string;
  createdAt?: number;
  updatedAt?: number;
  top?: boolean;
}

/** One field change inside a work-item activity event. */
export interface ForgeActivityField {
  label: string;
  oldValue?: string;
  newValue?: string;
}

/** A normalized entry in a work-item's conversation/activity timeline. */
export interface ForgeActivity {
  id: string;
  kind: "comment" | "event";
  /** Normalized action (created / updated / labeled / transitioned / commented / other ...). */
  action: string;
  /** Provider action name, kept for diagnostics and i18n fallback. */
  rawAction?: string;
  actor?: string;
  createdAt?: number;
  /** Comment body; follows the same rich-text semantics as ForgeComment. */
  body?: string;
  bodyFormat?: "markdown" | "richtext" | "text";
  bodyHtml?: string;
  /** Field changes for system events (e.g. status: open -> closed). */
  fields?: ForgeActivityField[];
  webUrl?: string;
}

export interface ForgeTreeEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "submodule";
  size?: number;
  sha?: string;
}

export interface ForgeFileContent {
  /** File bytes: utf8 text, or base64 for providers that only expose base64. */
  content: string;
  encoding: "utf8" | "base64";
  size: number;
  contentType?: string;
}

export interface ForgeCommit {
  sha: string;
  shortSha: string;
  title: string;
  message: string;
  author?: string;
  date?: string;
  parents?: string[];
  stats?: { additions: number; deletions: number; total: number };
}

export interface ForgeCommitFile {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed" | "unknown";
  additions?: number;
  deletions?: number;
  patch?: string;
  binary?: boolean;
}

export interface ForgeCommitDetail extends ForgeCommit {
  files: ForgeCommitFile[];
}

export interface ForgeMR {
  id: string;
  title: string;
  sourceBranch: string;
  targetBranch: string;
  webUrl?: string;
  state?: string;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total?: number;
  hasMore: boolean;
}

/** Query for the code-surface pull request list (state includes merged via provider mapping). */
export interface ForgePullRequestListQuery {
  state?: "open" | "closed" | "all";
  keyword?: string;
  author?: string;
  page?: number;
  pageSize?: number;
}

/** Query for the GitHub Discussions list. */
export interface ForgeDiscussionListQuery {
  keyword?: string;
  category?: string;
  page?: number;
  pageSize?: number;
}

/** One GitHub Discussions category (create-form picker; GraphQL-only endpoint). */
export interface ForgeDiscussionCategory {
  id: string;
  name: string;
  description?: string;
  emoji?: string;
}

export const emptyPage = <T>(page = 1, pageSize = 50): Page<T> => ({
  items: [],
  page,
  pageSize,
  hasMore: false,
});

/* ───────────────────────────── filters ───────────────────────────── */

export type FilterSpec =
  | { key: "keyword"; kind: "text"; label?: string }
  | { key: "type" | "status" | "state"; kind: "multi"; options: Array<{ value: string; label: string }>; label?: string }
  | { key: "assignee"; kind: "user"; label?: string }
  | { key: "labels"; kind: "tags"; label?: string }
  | { key: "excludeTerminal"; kind: "bool"; label: string }
  | { key: "created" | "updated"; kind: "range"; label?: string };

/** Normalized filter values collected from the UI / agent tools. */
export interface WorkItemFilter {
  keyword?: string;
  types?: string[];
  statuses?: string[];
  states?: string[];
  assignee?: string;
  labels?: string[];
  excludeTerminal?: boolean;
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
}

/* ───────────────────────────── auth ───────────────────────────── */

export interface PatField {
  key: string;
  label: string;
  kind: "text" | "password" | "url";
  required?: boolean;
  placeholder?: string;
  helpUrl?: string;
  helpText?: string;
}

export interface ProviderConfig {
  authType?: "pat" | "oauth" | "gh";
  /** OAuth profile for providers with several app presets (GitLab: "read" shared app / "write" own app). */
  oauthProfile?: string;
  /** PAT or OAuth access token (server only). gh mode resolves the token on demand. */
  token?: string;
  refreshToken?: string;
  /** Epoch ms. */
  expiry?: number;
  orgId?: string;
  baseUrl?: string;
  /** Local Backlog.md provider: where its stores live and how they are written. */
  backlog?: {
    /** The one Backlog.md project root this account reads and writes. */
    storePath?: string;
    /** Read-only even when the files are writable. */
    readOnly?: boolean;
    /** Statuses counted as closed (defaults to the store config's terminal statuses). */
    closedStatuses?: string[];
  };
  /** gh CLI mode: host (github.com / GHES) and optional account login. */
  ghHost?: string;
  ghUser?: string;
  /** Account login / email for providers that authenticate with HTTP Basic (Bitbucket). */
  username?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  /** Redirect URIs registered with the issued client_id (DCR); used to decide on re-registration. */
  clientRedirects?: string[];
  account?: ForgeAccount;
  /** Token is valid but the profile read failed (e.g. missing read_user scope). */
  accountError?: string;
  needsLogin?: boolean;
  /* ── instance layer (multi-account) ── */
  /** Owning platform id (redundant with the file name; kept for robustness). */
  platform?: string;
  /** User-facing alias; the only editable name of an instance. */
  alias?: string;
  /** true until the user edits the alias; auto-filled from the tested account. */
  aliasAuto?: boolean;
  /** Epoch ms (instance ordering). */
  createdAt?: number;
}

/** One configured account (instance) of a platform. */
export interface ProviderInstance {
  /** Stable id: `<platform>` for the default instance, `<platform>~<slug>` otherwise. */
  id: string;
  platform: string;
  /** Display alias (may be empty until the first successful auth test). */
  alias: string;
  createdAt: number;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. */
  expiry?: number;
  tokenType?: string;
}

export interface OAuthMeta {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  issuer?: string;
  /** Endpoints may live on a different domain than the API base. */
  extra?: Record<string, string>;
}

export interface OAuthStartInput {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope?: string;
}

export interface OAuthExchangeInput {
  clientId?: string;
  clientSecret?: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

export interface OAuthRefreshInput {
  clientId?: string;
  clientSecret?: string;
  refreshToken: string;
}

export interface DeviceGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
}

export type DevicePollResult = { status: "pending" | "slow_down" } | OAuthTokens;

export interface ForgeOAuthDriver {
  /** dcr-pkce = DCR + PKCE (Yunxiao); device-code = RFC 8628 (GitHub/GitLab); client-credentials = pre-registered app. */
  mode: "dcr-pkce" | "device-code" | "client-credentials";
  /** Static endpoints for providers without discovery. */
  endpoints?: { authorizationEndpoint: string; tokenEndpoint: string };
  /** Built-in shared app client id (public; settings override wins). */
  defaultClientId?: string;
  /** Public Client ID of the preset write-profile app (non-confidential: Client ID only). */
  writeClientId?: string;
  discover?(cfg: ProviderConfig, http: Http): Promise<OAuthMeta>;
  /** Providers whose endpoints depend on baseUrl (GHES / self-hosted GitLab). */
  metaFor?(cfg: ProviderConfig): OAuthMeta;
  register?(cfg: ProviderConfig, meta: OAuthMeta, redirectUris: string[]): Promise<{ clientId: string; raw?: unknown }>;
  /** device-code: request a device/user code pair. */
  deviceStart?(cfg: ProviderConfig, meta: OAuthMeta, p: { clientId: string; scope?: string }): Promise<DeviceGrant>;
  /** device-code: one poll; the orchestrator handles interval / slow_down / expiry. */
  devicePoll?(cfg: ProviderConfig, meta: OAuthMeta, p: { clientId: string; deviceCode: string }): Promise<DevicePollResult>;
  scope?: string;
  /** Scope for a user-configured app (e.g. a write-capable confidential app); falls back to `scope`. */
  scopeFor?(cfg: ProviderConfig): string;
  authorizeUrl(cfg: ProviderConfig, meta: OAuthMeta, input: OAuthStartInput): string;
  exchange(cfg: ProviderConfig, meta: OAuthMeta, input: OAuthExchangeInput): Promise<OAuthTokens>;
  refresh?(cfg: ProviderConfig, meta: OAuthMeta, input: OAuthRefreshInput): Promise<OAuthTokens>;
  /** Turn the fresh tokens into the account the UI shows. */
  account(cfg: ProviderConfig, http: Http, tokens: OAuthTokens): Promise<ForgeAccount>;
}

/* ───────────────────────────── http ───────────────────────────── */

export interface HttpResponse<T> {
  data: T;
  status: number;
  headers: Headers;
  /** Raw body when the request asked for `binary` (needed for repository blobs). */
  bytes?: Uint8Array;
}

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Read the body as bytes instead of text (binary blobs). */
  binary?: boolean;
  /** Fetch implementation override (tests). */
  fetchImpl?: typeof fetch;
}

export interface Http {
  readonly baseUrl: string;
  req<T = unknown>(path: string, opts?: HttpRequestOptions): Promise<HttpResponse<T>>;
  json<T = unknown>(path: string, opts?: HttpRequestOptions): Promise<T>;
}

/* ───────────────────────────── provider ───────────────────────────── */

export interface ProviderCapabilities {
  workItems?: {
    scope: "project" | "repo" | "both";
    filters: FilterSpec[];
    comments: boolean;
    /** Work-item activity timeline support (false for platforms that removed it). */
    activities?: boolean;
    /** Write support; absent means read-only (every existing provider stays unchanged). */
    create?: boolean;
    update?: boolean;
    comment?: boolean;
    archive?: boolean;
    delete?: boolean;
  };
  code?: {
    namespaces: boolean;
    repos: boolean;
    branches: boolean;
    /** Legacy MR-create semantics (Yunxiao / CODING). */
    mergeRequests: "read" | "write" | false;
    /** Pull request / MR full surface. Absent means false (third-party providers stay unchanged). */
    pullRequests?: "read" | "write" | false;
    /** GitHub Discussions. Absent means false. */
    discussions?: "read" | "write" | false;
    /** Extra repository browsing sources (repos surface view switch). */
    views?: { forks?: boolean; starred?: boolean; search?: boolean };
  };
  auth: Array<"pat" | "oauth" | "gh">;
  clone: Array<"ssh" | "https">;
}

export interface ProviderAuth {
  pat?: {
    fields: PatField[];
    validate(cfg: ProviderConfig, http: Http): Promise<ForgeAccount>;
  };
  oauth?: ForgeOAuthDriver;
  /** Use the logged-in `gh` CLI credential on demand (never persisted). */
  gh?: { label?: string; helpUrl?: string };
}

/** One option of a create-form field (a status, a priority, a type...). */
export interface WorkItemFieldOption {
  value: string;
  label: string;
}

/** One create-form field as the platform describes it. */
export interface WorkItemFieldSpec {
  /** Input key: a WorkItemCreateInput field, or a provider-specific one. */
  key: string;
  label: string;
  kind: "text" | "textarea" | "select" | "multiselect" | "date" | "user";
  required?: boolean;
  options?: WorkItemFieldOption[];
  placeholder?: string;
  default?: string | string[];
}

/** Fields a create call may set. Providers take what they support and ignore the rest. */
export interface WorkItemCreateInput {
  title: string;
  description?: string;
  status?: string;
  type?: string;
  priority?: string;
  assignees?: string[];
  labels?: string[];
  milestone?: string;
  dueAt?: number;
  parentId?: string;
  dependencies?: string[];
  acceptanceCriteria?: string[];
  /** Provider-specific values from createFields (key → value). */
  fields?: Record<string, string | string[]>;
}

/** Sparse update: only the keys present are changed; null clears a field. */
export interface WorkItemPatch {
  title?: string;
  description?: string;
  status?: string;
  type?: string;
  priority?: string | null;
  assignees?: string[];
  labels?: string[];
  milestone?: string | null;
  dueAt?: number | null;
  dependencies?: string[];
  acceptanceCriteria?: string[];
}

export interface ProviderWorkItems {
  listScopes(cfg: ProviderConfig, http: Http, page?: { page?: number; pageSize?: number; q?: string }): Promise<Page<ForgeProject | ForgeRepo>>;
  list(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope, filter: WorkItemFilter, page?: { page?: number; pageSize?: number }): Promise<Page<ForgeWorkItem>>;
  get(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope, id: string): Promise<ForgeWorkItem>;
  comments(cfg: ProviderConfig, http: Http, item: ForgeWorkItem): Promise<ForgeComment[]>;
  /** Work-item activity timeline. May include comments when timelineIncludesComments is true. */
  activities?(cfg: ProviderConfig, http: Http, item: ForgeWorkItem): Promise<ForgeActivity[]>;
  /** True when activities() already includes comments; the route must not call comments() again. */
  timelineIncludesComments?: boolean;
  /** Open count + changes since the last seen mark (optional; tree badges fall back to hiding without it). */
  counts?(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope, seenAt?: number): Promise<WICounts>;
  /**
   * Provider-level global search (one call across scopes); each hit carries the
   * scope it belongs to. Platforms without it fall back to favorite / recent scopes.
   */
  searchGlobal?(cfg: ProviderConfig, http: Http, q: { keyword: string; limit: number }): Promise<Array<{ item: ForgeWorkItem; scope: ForgeWorkItemScope }>>;
  /** The platform's create form: required fields, status/priority candidates... */
  createFields?(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope): Promise<WorkItemFieldSpec[]>;
  /** Writes are optional; a provider that implements none stays read-only. */
  create?(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope, input: WorkItemCreateInput): Promise<ForgeWorkItem>;
  update?(cfg: ProviderConfig, http: Http, item: ForgeWorkItem, patch: WorkItemPatch): Promise<ForgeWorkItem>;
  addComment?(cfg: ProviderConfig, http: Http, item: ForgeWorkItem, body: string): Promise<ForgeComment>;
  /** Moves the item off the board but keeps it (and its id) recoverable. */
  archive?(cfg: ProviderConfig, http: Http, item: ForgeWorkItem): Promise<void>;
  /** Takes the item off the store. Providers that cannot delete simply omit it. */
  delete?(cfg: ProviderConfig, http: Http, item: ForgeWorkItem): Promise<void>;
}

export interface ProviderCode {
  listNamespaces?(cfg: ProviderConfig, http: Http, parentId: string | undefined, page?: { page?: number; pageSize?: number; q?: string }): Promise<Page<ForgeNamespace>>;
  listRepos(cfg: ProviderConfig, http: Http, namespace: string | undefined, page?: { page?: number; pageSize?: number; q?: string }): Promise<Page<ForgeRepo>>;
  getRepo?(cfg: ProviderConfig, http: Http, id: string): Promise<ForgeRepo>;
  listBranches(cfg: ProviderConfig, http: Http, repo: ForgeRepo, page?: { page?: number; pageSize?: number; q?: string }): Promise<Page<ForgeBranch>>;
  createMR?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, input: { sourceBranch: string; targetBranch: string; title: string; description?: string; workItemIds?: string[] }): Promise<ForgeMR>;
  /* ── pull requests / merge requests (capability: pullRequests) ── */
  listPullRequests?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, q: ForgePullRequestListQuery): Promise<Page<ForgeWorkItem>>;
  getPullRequest?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string): Promise<ForgeWorkItem>;
  pullRequestComments?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string): Promise<ForgeComment[]>;
  addPullRequestComment?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string, body: string): Promise<ForgeComment>;
  /** Close / reopen. */
  setPullRequestState?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string, state: "open" | "closed"): Promise<ForgeWorkItem>;
  mergePullRequest?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string, input?: { mergeMethod?: "merge" | "squash" | "rebase" }): Promise<ForgeWorkItem>;
  createPullRequest?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, input: { sourceBranch: string; targetBranch: string; title: string; description?: string }): Promise<ForgeWorkItem>;
  /* ── discussions (capability: discussions; GitHub only) ── */
  listDiscussions?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, q: ForgeDiscussionListQuery): Promise<Page<ForgeWorkItem>>;
  getDiscussion?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string): Promise<ForgeWorkItem>;
  discussionComments?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string): Promise<ForgeComment[]>;
  addDiscussionComment?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, id: string, body: string): Promise<ForgeComment>;
  createDiscussion?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, input: { title: string; body: string; categoryId: string }): Promise<ForgeWorkItem>;
  discussionCategories?(cfg: ProviderConfig, http: Http, repo: ForgeRepo): Promise<ForgeDiscussionCategory[]>;
  cloneUrls?(repo: ForgeRepo): { ssh?: string; http?: string } | null;
  /** Read-only repository browsing. */
  listTree?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, q: { ref?: string; path?: string }): Promise<ForgeTreeEntry[]>;
  getFile?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, q: { ref?: string; path: string }): Promise<ForgeFileContent>;
  listCommits?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, q: { ref?: string; path?: string; page?: number; pageSize?: number }): Promise<Page<ForgeCommit>>;
  getCommit?(cfg: ProviderConfig, http: Http, repo: ForgeRepo, q: { sha: string }): Promise<ForgeCommitDetail>;
  /** Repositories starred by the user (repos surface "★ Star" view). */
  listStarred?(cfg: ProviderConfig, http: Http, page?: { page?: number; pageSize?: number; q?: string }): Promise<Page<ForgeRepo>>;
  /** User's forked repositories (repos surface "Fork" view). */
  listForks?(cfg: ProviderConfig, http: Http, page?: { page?: number; pageSize?: number; q?: string }): Promise<Page<ForgeRepo>>;
  /** Remote repository search across namespaces (public repos included). */
  searchRepos?(cfg: ProviderConfig, http: Http, q: string, page?: { page?: number; pageSize?: number }): Promise<Page<ForgeRepo>>;
}

export interface ForgeProvider {
  id: ProviderId;
  label: string;
  icon?: string;
  contract: 1;
  capabilities: ProviderCapabilities;
  auth: ProviderAuth;
  /** Build the provider's HTTP client for a config (headers/base URL/auth scheme). */
  httpFor(cfg: ProviderConfig): Http;
  /** Server-side file proxy for authenticated attachments/images (e.g. Yunxiao work-item files). */
  fileProxy?: {
    allowedHosts: string[];
    pathPrefixes: string[];
    authHeaders(cfg: ProviderConfig): Record<string, string>;
    /** Resolve a stable file reference (work item + file id) to a temporary download URL. */
    resolve?(cfg: ProviderConfig, http: Http, p: { workitemId: string; fileId: string }): Promise<{ url: string; name?: string; contentType?: string }>;
  };
  workItems?: ProviderWorkItems;
  code?: ProviderCode;
  web?: {
    workItem?(item: ForgeWorkItem): string | null;
    project?(project: ForgeProject): string | null;
    repo?(repo: ForgeRepo): string | null;
  };
  format?: {
    defaults: { branch: string; paste: string; ai: string; commit?: string };
    /** Platform-native ref style override (§3.1): "hash" forces `#id`, "key" forces bare. */
    refStyle?: "hash" | "key";
    branchVars?(item: ForgeWorkItem): Record<string, string>;
  };
  /** Default API base when no explicit baseUrl is configured. */
  defaultBaseUrl?: string;
  /** Allowed hosts for outbound API calls (hostname suffix match). */
  allowedHosts?: string[];
  /** Self-hosted deployments (GHES / GitLab) may use an operator-supplied base URL. */
  allowsCustomBaseUrl?: boolean;
  /** Hosts accepted for clone URLs (exact host or suffix). */
  cloneHosts?: string[];
}

/* ───────────────────────────── public descriptors ───────────────────────────── */

/** Manifest-safe provider description returned by GET /providers. */
export interface ProviderDescriptor {
  id: ProviderId;
  label: string;
  icon?: string;
  contract: 1;
  capabilities: ProviderCapabilities;
  auth: {
    pat?: { fields: PatField[] };
    oauth?: { mode: "dcr-pkce" | "device-code" | "client-credentials"; scope?: string; clientFields?: PatField[]; defaultClientId?: string; writeClientId?: string; refresh?: boolean };
    gh?: { label?: string; helpUrl?: string };
  };
  defaultBaseUrl?: string;
  defaults: { branch: string; paste: string; ai: string; commit: string };
  refStyle: "hash" | "key";
}

export const DEFAULT_TEMPLATES = {
  branch: "{type}_{id}",
  paste: "#{id} {type} {title}\n{description}",
  ai: "#{id} {type} {title}\n{description}",
  commit: "{ref}",
} as const;

export function describeProvider(p: ForgeProvider): ProviderDescriptor {
  const oauth = p.auth.oauth;
  // Write flags describe what the adapter can actually do: a platform may declare
  // an intention it has no method for, and the UI must not offer a dead action.
  const workItems = p.capabilities.workItems
    ? {
        ...p.capabilities.workItems,
        create: !!p.workItems?.create,
        update: !!p.workItems?.update,
        comment: !!p.workItems?.addComment,
        archive: !!p.workItems?.archive,
        delete: !!p.workItems?.delete,
      }
    : undefined;
  return {
    id: p.id,
    label: p.label,
    icon: p.icon,
    contract: 1,
    capabilities: { ...p.capabilities, ...(workItems ? { workItems } : {}) },
    auth: {
      ...(p.auth.pat ? { pat: { fields: p.auth.pat.fields } } : {}),
      ...(p.auth.gh ? { gh: p.auth.gh } : {}),
      ...(oauth
        ? {
            oauth: {
              mode: oauth.mode,
              scope: oauth.scope,
              // Whether expired tokens can be renewed in place; the settings UI
              // recommends a PAT when false (sign-in is the only renewal path).
              refresh: typeof oauth.refresh === "function",
              ...(oauth.defaultClientId ? { defaultClientId: oauth.defaultClientId } : {}),
              ...(oauth.writeClientId ? { writeClientId: oauth.writeClientId } : {}),
              // For client-credentials providers the UI must ask for an app registration.
              ...(oauth.mode === "client-credentials"
                ? {
                    clientFields: [
                      { key: "clientId", label: "Client ID", kind: "text", required: true },
                      { key: "clientSecret", label: "Client Secret", kind: "password", required: true },
                    ] satisfies PatField[],
                  }
                : oauth.mode === "device-code"
                  ? { clientFields: [{ key: "clientId", label: "Shared App Client ID", kind: "text", required: true }] satisfies PatField[] }
                  : {}),
            },
          }
        : {}),
    },
    defaultBaseUrl: p.defaultBaseUrl,
    defaults: { ...DEFAULT_TEMPLATES, ...(p.format?.defaults ?? {}) } as ProviderDescriptor["defaults"],
    refStyle: p.format?.refStyle ?? (numericKeyProvider(p) ? "hash" : "key"),
  };
}

/** Numeric-key platforms (GitHub/Gitee/GitLab/CODING/...) default to `#123`. */
function numericKeyProvider(p: ForgeProvider): boolean {
  const id = String(p.id || "").toLowerCase();
  return ![
    "jira", "linear", "azureboards", "azure", "tapd", "youtrack", "feishu-project", "feishuproject",
  ].some((k) => id.includes(k));
}

/* ───────────────────────────── helpers ───────────────────────────── */

export function scopeOfWorkItem(item: ForgeWorkItem): ForgeWorkItemScope {
  return item.scope;
}

export function stateFromStateString(s: string | undefined | null): WorkItemState {
  const v = String(s || "").toLowerCase();
  if (v === "open" || v === "opened" || v === "reopened") return "open";
  if (v === "closed" || v === "completed" || v === "done") return "closed";
  return "other";
}

/** Human display label for a work item: "#123 title". */
export function workItemRef(item: ForgeWorkItem): string {
  const key = item.key || item.id;
  return `#${key} ${item.title}`;
}
