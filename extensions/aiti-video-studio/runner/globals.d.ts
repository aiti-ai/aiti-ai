/**
 * Ambient globals for the standalone runner scripts (plain .mjs checked by checkJs).
 * The runner injects ad-hoc bookkeeping properties onto window / DOM elements and
 * attaches check metadata to Error objects; declare them centrally instead of
 * casting every access site.
 */
export {};

declare global {
  interface Window {
    __demoAnnotateTimer?: any;
    __demoTick?: any;
    __demoCursorPending?: boolean;
    __demoCursorGen?: any;
    __demoOverlayTimers?: any;
    __demoFxTimers?: any;
    __vsRedactApply?: (plan?: unknown) => void;
    __vsRedactCleanup?: () => void;
  }
  interface HTMLElement {
    __cleanup?: () => void;
  }
  interface Error {
    checkPhase?: string;
    checkResult?: unknown;
  }
}
