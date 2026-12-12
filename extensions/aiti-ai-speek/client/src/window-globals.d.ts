/**
 * Duck-typed window globals owned by the ai-speek client bundle (written by components.tsx /
 * speaker.js at runtime; read back across the bundle's modules). `any` keeps every reader's
 * existing per-site guards (`=== undefined` checks, optional chaining) meaningful.
 */
interface Window {
  /** follow-scroll mode shared with highlight.js ("off" | "smart" | ...) */
  __speekScrollMode?: any;
  /** message list handed to highlight.js for entry-id anchored highlighting */
  __speekListForHighlight?: any;
  /** manual prev/next navigation flag shared with highlight.js */
  __speekManualNav?: any;
  /** speaker.js debug logging switch */
  __speekDebug?: any;
  /** e2e baseline hook (speaker.js) */
  __aiSpeekBaseline?: any;
  /** e2e baseline dump hook (speaker.js) */
  __aiSpeekBaselineDump?: any;
  /** SSE open flag surfaced for tests (speaker.js) */
  __sseOpen?: any;
  /** bundle root API surface (speaker.js installs; tools/probes consume) */
  __speek?: any;
}
