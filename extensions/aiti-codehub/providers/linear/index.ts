/** Linear provider entry (GraphQL, team-scoped work items, no code hosting). */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS, DEFAULT_BASE_URL, addWorkItemComment, archiveWorkItem, counts, createWorkItem, getWorkItem, getUser, httpFor,
  listActivities, listComments, listScopes, listWorkItems, updateWorkItem, validateBase,
} from "./api.ts";

export const linearProvider: ForgeProvider = {
  id: "linear",
  label: "Linear",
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
      archive: true,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword" },
        { key: "state", kind: "multi", label: "State", options: [
          { value: "open", label: "open" }, { value: "closed", label: "completed" },
        ] },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude completed" },
      ],
    },
    auth: ["pat"],
    clone: [],
  },

  auth: {
    pat: {
      fields: [
        { key: "token", label: "API key", kind: "password", required: true, helpUrl: "https://linear.app/settings/api", helpText: "Personal API key or OAuth token with read access." },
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
    archive: (cfg, http, item) => archiveWorkItem(cfg, item, http),
  },

  web: { workItem: (item) => item.webUrl || null },
  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
