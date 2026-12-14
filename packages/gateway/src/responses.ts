/**
 * Headers on every `/mcp/<slug>` response, whoever produced the body (the gateway, the MCP SDK or
 * a passthrough upstream). `/mcp` is served from the dashboard's origin, and the upstream of a
 * passthrough instance can belong to somebody who is not trusted (a user's own server), so none
 * of these is ever taken from an upstream answer:
 *
 * - `no-store`: a shared cache must not keep answers meant for one caller; `no-transform` and
 *   `X-Accel-Buffering: no` keep reverse proxies from compressing or buffering request-scoped SSE
 *   streams.
 * - `nosniff`, the restrictive CSP and `sandbox`: whatever a browser is made to open from this
 *   path is inert (no scripts, no framing, no sniffing into HTML).
 */
export const MCP_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store, no-transform',
  'x-accel-buffering': 'no',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
};

/**
 * Applies {@link MCP_RESPONSE_HEADERS} (replacing any value the response already carries) and
 * `extra` without touching the body, so streams stay streams.
 */
export function withMcpHeaders(res: Response, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { ...MCP_RESPONSE_HEADERS, ...extra };
  try {
    for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
    return res;
  } catch {
    // Immutable headers (e.g. a fetched response): rewrap around the same body stream.
    const copy = new Headers(res.headers);
    for (const [k, v] of Object.entries(headers)) copy.set(k, v);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: copy,
    });
  }
}

export function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
  id: string | number | null = null,
): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id }), {
    status,
    headers: { 'content-type': 'application/json', ...MCP_RESPONSE_HEADERS, ...headers },
  });
}

/** Same response for every token failure, so callers cannot tell them apart. */
export function invalidTokenResponse(): Response {
  return jsonRpcErrorResponse(401, -32001, 'Unauthorized', {
    'www-authenticate': 'Bearer error="invalid_token"',
  });
}

/** Same response for unknown, disabled, deleted or inaccessible instances. */
export function notFoundResponse(): Response {
  return jsonRpcErrorResponse(404, -32001, 'Not found');
}

export function methodNotAllowedResponse(): Response {
  return jsonRpcErrorResponse(405, -32000, 'Method not allowed', { allow: 'POST' });
}

export function forbiddenResponse(): Response {
  return jsonRpcErrorResponse(403, -32000, 'Forbidden');
}

export function payloadTooLargeResponse(): Response {
  return jsonRpcErrorResponse(413, -32000, 'Request body too large');
}

export function unsupportedMediaTypeResponse(): Response {
  return jsonRpcErrorResponse(
    415,
    -32000,
    'Unsupported Media Type: Content-Type must be application/json',
  );
}

export function tooManyRequestsResponse(): Response {
  return jsonRpcErrorResponse(429, -32000, 'Too many requests', { 'retry-after': '60' });
}

export function parseErrorResponse(): Response {
  return jsonRpcErrorResponse(400, -32700, 'Parse error');
}

export function invalidRequestResponse(message = 'Invalid Request'): Response {
  return jsonRpcErrorResponse(400, -32600, message);
}

export function internalErrorResponse(): Response {
  return jsonRpcErrorResponse(500, -32603, 'Internal error');
}

// ---------------------------------------------------------------------------------------------
// Passthrough instances. Messages are fixed texts: nothing of the upstream's answer, headers or
// error details ends up in them.

export const UPSTREAM_REJECTED_MESSAGE = "The upstream server rejected the gateway's credentials";
export const UPSTREAM_AUTHORIZATION_MESSAGE =
  'The upstream server is not authorized; authorize it again in the dashboard';
export const UPSTREAM_UNREACHABLE_MESSAGE = 'The upstream server could not be reached';
export const UPSTREAM_TIMEOUT_MESSAGE = 'The upstream server did not respond in time';
export const UPSTREAM_REDIRECT_MESSAGE =
  'The upstream server answered with a redirect, which is not followed';
export const UPSTREAM_INVALID_MESSAGE =
  'The upstream server sent an answer the gateway cannot pass on';
export const RATE_LIMITED_MESSAGE = 'Rate limit exceeded. Try again later.';
export const TOO_MANY_STREAMS_MESSAGE = 'Too many open requests; try again later';

type RpcId = string | number | null;

/** `502`: the upstream refused the gateway's own credential (never passed on as `401`). */
export function upstreamRejectedResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(502, -32001, UPSTREAM_REJECTED_MESSAGE, {}, id);
}

/** `503`: OAuth instance without a usable authorization. */
export function upstreamAuthorizationResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(503, -32001, UPSTREAM_AUTHORIZATION_MESSAGE, {}, id);
}

/** `502`: upstream unreachable, TLS failure, refused target address, failed client build. */
export function upstreamUnreachableResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(502, -32000, UPSTREAM_UNREACHABLE_MESSAGE, {}, id);
}

/** `504`: no response headers from the upstream in time. */
export function upstreamTimeoutResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(504, -32000, UPSTREAM_TIMEOUT_MESSAGE, {}, id);
}

/** `502`: the upstream answered with a 3xx. */
export function upstreamRedirectResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(502, -32000, UPSTREAM_REDIRECT_MESSAGE, {}, id);
}

/** `502`: an answer that cannot be passed on unchanged (a compressed body, a content type that is not JSON or an event stream). */
export function upstreamInvalidResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(502, -32000, UPSTREAM_INVALID_MESSAGE, {}, id);
}

/** `429`: the token's call or request budget is spent; nothing was forwarded. */
export function rateLimitedResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(429, -32000, RATE_LIMITED_MESSAGE, { 'retry-after': '60' }, id);
}

/** `429`: too many passthrough exchanges are open for the token, the user, the instance or the process. */
export function tooManyStreamsResponse(id: RpcId = null): Response {
  return jsonRpcErrorResponse(429, -32000, TOO_MANY_STREAMS_MESSAGE, { 'retry-after': '10' }, id);
}
