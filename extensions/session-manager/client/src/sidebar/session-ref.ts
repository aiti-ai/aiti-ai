/**
 * `#` session-reference token for the session row menu's "Insert into chat".
 *
 * The token is plain text the host expands into a quoted transcript at send
 * time (lib/session-reference.ts). Its link text is read as `[^\]\r\n]*`, so
 * brackets become spaces and the title is flattened to one line — a `]` or a
 * line break would end the token early and it would never expand.
 */

export function sessionReferenceToken(id: string, title: string): string {
  const clean = String(title || "").replace(/\s+/g, " ").trim().replace(/[[\]]/g, " ");
  const label = clean || String(id || "").slice(0, 8);
  return `[${label}](#session:${String(id || "")})`;
}
