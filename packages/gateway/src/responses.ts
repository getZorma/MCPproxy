/**
 * Headers on every `/mcp/<slug>` response. `no-transform` and `X-Accel-Buffering: no` keep reverse
 * proxies from compressing or buffering request-scoped SSE streams.
 */
export const MCP_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store, no-transform',
  'x-accel-buffering': 'no',
};

/** Applies {@link MCP_RESPONSE_HEADERS} without touching the body, so streams stay streams. */
export function withMcpHeaders(res: Response, extra: Record<string, string> = {}): Response {
  const headers = { ...MCP_RESPONSE_HEADERS, ...extra };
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
