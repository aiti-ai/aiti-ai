/** Joplin provider entry: Web Clipper (Data API), work items only (no code). */
import { ALLOWED_HOSTS, ALL_SCOPE_ID, DEFAULT_BASE_URL, counts, getWorkItem, httpFor, listScopes, listWorkItems, validate } from "./api.ts";
import type { ForgeProvider } from "./types.ts";

export const joplinProvider: ForgeProvider = {
  id: "joplin",
  label: "Joplin",
  contract: 1,
  httpFor: (cfg) => httpFor(cfg),
  defaultBaseUrl: DEFAULT_BASE_URL,
  allowedHosts: ALLOWED_HOSTS,
  // Loopback-only allow-list; remote Joplin Server speaks a different API.
  allowsCustomBaseUrl: false,

  capabilities: {
    workItems: {
      scope: "project",
      comments: false,
      activities: false,
      filters: [
        { key: "keyword", kind: "text", label: "Keyword" },
        { key: "state", kind: "multi", label: "State", options: [
          { value: "open", label: "open" }, { value: "closed", label: "done" },
        ] },
        { key: "excludeTerminal", kind: "bool", label: "Exclude done" },
      ],
    },
    auth: ["pat"],
    clone: [],
  },

  auth: {
    pat: {
      fields: [
        {
          key: "token", label: "Web Clipper token", kind: "password", required: true,
          helpUrl: "https://joplinapp.org/clipper/",
          helpText: "Joplin desktop: enable the Web Clipper service and copy the token it shows.",
        },
        {
          key: "baseUrl", label: "API base URL", kind: "text", placeholder: "http://127.0.0.1:41184",
          helpText: "Leave empty for the default loopback endpoint (change only for a custom clipper port).",
        },
      ],
      validate: (cfg, http) => validate(cfg, http),
    },
  },

  workItems: {
    listScopes: (cfg, http, page) => listScopes(cfg, page || {}, http),
    list: (cfg, http, scope, filter, page) => listWorkItems(cfg, scope, filter, page || {}, http),
    get: (cfg, http, scope, id) => getWorkItem(cfg, scope, id, http),
    // Joplin has no comment concept; the capability flag already hides the section.
    comments: async () => [],
    counts: (cfg, http, scope, seenAt) => counts(cfg, scope, seenAt, http),
  },

  web: { workItem: (item) => item.webUrl || null },
};

export { ALL_SCOPE_ID };
