/**
 * scene-map — scene.json text mapping shared by the client editor and the server.
 *
 * findStepRanges moved here from client/src/json-ranges.ts so the client pane and
 * the server-side /scene/map endpoint parse step spans with the exact same
 * implementation (they can never drift). Everything in this file is a pure
 * function with zero dependencies; the vite client build and the server
 * (jiti / node strip-types) both import it directly.
 */

export interface StepRange {
  index: number;
  /** Character offset of the opening `{`. */
  from: number;
  /** Character offset just past the closing `}`. */
  to: number;
}

/** Skip a JSON string starting at `i` (points at the opening quote); returns the index past it. */
function skipString(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") { j += 2; continue; }
    if (c === '"') return j + 1;
    j++;
  }
  return text.length;
}

function skipWs(text: string, i: number): number {
  let j = i;
  while (j < text.length && /\s/.test(text[j])) j++;
  return j;
}

/** Find the `[` that opens the value of a top-level `"steps"` key, or -1. */
function findStepsArray(text: string): number {
  const re = /"steps"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    // make sure the match is not inside a string: count unescaped quotes before it
    let quotes = 0;
    for (let i = 0; i < m.index; i++) {
      if (text[i] === '"' && text[i - 1] !== "\\") quotes++;
    }
    if (quotes % 2 !== 0) continue;
    const colon = skipWs(text, m.index + m[0].length);
    if (text[colon] !== ":") continue;
    const open = skipWs(text, colon + 1);
    if (text[open] === "[") return open;
  }
  return -1;
}

/**
 * Return the ranges of direct `steps` array members (objects). Returns [] when the
 * text is not valid enough to locate the array, or the member list is malformed.
 */
export function findStepRanges(text: string): StepRange[] {
  const open = findStepsArray(text);
  if (open < 0) return [];
  const ranges: StepRange[] = [];
  let depth = 0;
  let objStart = -1;
  let index = 0;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { i = skipString(text, i) - 1; continue; }
    if (c === "{" || c === "[") {
      if (c === "{" && depth === 0 && objStart < 0) objStart = i;
      depth++;
      continue;
    }
    if (c === "}" || c === "]") {
      if (c === "]" && depth === 0) break; // end of steps array
      depth--;
      if (c === "}" && depth === 0 && objStart >= 0) {
        ranges.push({ index: index++, from: objStart, to: i + 1 });
        objStart = -1;
      }
      continue;
    }
  }
  return ranges;
}

/** 1-based line number of a 0-based character offset. */
export function charLine(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(Math.max(0, offset), text.length);
  for (let i = 0; i < end; i++) if (text[i] === "\n") line++;
  return line;
}

export interface StepLineSpan {
  index: number;
  /** 1-based line of the step's opening `{`. */
  lineStart: number;
  /** 1-based line of the step's closing `}` (inclusive). */
  lineEnd: number;
}

/**
 * Step line spans over the raw scene.json text (1-based, inclusive). These are
 * DISK line numbers — the consumer is an agent reading the file from disk, not
 * the editor pane (whose display text is a re-serialized copy). Callers pick a
 * span by step index, never by matching client text.
 */
export function stepLineSpans(text: string): StepLineSpan[] {
  return findStepRanges(text).map((r) => ({
    index: r.index,
    lineStart: charLine(text, r.from),
    lineEnd: charLine(text, Math.max(r.from, r.to - 1)),
  }));
}

/**
 * Common prefix/suffix diff between two strings: the smallest (prefix, suffix)
 * split both texts share. Used to apply an external scene.json edit into
 * CodeMirror as a minimal `changes` span — cursor position and scroll offset
 * survive, instead of the whole-document replace that jumps to the top.
 */
export function diffCommonSpan(a: string, b: string): { prefixLen: number; suffixLen: number } {
  if (a === b) return { prefixLen: a.length, suffixLen: 0 };
  const max = Math.min(a.length, b.length);
  let prefixLen = 0;
  while (prefixLen < max && a[prefixLen] === b[prefixLen]) prefixLen++;
  let suffixLen = 0;
  const maxSuffix = max - prefixLen;
  while (suffixLen < maxSuffix && a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]) suffixLen++;
  return { prefixLen, suffixLen };
}

/** Context pieces for the "@ scene" ask message (all optional; callers fill what they know). */
export interface SceneAskContext {
  projectName?: string;
  /** Absolute scene.json path on disk (from GET /scene/map). */
  scenePath?: string | null;
  stepCount?: number;
  targetUrl?: string | null;
  /** Scene-editor selected step index (null = file-level reference, no line range). */
  stepIndex?: number | null;
  stepLabel?: string;
  /** Disk line range of the step (1-based, inclusive; from GET /scene/map). */
  lineStart?: number | null;
  lineEnd?: number | null;
  /** Playback context (runs panel only). */
  runId?: string | null;
  /** Playback position, e.g. "0:42". */
  position?: string | null;
  /** Scene position label, e.g. "#5/12". */
  scenePos?: string | null;
  /** Free-form mode marker line, e.g. "live · edits apply on the next run". */
  mode?: string | null;
  /** Editor text selection (layer-3 @): display line range + excerpt. When the
   *  editor has unsaved edits these are EDITOR lines — callers set a mode hint
   *  telling the agent to match the excerpt by content. */
  selection?: { lineStart: number; lineEnd: number; excerpt?: string } | null;
  /** Extension skills relevant to scene work (abs paths; rendered as a fixed
   *  footer so the agent can read them on demand). */
  skills?: Array<{ path: string; name: string; summary?: string }> | null;
}

/**
 * Build the "@ scene" chat message: a reference header the agent can act on
 * (project, absolute scene.json path, disk line range, playback position) plus
 * the user's note. Pure string assembly so tests cover it without a DOM.
 */
export function buildSceneAskText(ctx: SceneAskContext, note: string): string {
  const lines: string[] = [];
  const head = [`[Video Studio] ${ctx.projectName || "?"}`];
  if (ctx.stepCount) head.push(`${ctx.stepCount} steps`);
  if (ctx.targetUrl) head.push(String(ctx.targetUrl));
  lines.push(head.join(" · "));
  if (ctx.scenePath) lines.push(`scene.json: ${ctx.scenePath}`);
  if (ctx.selection) {
    const { lineStart, lineEnd, excerpt } = ctx.selection;
    const range = lineEnd && lineEnd !== lineStart ? `${lineStart}-${lineEnd}` : `${lineStart}`;
    const trimmed = excerpt && excerpt.length > 80 ? excerpt.slice(0, 79) + "…" : excerpt;
    const ex = trimmed ? ` → "${trimmed}"` : "";
    lines.push(`@ scene.json:${range} (selection)${ex}`);
  } else if (ctx.stepIndex !== null && ctx.stepIndex !== undefined) {
    const range = ctx.lineStart
      ? ` scene.json:${ctx.lineStart}${ctx.lineEnd && ctx.lineEnd !== ctx.lineStart ? `-${ctx.lineEnd}` : ""}`
      : "";
    const label = ctx.stepLabel ? ` ${ctx.stepLabel}` : "";
    lines.push(`@${range} → step #${String(ctx.stepIndex).padStart(2, "0")}${label}`);
  }
  if (ctx.runId) {
    const bits = [`run ${ctx.runId}`];
    if (ctx.position) bits.push(`pos ${ctx.position}`);
    if (ctx.scenePos) bits.push(String(ctx.scenePos));
    lines.push(bits.join(" · "));
  }
  if (ctx.mode) lines.push(`mode: ${ctx.mode}`);
  lines.push("---");
  lines.push((note || "").trim() || "(no note)");
  if (ctx.skills && ctx.skills.length) {
    lines.push("---");
    lines.push("Related skills (read on demand):");
    for (const sk of ctx.skills) {
      lines.push(`- @ ${sk.path}${sk.summary ? ` — ${sk.summary}` : ""}`);
    }
  }
  return lines.join("\n");
}
