/**
 * Validation for the session bucket id used by the editor's `session-files` state.
 *
 * The id becomes part of a file name under `<stateDir>/sessions/`, so separators
 * and traversal forms must never reach the join(). Real ids include UUIDs,
 * `anon-<uuid>` and external agent ids such as `zcode:sess_...`.
 */
export function isValidEditorSessionId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > 160) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(value)) return false;
  return !value.includes("..");
}
