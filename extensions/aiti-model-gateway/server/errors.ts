/**
 * Error carrier + OpenAI-compatible error envelope.
 *
 * Every failure leaving the gateway is shaped as
 *   { "error": { "message", "type", "param"?, "code"? } }
 * so that client SDKs can surface it without special-casing us.
 */

export type GatewayErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "not_found_error"
  | "rate_limit_error"
  | "server_error"
  | "not_implemented";

export class GatewayError extends Error {
  status: number;
  type: GatewayErrorType;
  code?: string;
  param?: string;

  constructor(
    status: number,
    message: string,
    opts: { type?: GatewayErrorType; code?: string; param?: string } = {},
  ) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.type = opts.type
      ?? (status === 401 ? "authentication_error"
        : status === 404 ? "not_found_error"
        : status === 429 ? "rate_limit_error"
        : status >= 500 ? "server_error"
        : "invalid_request_error");
    this.code = opts.code;
    this.param = opts.param;
  }
}

export interface ErrorPayload {
  status: number;
  body: { error: { message: string; type: GatewayErrorType; param?: string; code?: string } };
}

/** Map any thrown value to an HTTP status + OpenAI error body. */
export function errorPayload(e: unknown): ErrorPayload {
  if (e instanceof GatewayError) {
    return {
      status: e.status,
      body: {
        error: {
          message: e.message,
          type: e.type,
          ...(e.param ? { param: e.param } : {}),
          ...(e.code ? { code: e.code } : {}),
        },
      },
    };
  }
  const message = e instanceof Error ? e.message : String(e);
  return {
    status: 500,
    body: { error: { message, type: "server_error", code: "internal_error" } },
  };
}

/** 501 helper for OpenAI endpoints this gateway intentionally does not implement. */
export function notImplemented(endpoint: string): GatewayError {
  return new GatewayError(501, `${endpoint} is not implemented by this gateway (chat completions, models and images are)`, {
    type: "not_implemented",
    code: "not_implemented",
    param: "endpoint",
  });
}
