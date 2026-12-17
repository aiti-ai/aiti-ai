/** Jira provider entry: Cloud v3 + Data Center/Server v2, work items only (no code). */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS, DEFAULT_BASE_URL, addWorkItemComment, counts, createWorkItem, deleteWorkItem, getWorkItem, getUser, httpFor,
  listActivities, listComments, listScopes, listWorkItems, updateWorkItem, validateBase,
} from "./api.ts";

const PROVIDER = "jira";

export const jiraProvider: ForgeProvider = {
  id: PROVIDER,
  label: "Jira",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  /* Data Center / Server and Jira Cloud custom sites all provide their own URL. */
  allowsCustomBaseUrl: true,
  cloneHosts: [],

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
        { key: "keyword", kind: "text", label: "Keyword / JQL text" },
        { key: "state", kind: "multi", label: "State", options: [
          { value: "open", label: "open" }, { value: "closed", label: "done" },
        ] },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude done" },
      ],
    },
    auth: ["pat"],
    clone: [],
  },

  auth: {
    pat: {
      fields: [
        { key: "baseUrl", label: "Site URL", kind: "url", required: true, placeholder: "https://your-domain.atlassian.net", helpText: "Jira Cloud site URL or your Data Center base URL." },
        { key: "edition", label: "Edition (optional)", kind: "text", placeholder: "cloud | dc", helpText: "Auto-detected from *.atlassian.net; set dc for Data Center / Server." },
        { key: "email", label: "Atlassian account email", kind: "text", helpText: "Jira Cloud: the email that owns the API token. Data Center: leave empty for Bearer PAT." },
        { key: "token", label: "API token / PAT", kind: "password", required: true, helpUrl: "https://id.atlassian.com/manage-profile/security/api-tokens" },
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
    delete: (cfg, http, item) => deleteWorkItem(cfg, item, http),
  },

  web: { workItem: (item) => item.webUrl || null },
  format: { defaults: { ...DEFAULT_TEMPLATES } },
};
