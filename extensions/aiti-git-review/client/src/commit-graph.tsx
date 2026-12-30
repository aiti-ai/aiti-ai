/**
 * Mini commit graph (lane dots + parent lines) for commit pickers.
 *
 * Ported from the pivot-ui project (MIT, https://github.com/sincw/pivot-ui):
 * lib/git-graph.ts `buildCommitGraph` + CommitGraph svg from
 * components/right-panel/ReviewTool.tsx, adapted to this client's style.
 *
 * Semantics: every row renders a standalone svg (laneWidth 13, height 34 in
 * viewBox units, CSS-scaled down for compact rows). Vertical line = lane
 * pass-through, circle = the commit itself, one line per parent (two parents
 * = merge bend). Colors are derived, never stored:
 * palette[parseInt(sha.slice(0,2),16) % palette.length] is stable per sha,
 * so the same commit keeps its color across views and reloads.
 */

export type GraphCommit = { sha: string; parents: string[] };

export type GraphRow = {
  sha: string;
  lane: number;
  lanes: number;
  startsHere: boolean;
  continuations: { from: number; to: number; sha: string }[];
  parents: { to: number; sha: string }[];
};

/** Assign lanes for a newest-first commit list; pure and order-stable. */
export function buildCommitGraph(commits: GraphCommit[]): GraphRow[] {
  let lanes: string[] = [];
  return commits.map((commit) => {
    let lane = lanes.indexOf(commit.sha);
    const startsHere = lane < 0;
    if (startsHere) {
      lane = lanes.length;
      lanes = [...lanes, commit.sha];
    }
    const before = lanes;
    const parents = [...new Set(commit.parents)];
    const after = [...before];
    after.splice(lane, 1, ...parents);
    const seen = new Set<string>();
    const next = after.filter((sha) => {
      if (seen.has(sha)) return false;
      seen.add(sha);
      return true;
    });
    const row: GraphRow = {
      sha: commit.sha,
      lane,
      lanes: Math.max(before.length, next.length, 1),
      startsHere,
      continuations: before
        .flatMap((sha, from) => (sha === commit.sha ? [] : [{ from, to: next.indexOf(sha), sha }]))
        .filter(({ to }) => to >= 0),
      parents: parents.map((sha) => ({ to: next.indexOf(sha), sha })).filter(({ to }) => to >= 0),
    };
    lanes = next;
    return row;
  });
}

const GRAPH_COLORS = ["#4493f8", "#41b883", "#e5a14b", "#e06c75", "#c678dd"];
const graphColor = (sha: string) => GRAPH_COLORS[parseInt(sha.slice(0, 2), 16) % GRAPH_COLORS.length];

/** Row svg for one GraphRow; `scale` shrinks it for compact picker rows. */
export function CommitGraph({ row, scale = 0.7 }: { row: GraphRow; scale?: number }) {
  const laneWidth = 13;
  const x = (l: number) => l * laneWidth + laneWidth / 2;
  const width = row.lanes * laneWidth;
  const sw = 1.5 / scale;
  const lines: any[] = [];
  for (const { from, to, sha } of row.continuations) {
    const d = from === to ? `M${x(from)} 0V34` : `M${x(from)} 0L${x(to)} 34`;
    lines.push(<path key={`c${from}:${to}:${sha}`} d={d} stroke={graphColor(sha)} strokeWidth={sw} fill="none" />);
  }
  if (!row.startsHere) lines.push(<path key="stub" d={`M${x(row.lane)} 0V17`} stroke={graphColor(row.sha)} strokeWidth={sw} fill="none" />);
  row.parents.forEach(({ to, sha }, i) => {
    lines.push(<path key={`p${i}:${sha}`} d={`M${x(row.lane)} 17L${x(to)} 34`} stroke={graphColor(sha)} strokeWidth={sw} fill="none" />);
  });
  return (
    <svg width={width * scale} height={34 * scale} viewBox={`0 0 ${width} 34`} style={{ flexShrink: 0 }} aria-hidden={true}>
      {lines}
      <circle cx={x(row.lane)} cy="17" r="4" fill={graphColor(row.sha)} />
    </svg>
  );
}
