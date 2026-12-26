/** YouTrack provider entry (REST, issue-scoped work items, no code hosting). */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ACTIVITY_CATEGORIES, ALLOWED_HOSTS, DEFAULT_BASE_URL, addWorkItemComment, createWorkItem, deleteWorkItem, getWorkItem, getUser, httpFor,
  listActivities, listComments, listScopes, listWorkItems, updateWorkItem, validateBase,
} from "./api.ts";

void ACTIVITY_CATEGORIES; // exported for tests; the adapter owns its category list

export const youtrackProvider: ForgeProvider = {
  id: "youtrack",
  label: "YouTrack",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  allowsCustomBaseUrl: true, // Cloud and self-hosted instances

  capabilities: {
    workItems: {
      scope: "project",
      comments: true,
      activities: true,
      create: true,
      update: true,
      comment: true,
      delete: true,
      filters: [
        { key: "keyword", kind: "text", label: "Query / keyword" },
        { key: "state", kind: "multi", label: "State", options: [
          { value: "open", label: "open" }, { value: "closed", label: "closed" },
        ] },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Open only" },
      ],
    },
    auth: ["pat"],
    clone: [],
  },

  auth: {
    pat: {
      fields: [
        { key: "baseUrl", label: "Instance URL", kind: "url", required: true, placeholder: "https://example.youtrack.cloud", helpText: "YouTrack Cloud or Server base URL (without /api)." },
        { key: "token", label: "Permanent token", kind: "password", required: true, helpUrl: "https://www.jetbrains.com/help/youtrack/devportal/manage-permanent-token.html" },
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
    create: (cfg, http, scope, input) => createWorkItem(cfg, scope, input, http),
    update: (cfg, http, item, patch) => updateWorkItem(cfg, item, patch, http),
    addComment: (cfg, http, item, body) => addWorkItemComment(cfg, item, body, http),
    delete: (cfg, http, item) => deleteWorkItem(cfg, item, http),
  },

  web: { workItem: (item) => item.webUrl || null },
  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
