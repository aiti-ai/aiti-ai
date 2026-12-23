/**
 * Types for graph-lanes.mjs (commit graph parsing + lane assignment).
 * The implementation stays a .mjs runtime module shared through bundle-source inlining.
 */

export interface GraphRow {
  graph: string;
  sha: string;
  refs: string[];
  subject: string;
}

export interface RawGraphRow {
  raw: string;
}

export type ParsedGraphRow = GraphRow | RawGraphRow;

export interface LaidOutRow {
  graph?: string;
  sha?: string;
  refs?: string[];
  subject?: string;
  raw?: string;
  /** [column, laneId] vertical continuity map of this row. */
  lanes: Array<[number, number]>;
  /** Same map for the row above (edge coloring). */
  prevLanes: Array<[number, number]>;
  /** Column of the `*` node, -1 on continuation rows. */
  nodeCol: number;
  /** Lane of the `*` node, -1 on continuation rows. */
  nodeLane: number;
}

export declare function parseGraphRow(line: unknown): GraphRow | null;
export declare function parseGraphRows(lines: unknown): ParsedGraphRow[];
export declare function assignLanes(rows: ParsedGraphRow[]): LaidOutRow[];
export declare const LANE_COLORS: string[];
export declare function laneColor(laneId: number): string;
