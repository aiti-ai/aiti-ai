/**
 * demo · 扩展点能力矩阵（自检面板的「能力矩阵」数据源）。
 *
 * The catalog below is the host contract as a checklist: UI slots, server hooks,
 * client APIs and data layers. Slot rows are resolved against the live manifest,
 * so the panel can never claim something the extension does not actually declare.
 * Non-slot rows carry an explicit `demoed` flag.
 */

export interface CoveragePoint {
  group: string;
  id: string;
  label: string;
  /** true = this demo declares / uses it (slot rows are re-resolved from the manifest). */
  demoed: boolean;
  /** Why a supported point is intentionally not demoed (takeover slots would replace host UI). */
  note?: string;
}

export const EXTENSION_POINTS: CoveragePoint[] = [
  // UI slots
  { group: "UI slots", id: "toolbar", label: "Toolbar button", demoed: true },
  { group: "UI slots", id: "sidebar", label: "Sidebar entry", demoed: true },
  { group: "UI slots", id: "sidebarFooter", label: "Sidebar bottom quick action", demoed: false, note: "left free to avoid crowding the built-in row" },
  { group: "UI slots", id: "sessionTopbar", label: "Session topbar chip", demoed: true },
  { group: "UI slots", id: "sessionRowActions", label: "Session row action", demoed: true },
  { group: "UI slots", id: "sessionRowMeta", label: "Session row meta chip", demoed: true },
  { group: "UI slots", id: "sessionStatsInline", label: "Inline stats indicator", demoed: true },
  { group: "UI slots", id: "sessionInfoPanel", label: "Session-info popover section", demoed: true },
  { group: "UI slots", id: "dialogs", label: "Dialog panel", demoed: true },
  { group: "UI slots", id: "banners", label: "Banner", demoed: true },
  { group: "UI slots", id: "pages", label: "Full page", demoed: true },
  { group: "UI slots", id: "chatInputTop", label: "Composer top strip", demoed: true },
  { group: "UI slots", id: "userMessageActions", label: "User message action", demoed: true },
  { group: "UI slots", id: "commands", label: "Command catalog (app center / hints)", demoed: true },
  { group: "UI slots", id: "workspacePickerActions", label: "Workspace picker action", demoed: true },
  { group: "UI slots", id: "newSessionWidgets", label: "Welcome-page widget", demoed: true },
  { group: "UI slots", id: "rightFileDock", label: "Right dock tab", demoed: true },
  { group: "UI slots", id: "sidebarExplorerDock", label: "Sidebar dock section", demoed: true },
  { group: "UI slots", id: "modelSelector", label: "Model selector takeover", demoed: false, note: "takeover slot — would replace the host selector" },
  { group: "UI slots", id: "settingsModels", label: "Settings models takeover", demoed: false, note: "takeover slot" },
  { group: "UI slots", id: "pathPicker", label: "Directory picker takeover", demoed: false, note: "takeover slot" },
  { group: "UI slots", id: "fileViewer", label: "File viewer takeover", demoed: false, note: "takeover slot" },
  { group: "UI slots", id: "sidebarProjects", label: "Project list takeover", demoed: false, note: "takeover slot (session-manager owns it)" },
  // Server hooks
  { group: "Server", id: "server.startup", label: "startup(ctx)", demoed: true },
  { group: "Server", id: "server.shutdown", label: "shutdown(ctx)", demoed: true },
  { group: "Server", id: "server.api", label: "HTTP API (/api/extensions/demo/*)", demoed: true },
  { group: "Server", id: "server.middleware", label: "Request middleware", demoed: true },
  { group: "Server", id: "server.agent.agentTools", label: "Agent tool injection", demoed: true },
  { group: "Server", id: "server.agent.onAgentSession", label: "Agent session lifecycle hook", demoed: true },
  { group: "Server", id: "server.agent.onAgentSettled", label: "Agent settled hook", demoed: true },
  { group: "Server", id: "server.agent.onAgentSessionEnd", label: "Agent session end hook", demoed: true },
  { group: "Server", id: "core.invokeAI", label: "Generic AI invocation", demoed: false, note: "would spend the user's tokens; omitted on purpose" },
  // Client APIs
  { group: "Client", id: "client.h", label: "Hyperscript client (zero build)", demoed: true },
  { group: "Client", id: "client.jsx", label: "JSX + npm client bundle", demoed: true },
  { group: "Client", id: "client.t", label: "i18n table via ctx.t", demoed: true },
  { group: "Client", id: "client.apiUrl", label: "basePath-safe API URL", demoed: true },
  { group: "Client", id: "client.registerChatHook", label: "Composer preSend hook", demoed: true },
  { group: "Client", id: "client.features", label: "Feature flags (getFeatures / onFeatureChange)", demoed: true },
  { group: "Client", id: "client.services", label: "Cross-extension services", demoed: false, note: "the demo is self-contained; consumers can add one" },
  { group: "Client", id: "client.lazy", label: "Lazy bundle (clientImmediately:false)", demoed: true, note: "demo-lazy in this package" },
  // Data layers & packaging
  { group: "Data", id: "data.configDir", label: "configDir (configuration)", demoed: true },
  { group: "Data", id: "data.stateDir", label: "stateDir (non-regenerable data)", demoed: false, note: "demo keeps no user archive" },
  { group: "Data", id: "data.cacheDir", label: "cacheDir (rebuildable)", demoed: true },
  { group: "Data", id: "data.configFiles", label: "Config-file backup declaration", demoed: true },
  { group: "Data", id: "pack.skills", label: "AI skills directory", demoed: true },
  { group: "Data", id: "pack.multiEntry", label: "Multiple extensions per package", demoed: true, note: "demo + demo-lazy" },
];

export interface CoverageGroup {
  group: string;
  points: Array<CoveragePoint & { declared: boolean }>;
}

export interface CoverageReport {
  groups: CoverageGroup[];
  summary: { total: number; demoed: number };
  features: Array<{ id: string; label: string; type: string; enabled: boolean; value?: string }>;
  entries: Array<{ id: string; name: string; lazy: boolean }>;
}

/** Resolve slot rows against the manifest; non-slot rows keep their catalog flag. */
export function coverageReport(
  manifest: Record<string, unknown>,
  extras: {
    features?: Array<{ id: string; label: string; type: string; enabled: boolean; value?: string }>;
    entries?: Array<{ id: string; name: string; lazy: boolean }>;
  } = {},
): CoverageReport {
  const ui = (manifest.ui ?? {}) as Record<string, unknown>;
  const slots = new Set(
    Object.entries(ui)
      .filter(([, value]) => Array.isArray(value) && value.length > 0)
      .map(([key]) => key),
  );

  const groups = new Map<string, Array<CoveragePoint & { declared: boolean }>>();
  let total = 0;
  let demoed = 0;
  for (const point of EXTENSION_POINTS) {
    const isSlot = point.group === "UI slots";
    const declared = isSlot ? slots.has(point.id) : point.demoed;
    const counted = !(isSlot && !point.demoed); // takeover slots stay listed but are not counted
    if (counted) {
      total += 1;
      if (declared) demoed += 1;
    }
    if (!groups.has(point.group)) groups.set(point.group, []);
    groups.get(point.group)!.push({ ...point, declared });
  }
  return {
    groups: [...groups.entries()].map(([group, points]) => ({ group, points })),
    summary: { total, demoed },
    features: extras.features ?? [],
    entries: extras.entries ?? [],
  };
}
