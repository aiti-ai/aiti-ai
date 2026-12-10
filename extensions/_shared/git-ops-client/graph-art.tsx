/**
 * git-ops-client · graph lane rendering shared by BranchPanel's graph tab and GraphView.
 *
 * Moved verbatim from branch-panel.tsx (2026-11-25 menu-unify plan M1-1): one SVG per row,
 * geometry decoded from git's own ASCII art (--graph). Colors come from graph-lanes.laneColor
 * (var-based palette) — the hard theme rule applies.
 */
import { laneColor } from "./graph-lanes.mjs";

export const LANE_W = 8;
export const ROW_H = 15;

export const graphLineStyle = {
  display: "flex", gap: 7, padding: "2.5px 12px", fontFamily: "var(--font-mono)", fontSize: 10.5,
  color: "var(--text-muted)", overflow: "hidden",
} as const;

export function GraphRefChip({ text, headLabel }: { text: string; headLabel: string }) {
  const isHead = text === "HEAD" || text.startsWith("HEAD ->");
  const isTag = text.startsWith("tag:");
  const label = text === "HEAD" ? headLabel
    : isHead && text.startsWith("HEAD -> ") ? text.slice("HEAD -> ".length)
    : isTag ? text.slice(4).trim()
    : text;
  return (
    <span style={{
      fontFamily: "var(--font-mono)", fontSize: 9.5, lineHeight: 1, padding: "2.5px 5px", borderRadius: 4,
      flexShrink: 0, whiteSpace: "nowrap" as const,
      color: isHead ? "var(--accent)" : isTag ? "var(--text)" : "var(--text-muted)",
      background: isHead ? "color-mix(in srgb, var(--accent) 14%, transparent)" : "var(--bg-hover)",
      border: "1px solid " + (isHead ? "color-mix(in srgb, var(--accent) 45%, transparent)" : "var(--border)"),
    }}>{label}</span>
  );
}

export function GraphLaneArt(p: {
  graph: string;
  lanes: [number, number][];
  prevLanes: [number, number][];
  nodeCol: number;
  nodeLane: number;
  isHead: boolean;
}) {
  const laneMap = new Map(p.lanes);
  const prevMap = new Map(p.prevLanes);
  const w = Math.max(p.graph.length, 1) * LANE_W;
  const x = (i: number) => (i + 0.5) * LANE_W;
  const segs: { x1: number; y1: number; x2: number; y2: number; c: string }[] = [];
  let node: { x: number; c: string } | null = null;
  for (let i = 0; i < p.graph.length; i++) {
    const ch = p.graph[i];
    if (ch === "|" || ch === "*") {
      const c = laneColor(laneMap.get(i) ?? 0);
      segs.push({ x1: x(i), y1: 0, x2: x(i), y2: ROW_H, c });
      if (ch === "*") node = { x: x(i), c };
    } else if (ch === "\\") {
      // branch-out edge: colored by the new branch lane below (i+1)
      const c = laneColor(laneMap.get(i + 1) ?? 0);
      segs.push({ x1: x(i - 1), y1: 0, x2: x(i + 1), y2: ROW_H, c });
    } else if (ch === "/") {
      // merge-in edge: colored by the collapsing lane above (i+1)
      const c = laneColor(prevMap.get(i + 1) ?? laneMap.get(i + 1) ?? 0);
      segs.push({ x1: x(i + 1), y1: 0, x2: x(i - 1), y2: ROW_H, c });
    } else if (ch === "-" || ch === "_") {
      const c = laneColor(laneMap.get(i) ?? 0);
      segs.push({ x1: x(i) - LANE_W / 2, y1: ROW_H / 2, x2: x(i) + LANE_W / 2, y2: ROW_H / 2, c });
    } else if (ch === ".") {
      const c = laneColor(laneMap.get(i) ?? 0);
      segs.push({ x1: x(i), y1: ROW_H / 2, x2: x(i) + 0.01, y2: ROW_H / 2, c });
    }
  }
  return (
    <svg width={w} height={ROW_H} viewBox={`0 0 ${w} ${ROW_H}`} style={{ flexShrink: 0 }}>
      {segs.map((s, si) => <line key={si} x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} stroke={s.c} strokeWidth={1.3} />)}
      {node ? (
        <>
          <circle cx={node.x} cy={ROW_H / 2} r={p.isHead ? 3.4 : 2.6} fill="var(--bg)" stroke={node.c} strokeWidth={p.isHead ? 1.6 : 1} />
          {p.isHead ? <circle cx={node.x} cy={ROW_H / 2} r={1.4} fill={node.c} /> : null}
        </>
      ) : null}
    </svg>
  );
}
