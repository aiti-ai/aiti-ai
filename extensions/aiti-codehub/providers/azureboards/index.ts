/** Azure Boards provider entry (WIT work items only; Azure Repos is a separate product). */
import { DEFAULT_TEMPLATES, type ForgeProvider } from "../../server/contract.ts";
import {
  ALLOWED_HOSTS, DEFAULT_BASE_URL, addWorkItemComment, createWorkItem, deleteWorkItem, getWorkItem, getUser, httpFor,
  listActivities, listComments, listScopes, listWorkItems, updateWorkItem, validateBase,
} from "./api.ts";

export const azureboardsProvider: ForgeProvider = {
  id: "azureboards",
  label: "Azure Boards",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  allowsCustomBaseUrl: true, // Azure DevOps Server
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
        { key: "keyword", kind: "text", label: "Keyword" },
        { key: "state", kind: "multi", label: "State", options: [
          { value: "open", label: "open" }, { value: "closed", label: "closed" },
        ] },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude closed" },
      ],
    },
    auth: ["pat"],
    clone: [],
  },

  auth: {
    pat: {
      fields: [
        { key: "org", label: "Organization", kind: "text", required: true, placeholder: "my-org", helpText: "Azure DevOps organization name, or supply a full Server base URL below." },
        { key: "baseUrl", label: "Base URL (optional)", kind: "url", helpText: "Required only for Azure DevOps Server / on-premise instances." },
        { key: "token", label: "Personal access token", kind: "password", required: true, helpUrl: "https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate", helpText: "PAT with Work Items: Read scope." },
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
