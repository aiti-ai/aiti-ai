/**
 * json-ranges — locate `steps` array members in raw JSON text.
 *
 * The implementation moved to shared/scene-map.ts so the client editor and the
 * server-side /scene/map endpoint parse step spans with the exact same code;
 * this module re-exports it plus the client-only error-offset helper.
 */
export { findStepRanges, type StepRange } from "../../shared/scene-map.ts";

/** Best-effort error offset from a JSON.parse message (V8 formats). */
export function jsonErrorOffset(message: string, text: string): number {
  const pos = /position (\d+)/.exec(message);
  if (pos) return Math.min(text.length - 1, Math.max(0, Number(pos[1])));
  const lineCol = /line (\d+) column (\d+)/.exec(message);
  if (lineCol) {
    const line = Number(lineCol[1]);
    const col = Number(lineCol[2]);
    let offset = 0;
    let cur = 1;
    while (cur < line && offset < text.length) {
      if (text[offset] === "\n") cur++;
      offset++;
    }
    return Math.min(text.length - 1, offset + Math.max(0, col - 1));
  }
  return 0;
}
