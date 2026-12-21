/**
 * Ambient types for aiti-editor-inject.mjs (consumed as
 * `@aiti-ai/ext-shared/aiti-editor-inject`); see the .mjs for the mechanism.
 */

/**
 * Run registerNow once aiti-editor is ready (idempotent-safe: runs synchronously
 * immediately when already ready; enqueued when not, replayed once aiti-editor
 * becomes ready). Exceptions are logged only, never propagated.
 */
export function whenAitiEditorReady(registerNow: () => void): void;

/**
 * Listen for registry readiness (fires once immediately in the already-ready
 * case too). For initialization that must happen after the registry is ready.
 */
export function onAitiEditorReady(cb: () => void): void;
