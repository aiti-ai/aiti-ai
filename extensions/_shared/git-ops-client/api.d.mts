/** Type surface for the JS git-ops API. The implementation lives in api.mjs;
 *  TSX consumers (branch-panel.tsx) import this module, which TS cannot infer
 *  through checkJs alone. Declarations cover the methods the TSX consumers
 *  call; payloads stay loose (wire shapes vary per command). */
export interface ApiResult {
  status: number;
  data: any;
}

export interface GitOpsApi {
  refs(cwd: string, opts?: { signal?: AbortSignal }): Promise<ApiResult>;
  log(cwd: string, cursor?: number, opts?: { ref?: string; signal?: AbortSignal }): Promise<ApiResult>;
  stashList(cwd: string, opts?: { signal?: AbortSignal }): Promise<ApiResult>;
  checkout(cwd: string, ref: string): Promise<ApiResult>;
  branchCreate(cwd: string, name: string, from?: string, force?: boolean): Promise<ApiResult>;
  // Every method is a `call()` wrapper: always resolves to { status, data }, never throws.
  // The index signature keeps unlisted methods typed as that result instead of `unknown`.
  [method: string]: (...args: unknown[]) => Promise<ApiResult>;
}

export function createGitOpsApi(opts?: {
  apiUrl?: (p: string) => string;
  fetchImpl?: (...a: unknown[]) => unknown;
}): GitOpsApi;
