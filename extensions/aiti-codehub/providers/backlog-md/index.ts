/**
 * Backlog.md provider entry: a local, file-backed issue store.
 *
 * No HTTP and no auth: `httpFor` is a refusal stub so a wrong call site fails
 * loudly instead of pretending to reach a network.
 */
import { DEFAULT_TEMPLATES, type ForgeProvider, type Http } from "../../server/contract.ts";
import {
  addComment,
  archiveWorkItem,
  counts,
  createFields,
  createWorkItem,
  deleteWorkItem,
  getWorkItem,
  listActivities,
  listComments,
  listScopes,
  listWorkItems,
  updateWorkItem,
} from "./api.ts";

function localHttp(): Http {
  const refuse = (): never => {
    throw new Error("Backlog.md is a local store: no HTTP client is available");
  };
  return { baseUrl: "file://", req: refuse, json: refuse };
}

export const backlogMdProvider: ForgeProvider = {
  id: "backlog",
  label: "Backlog.md",

  contract: 1,

  capabilities: {
    workItems: {
      scope: "project",
      comments: true,
      activities: true,
      create: true,
      update: true,
      comment: true,
      archive: true,
      delete: true,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword" },
        { key: "status", kind: "multi", label: "Status", options: [
          { value: "To Do", label: "To Do" },
          { value: "In Progress", label: "In Progress" },
          { value: "Done", label: "Done" },
        ] },
        { key: "state", kind: "multi", label: "State", options: [
          { value: "open", label: "open" },
          { value: "closed", label: "closed" },
        ] },
        { key: "assignee", kind: "user", label: "Assignee" },
        { key: "labels", kind: "tags", label: "Labels" },
        { key: "excludeTerminal", kind: "bool", label: "Exclude closed" },
      ],
    },
    auth: [],
    clone: [],
  },

  auth: {},

  httpFor: () => localHttp(),

  workItems: {
    listScopes: (cfg, _http, page) => Promise.resolve(listScopes(cfg, page || {})),
    list: (cfg, _http, scope, filter, page) => Promise.resolve(listWorkItems(cfg, scope, filter, page || {})),
    get: (cfg, _http, scope, id) => Promise.resolve(getWorkItem(cfg, scope, id)),
    comments: (cfg, _http, item) => Promise.resolve(listComments(cfg, item)),
    activities: (cfg, _http, item) => Promise.resolve(listActivities(cfg, item)),
    counts: (cfg, _http, scope, seenAt) => {
      const result = counts(cfg, scope, seenAt);
      return Promise.resolve({ open: result.open, changed: result.changed });
    },
    createFields: (cfg, _http, scope) => Promise.resolve(createFields(cfg, scope)),
    create: (cfg, _http, scope, input) => createWorkItem(cfg, scope, input),
    update: (cfg, _http, item, patch) => updateWorkItem(cfg, item, patch),
    addComment: (cfg, _http, item, body) => addComment(cfg, item, body),
    archive: (cfg, _http, item) => archiveWorkItem(cfg, item),
    delete: (cfg, _http, item) => deleteWorkItem(cfg, item),
  },

  web: {
    workItem: () => null,
  },

  format: {
    defaults: { ...DEFAULT_TEMPLATES },
    refStyle: "key",
  },
};
