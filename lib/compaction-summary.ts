export interface ParsedCompactionSummary {
  body: string;
  readFiles: string[];
  modifiedFiles: string[];
}

const FILE_SECTION_RE = /<(read-files|modified-files)>\s*([\s\S]*?)\s*<\/\1>/g;

const FILE_SECTION_OPENERS = ["<read-files>", "<modified-files>"];
const FILE_SECTION_CLOSERS = ["</read-files>", "</modified-files>"];

/** End of one `\r?\n` unit at `i`, or -1. */
function newlineUnitEnd(s: string, i: number): number {
  if (s.charAt(i) === "\r") return s.charAt(i + 1) === "\n" ? i + 2 : -1;
  return s.charAt(i) === "\n" ? i + 1 : -1;
}

function isSpaceOrTab(c: string): boolean {
  return c === " " || c === "\t";
}

/** True when everything from `i` on is whitespace (the old regex's `\s*$`). */
function isWhitespaceTail(s: string, i: number): boolean {
  for (let j = i; j < s.length; j++) {
    if (!/\s/.test(s.charAt(j))) return false;
  }
  return true;
}

/** Index just past the first close line
 *  (`\r?\n[ \t]*</(read-files|modified-files)>`) at or after `from`, or -1. */
function nextCloseLineEnd(s: string, from: number): number {
  for (let nl = s.indexOf("\n", from); nl !== -1; nl = s.indexOf("\n", nl + 1)) {
    let i = nl + 1;
    while (isSpaceOrTab(s.charAt(i))) i++;
    for (const closer of FILE_SECTION_CLOSERS) {
      if (s.startsWith(closer, i)) return i + closer.length;
    }
  }
  return -1;
}

/** A section header at `pos` (`[ \t]*<read-files|modified-files>[ \t]*\r?\n`):
 *  the index just past its newline (the body start), or undefined. */
function sectionBodyStart(s: string, pos: number): number | undefined {
  let i = pos;
  while (isSpaceOrTab(s.charAt(i))) i++;
  let opened = false;
  for (const opener of FILE_SECTION_OPENERS) {
    if (s.startsWith(opener, i)) {
      i += opener.length;
      opened = true;
      break;
    }
  }
  if (!opened) return undefined;
  while (isSpaceOrTab(s.charAt(i))) i++;
  const br = newlineUnitEnd(s, i);
  return br >= 0 ? br : undefined;
}

/** Section star from `pos` reaching the end of the summary: the index one past
 *  the last section's trailing whitespace (the block end), or undefined. This
 *  mirrors the old TRAILING_FILE_SECTIONS_RE, whose section bodies
 *  (`[\s\S]*?`) could span later sections and backtrack exponentially. Per
 *  section the first close line wins; a body only grows across later sections
 *  when the boundary after it cannot start the next one (how blank-line
 *  separated sections still landed in one block). */
function tileSectionsFrom(s: string, pos: number, memo: Map<number, number>): number | undefined {
  const cached = memo.get(pos);
  if (cached !== undefined) return cached === -1 ? undefined : cached;
  let result: number | undefined;
  const bodyStart = sectionBodyStart(s, pos);
  if (bodyStart !== undefined) {
    for (let close = nextCloseLineEnd(s, bodyStart); close !== -1 && result === undefined; close = nextCloseLineEnd(s, close)) {
      let i = close;
      while (isSpaceOrTab(s.charAt(i))) i++;
      // Greedy `(?:\r?\n)?`: the newline joins the block first, the next
      // section continuation is tried before the end-of-string check, and the
      // newline is released back to the whitespace tail when neither fits.
      const br = newlineUnitEnd(s, i);
      if (br >= 0) {
        const inner = tileSectionsFrom(s, br, memo);
        if (inner !== undefined) result = inner;
        else if (isWhitespaceTail(s, br)) result = br;
      }
      if (result === undefined) {
        const inner = tileSectionsFrom(s, i, memo);
        if (inner !== undefined) result = inner;
        else if (isWhitespaceTail(s, i)) result = i;
      }
    }
  }
  memo.set(pos, result === undefined ? -1 : result);
  return result;
}

/** The trailing file-sections block: the leftmost run of at least two `\r?\n`
 *  units whose sections reach the end of the summary. */
function trailingFileSections(summary: string): { index: number; block: string } | undefined {
  const memo = new Map<number, number>();
  let i = 0;
  while (i < summary.length) {
    if (newlineUnitEnd(summary, i) < 0) {
      i++;
      continue;
    }
    // Maximal `\r?\n` run: greedy {2,} always spans it, so the match index
    // starts here and the sections start after the whole run.
    let j = i;
    let units = 0;
    for (;;) {
      const next = newlineUnitEnd(summary, j);
      if (next < 0) break;
      j = next;
      units++;
    }
    if (units >= 2) {
      const end = tileSectionsFrom(summary, j, memo);
      if (end !== undefined) return { index: i, block: summary.slice(j, end) };
    }
    i = j + 1; // suffix runs would tile from the same position anyway
  }
  return undefined;
}

export function parseCompactionSummary(summary: string): ParsedCompactionSummary {
  const readFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const metadataMatch = trailingFileSections(summary);
  const metadataBlock = metadataMatch?.block ?? "";
  const body = metadataMatch ? summary.slice(0, metadataMatch.index) : summary;

  metadataBlock.replace(FILE_SECTION_RE, (_match, section: string, content: string) => {
    const files = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (section === "read-files") readFiles.push(...files);
    else modifiedFiles.push(...files);

    return "";
  });

  return {
    body: body.trim(),
    // Dedupe per list while preserving order: a compaction summary can list the
    // same path more than once (e.g. a file read multiple times), which would
    // otherwise produce duplicate React keys in the file list UI.
    readFiles: dedupe(readFiles),
    modifiedFiles: dedupe(modifiedFiles),
  };
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}
