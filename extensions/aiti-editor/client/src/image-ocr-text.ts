/**
 * aiti-editor · OCR text plumbing (pure, no JSX — unit-testable).
 *
 * The OCR engine returns one box per word with no reading order and no separators.
 * These helpers rebuild what a reader expects to copy:
 *   - `groupLines` folds words that share a baseline into lines;
 *   - `wordsToText` joins with spaces where Latin meets Latin/CJK, and with nothing
 *     between two CJK neighbours (otherwise "你好世界" copies as "你 好 世界"); // cjk-ok (quoted sample text)
 *   - the layer component uses the same rules per span, plus one <br> per line.
 */

export interface OcrWord {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  conf: number;
}

/** CJK ideographs + CJK punctuation: these take no word separator when copying. */
export const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** Two neighbouring words need a space unless both sides are CJK. */
export function needsSpace(prevText: string, nextText: string): boolean {
  if (!prevText || !nextText) return false;
  return !(CJK_RE.test(prevText.slice(-1)) && CJK_RE.test(nextText.charAt(0)));
}

/** Group words that share a baseline into reading-order lines. */
export function groupLines(words: OcrWord[]): OcrWord[][] {
  const lines: OcrWord[][] = [];
  for (const w of words) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last[0].top - w.top) <= Math.max(4, w.height * 0.5)) last.push(w);
    else lines.push([w]);
  }
  return lines;
}

/** Recognized text in reading order (copy-all fallback when selecting is awkward). */
export function wordsToText(words: OcrWord[]): string {
  return groupLines(words)
    .map((line) => line.map((w) => w.text).reduce((acc, cur) => (acc ? acc + (needsSpace(acc, cur) ? " " : "") + cur : cur), ""))
    .join("\n");
}
