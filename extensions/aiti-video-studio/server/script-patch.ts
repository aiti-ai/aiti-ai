/**
 * script-patch — parse/apply an AI-generated unified diff for a project script.
 *
 * AI only proposes a patch; callers must show it and explicitly apply. Applying
 * writes through store/scripts and invalidates the project script-trust hash.
 */
import { applyPatch, parsePatch } from "diff";

/** Strip markdown fences / prose and return the first unified diff block. */
export function extractUnifiedPatch(text: string): string {
  const raw = String(text || "").replace(/\r\n/g, "\n");
  const fence = /```(?:diff|patch)?\s*\n([\s\S]*?)```/i.exec(raw);
  const body = fence ? fence[1] : raw;
  const start = body.search(/^(?:diff --git |--- )/m);
  if (start < 0) throw new Error("AI response did not contain a unified diff");
  const from = body.slice(start);
  const lines = from.split("\n");
  const out: string[] = [];
  let seenHunk = false;
  for (const line of lines) {
    if (/^--- /.test(line) || /^\+\+\+ /.test(line) || /^diff --git /.test(line) || /^@@/.test(line) || /^[ +\-\\]/.test(line) || line === "") {
      out.push(line);
      if (/^@@/.test(line)) seenHunk = true;
    } else if (seenHunk) break;
  }
  const patch = out.join("\n").trimEnd() + "\n";
  if (!seenHunk) throw new Error("AI response patch has no hunk");
  try { parsePatch(patch); } catch (e) { throw new Error(`invalid unified diff: ${(e as Error).message}`); }
  return patch;
}

/** Dry-run a patch against the current content and return the patched text. */
export function applyScriptPatch(content: string, patch: string): string {
  const next = applyPatch(String(content), String(patch));
  if (next === false) throw new Error("patch does not apply cleanly");
  return next;
}
