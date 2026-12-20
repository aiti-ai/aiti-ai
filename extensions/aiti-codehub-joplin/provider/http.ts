/**
 * Local HTTP helper for the Joplin Data API adapter.
 *
 * Mirrors aiti-codehub's provider HTTP semantics (timeouts, JSON parsing,
 * status -> error-code mapping) without cross-extension imports: deployed
 * extensions are self-contained directories.
 *
 * Joplin only accepts the auth token as a `token=` query parameter (verified
 * against the Joplin REST layer: it reads request.query.token and nothing
 * else), so the helper injects it once per request and redacts it from every
 * error message it builds - tokens must never reach logs or the browser.
 */

export type HttpErrorCode =
  | "auth" | "forbidden" | "rate_limited" | "not_found"
  | "bad_request" | "network" | "server" | "unknown";

/**
 * Same class name and shape as aiti-codehub's ForgeHttpError so the route
 * layer can map error kinds (auth / not_found / ...) for a third-party
 * provider via duck-typed recognition (aiti-codehub `isForgeHttpError`).
 */
export class ForgeHttpError extends Error {
  status?: number;
  code: HttpErrorCode;
  retryAt?: number;
  body?: unknown;

  constructor(message: string, opts: { status?: number; code?: HttpErrorCode; retryAt?: number; body?: unknown } = {}) {
    super(message);
    this.name = "ForgeHttpError";
    this.status = opts.status;
    this.code = opts.code || "unknown";
    this.retryAt = opts.retryAt;
    this.body = opts.body;
  }
}

/** Redact the query token and auth headers from error text (defense in
 *  depth; the route layer applies its own sanitizer afterwards). */
export function sanitizeErrorText(input: string): string {
  let s = String(input || "");
  s = s.replace(/token=[^&\s"'<>]+/gi, "token=***");
  s = s.replace(/\bAuthorization\s*[:=]\s*[^\s,;]+/gi, "Authorization: ***");
  return s.slice(0, 600);
}

function statusCode(status: number): HttpErrorCode {
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  if (status >= 400) return "bad_request";
  return "unknown";
}

function errorMessageOf(data: unknown, status: number): string {
  if (typeof data === "string" && data.trim()) return data.trim();
  if (data && typeof data === "object") {
    const o = data as Record<string, unknown>;
    for (const key of ["error", "message", "errorMessage"]) {
      if (typeof o[key] === "string" && (o[key] as string).trim()) return o[key] as string;
    }
  }
  return `HTTP ${status}`;
}

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface HttpResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

export interface JoplinHttp {
  readonly baseUrl: string;
  req<T = unknown>(path: string, opts?: HttpRequestOptions): Promise<HttpResponse<T>>;
  json<T = unknown>(path: string, opts?: HttpRequestOptions): Promise<T>;
}

export function createHttp(
  baseUrl: string,
  opts: { token?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): JoplinHttp {
  const base = baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  async function req<T = unknown>(path: string, ro: HttpRequestOptions = {}): Promise<HttpResponse<T>> {
    const url = new URL(base + (path.startsWith("/") ? path : `/${path}`));
    for (const [k, v] of Object.entries(ro.query || {})) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, String(v));
    }
    // Joplin auth: query token only (no Authorization header support).
    if (opts.token) url.searchParams.set("token", opts.token);

    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method: ro.method || "GET",
        headers: { accept: "application/json", ...(ro.headers || {}) },
        body: ro.body === undefined ? undefined : (typeof ro.body === "string" ? ro.body : JSON.stringify(ro.body)),
        signal: AbortSignal.timeout(ro.timeoutMs ?? timeoutMs),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ForgeHttpError(
        `cannot reach Joplin (${sanitizeErrorText(msg)}) - is Joplin running (or still starting up) and the Web Clipper service enabled?`,
        { code: "network" },
      );
    }

    const text = await res.text().catch(() => "");
    let data: unknown = text;
    if (text && /^[\[{]/.test(text.trim())) {
      try {
        data = JSON.parse(text);
      } catch { /* keep raw text */ }
    }

    if (!res.ok) {
      throw new ForgeHttpError(sanitizeErrorText(errorMessageOf(data, res.status)), {
        status: res.status,
        code: statusCode(res.status),
        body: data,
      });
    }
    return { data: data as T, status: res.status, headers: res.headers };
  }

  return {
    baseUrl: base,
    req,
    async json<T = unknown>(path: string, ro?: HttpRequestOptions): Promise<T> {
      const r = await req<T>(path, ro);
      return r.data;
    },
  };
}
