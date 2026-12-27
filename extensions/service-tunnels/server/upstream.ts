/**
 * Upstream request override (Host / headers / path rewrite + response fixes).
 *
 * Structural mirror of service-tunnels' `UpstreamRequestOverride`: the
 * extension ships against a published library floor, so it cannot import the
 * type until that floor carries it. The library validates the shape at the
 * expose boundary; this module only types the form/API payload and applies it
 * on pi-web's in-process middleware path (which never goes through nginx).
 * Semantics are intentionally identical to the library implementation:
 * strip -> add -> regex, query preserved, `$host`/`$http_host`/`$remote_addr`/
 * `$scheme` template variables.
 */

export interface UpstreamRewrite {
  stripPrefix?: string;
  addPrefix?: string;
  pattern?: string;
  replacement?: string;
}

export interface UpstreamResponseFixes {
  redirect?: boolean;
  cookiePath?: boolean;
  forwardedPrefix?: boolean;
}

export interface UpstreamRequestOverride {
  host?: string;
  headers?: Record<string, string | null>;
  rewrite?: UpstreamRewrite;
  response?: UpstreamResponseFixes;
}

export interface UpstreamTemplateVars {
  host: string;
  httpHost: string;
  remoteAddr: string;
  scheme: string;
}

/** Shallow, fail-open shape filter for API/preset input. Real validation
 *  (header names, control chars, regex, prefixes) happens in the library. */
export function normalizeUpstreamPayload(raw: unknown): UpstreamRequestOverride | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: UpstreamRequestOverride = {};
  if (typeof o.host === "string" && o.host.trim()) out.host = o.host.trim();
  if (o.headers && typeof o.headers === "object" && !Array.isArray(o.headers)) {
    const headers: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(o.headers as Record<string, unknown>)) {
      if (typeof v === "string") headers[k] = v;
      else if (v === null) headers[k] = null;
    }
    if (Object.keys(headers).length) out.headers = headers;
  }
  if (o.rewrite && typeof o.rewrite === "object" && !Array.isArray(o.rewrite)) {
    const r = o.rewrite as Record<string, unknown>;
    const rewrite: UpstreamRewrite = {};
    for (const k of ["stripPrefix", "addPrefix", "pattern", "replacement"] as const) {
      if (typeof r[k] === "string" && r[k] !== "") rewrite[k] = r[k];
    }
    if (Object.keys(rewrite).length) out.rewrite = rewrite;
  }
  if (o.response && typeof o.response === "object" && !Array.isArray(o.response)) {
    const r = o.response as Record<string, unknown>;
    const response: UpstreamResponseFixes = {};
    for (const k of ["redirect", "cookiePath", "forwardedPrefix"] as const) {
      if (typeof r[k] === "boolean") response[k] = r[k];
    }
    if (Object.keys(response).length) out.response = response;
  }
  return Object.keys(out).length ? out : undefined;
}

export function expandUpstreamVariables(value: string, vars: UpstreamTemplateVars): string {
  return value.replace(/\$(host|http_host|remote_addr|scheme)/g, (_m, name: string) => {
    switch (name) {
      case "host":
        return vars.host;
      case "http_host":
        return vars.httpHost;
      case "remote_addr":
        return vars.remoteAddr;
      case "scheme":
        return vars.scheme;
      default:
        return "";
    }
  });
}

export function applyUpstreamRewrite(url: string, rewrite?: UpstreamRewrite): string {
  if (!rewrite) return url;
  const q = url.indexOf("?");
  let path = q >= 0 ? url.slice(0, q) : url;
  const query = q >= 0 ? url.slice(q) : "";
  const strip = rewrite.stripPrefix;
  if (strip && (path === strip || path.startsWith(`${strip}/`))) {
    path = path.slice(strip.length) || "/";
  }
  if (rewrite.addPrefix) {
    path = `${rewrite.addPrefix}${path.startsWith("/") ? path : `/${path}`}`;
  }
  if (rewrite.pattern) {
    try {
      path = path.replace(new RegExp(rewrite.pattern), rewrite.replacement ?? "");
    } catch {
      // The library validates at expose time; a corrupt persisted value must
      // not break the middleware (fail open to the un-rewritten path).
    }
  }
  return path + query;
}

export interface UpstreamPrefixMap {
  upstreamPrefix: string;
  externalPrefix: string;
}

export function upstreamPrefixMap(rewrite?: UpstreamRewrite): UpstreamPrefixMap | null {
  if (!rewrite) return null;
  const strip = rewrite.stripPrefix && rewrite.stripPrefix !== "/" ? rewrite.stripPrefix : "";
  const add = rewrite.addPrefix && rewrite.addPrefix !== "/" ? rewrite.addPrefix : "";
  if (!strip && !add) return null;
  return {
    upstreamPrefix: add ? `${add}/` : "/",
    externalPrefix: strip ? `${strip}/` : "/",
  };
}

export function externalPrefixPath(map: UpstreamPrefixMap): string {
  return map.externalPrefix.replace(/\/+$/, "");
}

function joinPrefix(prefix: string, rest: string): string {
  if (!rest) return prefix;
  return prefix.endsWith("/") ? prefix + rest : `${prefix}/${rest}`;
}

/** Map an upstream Location/Refresh URL back to the external prefix. */
export function mapUpstreamLocation(location: string, appOrigin: string, map: UpstreamPrefixMap): string {
  const origin = appOrigin.replace(/\/+$/, "");
  const { upstreamPrefix, externalPrefix } = map;
  if (location.startsWith(origin)) {
    const rest = location.slice(origin.length);
    if (!rest) return externalPrefix;
    if (rest.startsWith(upstreamPrefix)) return joinPrefix(externalPrefix, rest.slice(upstreamPrefix.length));
    if (upstreamPrefix === "/" && rest.startsWith("/")) return joinPrefix(externalPrefix, rest.slice(1));
    return location;
  }
  if (location.startsWith(upstreamPrefix)) return joinPrefix(externalPrefix, location.slice(upstreamPrefix.length));
  return location;
}

/** Map a Set-Cookie Path attribute back to the external prefix. */
export function mapUpstreamCookiePath(cookie: string, map: UpstreamPrefixMap): string {
  return cookie.replace(/(;\s*path=)([^;]+)/i, (_m, key: string, value: string) => {
    const v = value.trim();
    const exact = map.upstreamPrefix.endsWith("/") ? map.upstreamPrefix.slice(0, -1) : map.upstreamPrefix;
    let mapped = v;
    if (v === map.upstreamPrefix || v === exact) {
      mapped = map.externalPrefix.endsWith("/") ? map.externalPrefix.slice(0, -1) : map.externalPrefix;
    } else if (v.startsWith(map.upstreamPrefix)) {
      mapped = joinPrefix(map.externalPrefix, v.slice(map.upstreamPrefix.length));
    }
    return `${key}${mapped || "/"}`;
  });
}

/** Template values from an incoming middleware Request (nginx-compatible
 *  meaning of $host / $http_host / $remote_addr / $scheme). */
export function upstreamVarsFromRequest(req: Request): UpstreamTemplateVars {
  const httpHost = req.headers.get("host") ?? "";
  let host = httpHost;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end > 0 ? host.slice(1, end) : host.replace(/[[\]]/g, "");
  } else {
    host = host.split(":")[0] ?? "";
  }
  return {
    host: host.toLowerCase(),
    httpHost,
    remoteAddr: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "",
    scheme: req.headers.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(/:$/, ""),
  };
}
