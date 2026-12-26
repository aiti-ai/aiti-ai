export declare function startAiSession(
  apiUrl: (p: string) => string,
  args: { cwd: string; prompt: string },
): Promise<{ sessionId?: string; error?: string }>;
