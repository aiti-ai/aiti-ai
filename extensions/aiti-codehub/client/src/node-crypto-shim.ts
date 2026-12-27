/**
 * Browser stand-in for `node:crypto` (vite alias).
 *
 * The shared commit-policy core is isomorphic except for `scopeSuffix()`,
 * which hashes a scope path into a file-name suffix and therefore imports
 * `createHash`. The client only needs the message-rendering helpers (presets,
 * examples, previews), so the import is aliased here instead of dragging the
 * whole module out of the client bundle. Calling it in the browser is a bug:
 * fail loudly rather than silently returning a wrong suffix.
 */
export function createHash(_algorithm?: string): never {
  throw new Error("node:crypto is not available in the browser (scope naming is server-only)");
}
