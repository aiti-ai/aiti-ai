export declare function buildMergeAiPrompt(args: {
  sourceBranch: string;
  sourcePath: string;
  targetBranch: string;
  targetPath: string;
  conflicts?: string[];
  blockers?: string[];
  discardFiles?: string[];
  mergeStarted?: boolean;
  userPrompt?: string;
  autoCleanup?: boolean;
}): string;

export declare function mergeBadgeCode(preview: { state?: string; mergeInProgress?: boolean } | null): string | null;
