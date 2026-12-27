/**
 * conflict-text · git conflict-marker parsing and resolution for the conflict dialog.
 *
 * Pure module (no React / host imports) so node --test can load it directly.
 * Input text must use LF line breaks (the dialog normalizes CRLF before calling).
 */

export type ConflictChoice = "ours" | "theirs" | "both";

export interface ConflictBlock {
  /** 0-based line index of the `<<<<<<<` marker in the source text. */
  startLine: number;
  /** Label after `<<<<<<<` (usually HEAD / the branch being rebased onto). */
  oursLabel: string;
  /** Label after `>>>>>>>` (the incoming branch / commit). */
  theirsLabel: string;
  /** Label after `|||||||` when the file uses diff3 style markers. */
  baseLabel?: string;
  ours: string[];
  base: string[];
  theirs: string[];
}

const OURS_MARK = "<<<<<<<";
const BASE_MARK = "|||||||";
const SEP_MARK = "=======";
const THEIRS_MARK = ">>>>>>>";

/** Parse every complete conflict block in `text` (in order). Unterminated markers are ignored. */
export function parseConflictBlocks(text: string): ConflictBlock[] {
  const lines = text.split("\n");
  const blocks: ConflictBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith(OURS_MARK)) { i++; continue; }
    const startLine = i;
    const oursLabel = line.slice(OURS_MARK.length).trim();
    const ours: string[] = [];
    const base: string[] = [];
    const theirs: string[] = [];
    let mode: "ours" | "base" | "theirs" = "ours";
    let baseLabel: string | undefined;
    let closed = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (l.startsWith(BASE_MARK) && mode === "ours") {
        mode = "base";
        baseLabel = l.slice(BASE_MARK.length).trim();
        continue;
      }
      if (l.startsWith(SEP_MARK) && mode !== "theirs") { mode = "theirs"; continue; }
      if (l.startsWith(THEIRS_MARK) && mode === "theirs") {
        blocks.push({
          startLine,
          oursLabel,
          theirsLabel: l.slice(THEIRS_MARK.length).trim(),
          ...(baseLabel !== undefined ? { baseLabel } : {}),
          ours,
          base,
          theirs,
        });
        closed = true;
        i = j;
        break;
      }
      if (mode === "ours") ours.push(l);
      else if (mode === "base") base.push(l);
      else theirs.push(l);
    }
    if (!closed) break;
    i++;
  }
  return blocks;
}

/**
 * Rewrite every conflict block in `text` according to `choices` (one per block, in order).
 * A missing choice falls back to keeping both sides. Text outside the blocks is untouched.
 */
export function resolveConflictBlocks(text: string, choices: ConflictChoice[]): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  let blockIndex = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith(OURS_MARK)) { out.push(line); i++; continue; }
    const ours: string[] = [];
    const theirs: string[] = [];
    let mode: "ours" | "base" | "theirs" = "ours";
    let closed = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (l.startsWith(BASE_MARK) && mode === "ours") { mode = "base"; continue; }
      if (l.startsWith(SEP_MARK) && mode !== "theirs") { mode = "theirs"; continue; }
      if (l.startsWith(THEIRS_MARK) && mode === "theirs") { closed = true; break; }
      if (mode === "ours") ours.push(l);
      else if (mode === "theirs") theirs.push(l);
    }
    if (!closed) { out.push(line); i++; continue; }
    const choice = choices[blockIndex++] ?? "both";
    if (choice === "ours") out.push(...ours);
    else if (choice === "theirs") out.push(...theirs);
    else out.push(...ours, ...theirs);
    i = j + 1;
  }
  return out.join("\n");
}
