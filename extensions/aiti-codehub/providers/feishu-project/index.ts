/** Feishu Project / Meegle provider entry (space-scoped work items, no code). */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS, DEFAULT_BASE_URL, addWorkItemComment, counts, createWorkItem, getWorkItem, getUser, httpFor,
  listActivities, listComments, listScopes, listWorkItems, validateBase,
} from "./api.ts";

export const feishuProjectProvider: ForgeProvider = {
  id: "feishu-project",
  label: "Feishu Project",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  allowsCustomBaseUrl: true,
  cloneHosts: [],

  capabilities: {
    workItems: {
      scope: "project",
      comments: true,
      activities: true,
      create: true,
      comment: true,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword" },
        { key: "type", kind: "multi", label: "Work item type", options: [
          { value: "story", label: "Story" }, { value: "issue", label: "Issue" }, { value: "task", label: "Task" },
        ] },
        { key: "excludeTerminal", kind: "bool", label: "Exclude closed" },
      ],
    },
    auth: ["pat"],
    clone: [],
  },

  auth: {
    pat: {
      fields: [
        { key: "projectKey", label: "Project key", kind: "text", required: true, placeholder: "your-space-key", helpText: "The key in your Feishu Project space URL." },
        { key: "pluginToken", label: "Plugin token", kind: "password", required: true, helpText: "Generated in the Feishu Project open platform plugin settings." },
        { key: "userKey", label: "User key (optional)", kind: "text", helpText: "Required by some tenants for user-scoped OpenAPI calls." },
      ],
      validate: (cfg, http) => validateBase(cfg, http).then(() => getUser(cfg, http)),
    },
  },

  workItems: {
    listScopes: (cfg, http, page) => listScopes(cfg, page || {}, http),
    list: (cfg, http, scope, filter, page) => listWorkItems(cfg, scope, filter, page || {}, http),
    get: (cfg, http, scope, id) => getWorkItem(cfg, scope, id, http),
    comments: (cfg, http, item) => listComments(cfg, item, http),
    activities: (cfg, http, item) => listActivities(cfg, item, http),
    counts: (cfg, http, scope, seenAt) => counts(cfg, scope, seenAt, http),
    create: (cfg, http, scope, input) => createWorkItem(cfg, scope, input, http),
    addComment: (cfg, http, item, body) => addWorkItemComment(cfg, item, body, http),
  },

  web: { workItem: (item) => item.webUrl || null },
  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
