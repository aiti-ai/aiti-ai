/**
 * aiti-proc-tree · responsive tiers (pure, no DOM / no React).
 *
 * Width decisions follow the **panel's own width**, never window.innerWidth: the
 * panel is a resizable float, and on phones it runs edge-to-edge (data-ext-float-full)
 * while the browser window still reports the phone viewport. A 980px panel on a
 * desktop and a 390px panel on a phone must not share a layout decision.
 */

/** Numeric columns tighten, row actions stay visible (hover is unreliable on touch). */
export const COMPACT_W = 480;
/** Drop the age column: name + PID + CPU + memory are what fits. */
export const TINY_W = 380;
/** Detail drawer covers the whole panel instead of docking to the right.
 *  Docked mode needs DRAWER_W plus a comfortable row area (~440px); below that
 *  the drawer would squeeze the table into a horizontal-scroll band, so the
 *  detail view takes the panel instead. */
export const SHEET_W = 760;
/** Width the docked detail drawer takes from the row area. */
export const DRAWER_W = 320;

export interface RowMetrics {
  gap: number;
  indent: number;
  nameMin: number;
  pid: number;
  cpu: number;
  mem: number;
  memTree: number;
  etime: number;
  actions: number;
  padX: number;
}

export function rowMetrics(compact: boolean, tiny: boolean): RowMetrics {
  if (!compact) return { gap: 6, indent: 14, nameMin: 90, pid: 62, cpu: 52, mem: 66, memTree: 66, etime: 66, actions: 56, padX: 8 };
  // Compact widths are sized so the deepest rows still fit a 360px-wide phone
  // without horizontal overflow (the name shrinks first, age drops on the
  // smallest panels). `tiny` only disables the age column at the call site.
  return { gap: 4, indent: 12, nameMin: tiny ? 52 : 64, pid: 50, cpu: 42, mem: 44, memTree: 44, etime: 40, actions: 20, padX: 6 };
}

export interface LayoutTiers {
  /** Drawer is a full-cover sheet (narrow panel) instead of a docked column. */
  narrow: boolean;
  /** Width the rows actually get (panel minus a docked drawer). */
  listW: number;
  compact: boolean;
  tiny: boolean;
}

/**
 * Derive the tiers from the measured panel width and whether the detail drawer is
 * open. A docked drawer steals DRAWER_W from the row area, so density must follow
 * `listW` — otherwise a 900px panel would render the full column set into a 580px
 * list (and a 780px one into a 460px list) and blow out the numeric cells.
 */
export function layoutTiers(panelW: number, drawerOpen: boolean): LayoutTiers {
  const narrow = panelW <= SHEET_W;
  const listW = drawerOpen && !narrow ? Math.max(0, panelW - DRAWER_W) : panelW;
  return { narrow, listW, compact: listW <= COMPACT_W, tiny: listW <= TINY_W };
}
