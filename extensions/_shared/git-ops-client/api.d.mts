/** Type surface for the JS git-ops API. The implementation lives in api.mjs;
 *  TSX consumers (branch-panel.tsx) import this module, which TS cannot infer
 *  through checkJs alone. Declarations cover the methods the TSX consumers
 *  call; payloads stay loose (wire shapes vary per command). */
export interface GitOpsApi {
  refs(cwd: string): Promise<any>;
  log(cwd: string, cursor?: number, opts?: { ref?: string }): Promise<any>;
  stashList(cwd: string): Promise<any>;
  checkout(cwd: string, ref: string): Promise<any>;
  branchCreate(cwd: string, name: string, from?: string, force?: boolean): Promise<any>;
  [method: string]: (...args: unknown[]) => unknown;
}

export function createGitOpsApi(opts?: {
  apiUrl?: (p: string) => string;
  fetchImpl?: (...a: unknown[]) => unknown;
}): GitOpsApi;
