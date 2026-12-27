/**
 * Bun-native PTY shim — re-exported from the shared package so the host terminal, tests and the
 * aiti-cmd runner all use one implementation (`@aiti-ai/ext-shared/pty-bun`).
 *
 * The host keeps this file because it is the import path its own modules and tests already use;
 * the code lives in extensions/_shared/pty-bun.ts.
 */
export * from "@aiti-ai/ext-shared/pty-bun";
