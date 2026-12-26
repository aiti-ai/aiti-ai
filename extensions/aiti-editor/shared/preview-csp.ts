/**
 * Preview CSP builders shared by the HTML preview client (srcdoc) and server
 * (served documents) — one judgement, no copy drift.
 *
 * Two modes exist:
 *   - sandboxed (untrusted): origin isolation comes from `sandbox` (opaque origin);
 *     media is blocked unless the document is trusted.
 *   - trusted: the sandbox is lifted (the user confirmed, or the static audit
 *     proved the document has no script and no risky construct). A *tight* CSP is
 *     layered on top of the trusted case so "no script" is not the only defence:
 *     no network egress (connect/form/frame/object/worker), media only from the
 *     preview namespace and inline data.
 *
 * `source` is the CSP source expression for the preview namespace: an explicit
 * origin for srcdoc (its own origin is opaque even when the base URL is set) and
 * `'self'` for served documents (same origin as pi-web once trusted).
 */

/** Tight CSP: the document may render its own content but cannot talk to the network. */
export function tightPreviewCsp(source: string, opts: { base?: boolean } = {}): string {
  const s = String(source || "").trim();
  const withSrc = (head: string) => head + (s ? " " + s : "");
  const list = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    withSrc("style-src 'unsafe-inline'"),
    withSrc("img-src data: blob:"),
    withSrc("media-src data: blob:"),
    withSrc("font-src data:"),
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "manifest-src 'none'",
  ];
  // base-uri falls back to default-src; an injected <base> needs the namespace source.
  list.push(opts.base && s ? "base-uri " + s : "base-uri 'none'");
  return list.join("; ");
}
