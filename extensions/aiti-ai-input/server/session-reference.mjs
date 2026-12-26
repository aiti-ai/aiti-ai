/**
 * `#` session-reference tokens, as the composer writes them.
 *
 * The token is plain text: the host's `lib/session-reference.ts` scans
 * `[title](#session:<uuid>)` in the sent message and expands each one into a
 * `<session-reference>` block, so the extension only inserts the token — no
 * host composer change. The title is flattened to one line and brackets become
 * spaces because the host's SESSION_REFERENCE_TOKEN_RE reads the link text as
 * `[^\]\r\n]*`: a `]` (or line break) would end the token early and it would
 * never expand.
 *
 * This file is the single source shared by the client bundle (vite inlines it)
 * and the tests.
 */

/** What the token's link text reads: the title on one line, or the id's start. */
export function referenceTitle(title, id) {
  const clean = String(title || "").replace(/\s+/g, " ").trim().replace(/[[\]]/g, " ");
  return clean || String(id || "").slice(0, 8);
}

/** One session reference token: `[title](#session:<uuid>)`. */
export function sessionReferenceToken(id, title) {
  const cleanId = String(id || "");
  return `[${referenceTitle(title, cleanId)}](#session:${cleanId})`;
}

/**
 * Rank the session catalogue for the composer's `#` picker.
 *
 * Data-only rows (id/title/cwd/modified/messageCount), the composer's own
 * project first, then newest first — the shape the client renders and turns
 * into `[title](#session:<uuid>)` tokens. `core` is injected so the pure
 * ranking is testable without the host: `{ listSessions(): Promise<unknown[]> }`.
 */
export async function sessionCatalogue(core, q, cwd) {
  const query = String(q || "").trim().toLowerCase();
  let all = [];
  try {
    all = ((await core.listSessions()) || []);
  } catch {
    return [];
  }
  const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const rows = all
    .filter((s) => s && typeof s.id === "string" && typeof s.cwd === "string")
    .map((s) => {
      const basename = String(s.cwd || "").split(/[\\/]/).filter(Boolean).pop() || "";
      const title = clean(s.name || s.firstMessage || s.id) || s.id.slice(0, 8);
      return {
        id: s.id,
        title,
        cwd: s.cwd,
        basename,
        modified: typeof s.modified === "string" ? s.modified : String(s.modified || ""),
        messageCount: Number(s.messageCount) || 0,
      };
    })
    .filter((s) => !query || s.title.toLowerCase().includes(query) || s.basename.toLowerCase().includes(query))
    .sort((a, b) => {
      const own = (row) => (cwd && row.cwd === cwd ? 1 : 0);
      if (own(a) !== own(b)) return own(b) - own(a);
      return b.modified.localeCompare(a.modified);
    })
    .slice(0, 20);
  return rows.map(({ basename, ...rest }) => rest);
}
