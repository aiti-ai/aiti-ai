/**
 * Provider grouping for tunnel pickers (VPN first; EasyTier before Tailscale
 * inside VPN). Pure logic, shared by PortsTab / SelfTab.
 */
export interface TunnelMetaLike {
  favorite?: boolean;
  dangerous?: boolean;
  group?: "vpn" | "tunnel";
  order?: number;
}

export interface TunnelGroupDef {
  id: string;
  label: string;
  order: number;
}

export interface GroupedTunnelOptions {
  id: string;
  label: string;
  order: number;
  types: string[];
}

const DEFAULT_GROUPS: TunnelGroupDef[] = [
  { id: "vpn", label: "VPN", order: 0 },
  { id: "tunnel", label: "Tunnel", order: 1 },
];

const DEFAULT_ORDER = 100;

function groupOf(meta: TunnelMetaLike | undefined): string {
  return typeof meta?.group === "string" && meta.group ? meta.group : "tunnel";
}

function orderOf(meta: TunnelMetaLike | undefined): number {
  return typeof meta?.order === "number" && Number.isFinite(meta.order) ? meta.order : DEFAULT_ORDER;
}

export function groupTunnelOptions(
  types: string[],
  metas: Record<string, TunnelMetaLike> | null | undefined,
  groups: TunnelGroupDef[] | null | undefined,
  paramCounts?: Record<string, number>,
): GroupedTunnelOptions[] {
  const metaOf = (t: string): TunnelMetaLike | undefined => metas?.[t];
  const buckets = new Map<string, string[]>();
  for (const t of types) {
    const id = groupOf(metaOf(t));
    const list = buckets.get(id) ?? [];
    list.push(t);
    buckets.set(id, list);
  }
  const defs: TunnelGroupDef[] = (groups && groups.length ? groups : DEFAULT_GROUPS)
    .map((g) => ({ id: g.id, label: g.label || g.id, order: typeof g.order === "number" ? g.order : DEFAULT_ORDER }))
    .sort((a, b) => a.order - b.order);
  const known = new Set(defs.map((g) => g.id));
  for (const id of buckets.keys()) {
    if (!known.has(id)) {
      defs.push({ id, label: id, order: DEFAULT_ORDER });
      known.add(id);
    }
  }
  const out: GroupedTunnelOptions[] = [];
  for (const def of defs) {
    const list = buckets.get(def.id);
    if (!list || list.length === 0) continue;
    list.sort((a, b) => {
      const ma = metaOf(a);
      const mb = metaOf(b);
      const oa = orderOf(ma);
      const ob = orderOf(mb);
      if (oa !== ob) return oa - ob;
      const fa = ma?.favorite ? 1 : 0;
      const fb = mb?.favorite ? 1 : 0;
      if (fa !== fb) return fb - fa;
      const pa = paramCounts?.[a] ?? 0;
      const pb = paramCounts?.[b] ?? 0;
      if (pa !== pb) return pa - pb;
      return a.localeCompare(b);
    });
    out.push({ id: def.id, label: def.label, order: def.order, types: list });
  }
  return out;
}
