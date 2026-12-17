/** TAPD provider entry (stories / bugs / tasks; no code hosting). */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS, DEFAULT_BASE_URL, addWorkItemComment, counts, createWorkItem, getWorkItem, getUser, httpFor,
  listActivities, listComments, listScopes, listWorkItems, updateWorkItem, validateBase,
} from "./api.ts";

export const tapdProvider: ForgeProvider = {
  id: "tapd",
  label: "TAPD",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,

  capabilities: {
    workItems: {
      scope: "project",
      comments: true,
      activities: true,
      create: true,
      update: true,
      comment: true,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword" },
        { key: "type", kind: "multi", label: "Type", options: [
          { value: "story", label: "Story" }, { value: "bug", label: "Bug" }, { value: "task", label: "Task" },
        ] },
        { key: "state", kind: "multi", label: "Status", options: [
          { value: "open", label: "open" }, { value: "closed", label: "closed" },
        ] },
        { key: "assignee", kind: "user", label: "Owner" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude closed" },
      ],
    },
    auth: ["pat"],
    clone: [],
  },

  auth: {
    pat: {
      fields: [
        { key: "workspaceId", label: "Workspace ID", kind: "text", required: true, placeholder: "10158231" },
        { key: "username", label: "API user", kind: "text", required: true },
        { key: "token", label: "API password", kind: "password", required: true, helpUrl: "https://open.tapd.cn/document/api-doc/API%E6%96%87%E6%A1%A3/api_reference/overview.html" },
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
    update: (cfg, http, item, patch) => updateWorkItem(cfg, item, patch, http),
    addComment: (cfg, http, item, body) => addWorkItemComment(cfg, item, body, http),
  },

  web: { workItem: (item) => item.webUrl || null },
  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
