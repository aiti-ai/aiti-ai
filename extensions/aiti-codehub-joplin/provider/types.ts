/**
 * Minimal structural subset of aiti-codehub's provider contract
 * (extensions/aiti-codehub/server/contract.ts), mirrored locally on purpose:
 * the deployed plugin must stay self-contained (no cross-extension imports),
 * and the registry validates providers structurally (id + contract version).
 */

export interface ProviderConfig {
  token?: string;
  baseUrl?: string;
  [key: string]: unknown;
}

export type WorkItemState = "open" | "closed" | "other";

export interface ForgeWorkItemScope {
  kind: "project" | "repo";
  id: string;
  label: string;
}

export interface ForgeProject {
  id: string;
  name: string;
  key?: string;
  description?: string;
  webUrl?: string;
}

export interface ForgeAccount {
  provider: string;
  userId: string;
  username: string;
  displayName?: string;
}

export interface ForgeWorkItem {
  id: string;
  key: string;
  title: string;
  type: string;
  status: string;
  state: WorkItemState;
  assignee?: string;
  creator?: string;
  priority?: string;
  tags: string[];
  description?: string;
  descriptionFormat?: "markdown" | "richtext" | "text";
  descriptionHtml?: string;
  createdAt?: number;
  updatedAt?: number;
  webUrl?: string;
  scope: ForgeWorkItemScope;
  extraFields?: Array<{ label: string; value: string }>;
}

export interface WICounts {
  open: number;
  changed: number;
  openCapped?: boolean;
  changedCapped?: boolean;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total?: number;
  hasMore: boolean;
}

export interface WorkItemFilter {
  keyword?: string;
  states?: string[];
  excludeTerminal?: boolean;
  [key: string]: unknown;
}

export interface FilterSpec {
  key: string;
  kind: "text" | "multi" | "user" | "tags" | "bool" | "range";
  label?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface HttpResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

export interface Http {
  readonly baseUrl: string;
  req<T = unknown>(path: string, opts?: HttpRequestOptions): Promise<HttpResponse<T>>;
  json<T = unknown>(path: string, opts?: HttpRequestOptions): Promise<T>;
}

export interface PatField {
  key: string;
  label: string;
  kind: "text" | "password" | "url";
  required?: boolean;
  placeholder?: string;
  helpUrl?: string;
  helpText?: string;
}

export interface ForgeProvider {
  id: string;
  label: string;
  icon?: string;
  contract: 1;
  capabilities: {
    workItems?: {
      scope: "project" | "repo" | "both";
      filters: FilterSpec[];
      comments: boolean;
      activities?: boolean;
    };
    code?: Record<string, unknown>;
    auth: Array<"pat" | "oauth" | "gh">;
    clone: Array<"ssh" | "https">;
  };
  auth: {
    pat?: {
      fields: PatField[];
      validate(cfg: ProviderConfig, http: Http): Promise<ForgeAccount>;
    };
  };
  httpFor(cfg: ProviderConfig): Http;
  workItems?: {
    listScopes(cfg: ProviderConfig, http: Http, page?: { page?: number; pageSize?: number; q?: string }): Promise<Page<ForgeProject>>;
    list(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope, filter: WorkItemFilter, page?: { page?: number; pageSize?: number }): Promise<Page<ForgeWorkItem>>;
    get(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope, id: string): Promise<ForgeWorkItem>;
    comments(cfg: ProviderConfig, http: Http, item: ForgeWorkItem): Promise<Array<{ id: string; body: string }>>;
    counts?(cfg: ProviderConfig, http: Http, scope: ForgeWorkItemScope, seenAt?: number): Promise<WICounts>;
  };
  web?: {
    workItem?(item: ForgeWorkItem): string | null;
    project?(project: ForgeProject): string | null;
  };
  defaultBaseUrl?: string;
  allowedHosts?: string[];
  allowsCustomBaseUrl?: boolean;
}
