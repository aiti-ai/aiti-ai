export declare function openGitReviewRange(p: {
  extSvc?: (key: string) => unknown;
  ensureMaterialized?: (extId: string) => Promise<boolean | void> | undefined;
  onExtServiceChange?: (cb: (key: string, phase: string) => void) => (() => void) | null | undefined;
  open: { path: string; base: string; ref2: string; files?: string[] };
}): Promise<boolean>;
