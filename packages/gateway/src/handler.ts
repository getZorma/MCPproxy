import { parseBearer } from '@zorma/auth';

const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };

function jsonRpcError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

/** Same response for every token failure, so callers cannot tell them apart. */
export function invalidTokenResponse(): Response {
  return jsonRpcError(401, -32001, 'Unauthorized', {
    'www-authenticate': 'Bearer error="invalid_token"',
  });
}

/** Same response for unknown, disabled, deleted or inaccessible instances. */
export function notFoundResponse(): Response {
  return jsonRpcError(404, -32001, 'Not found');
}

export function methodNotAllowedResponse(): Response {
  return jsonRpcError(405, -32000, 'Method not allowed', { allow: 'POST' });
}

/**
 * Framework-free handling of `POST /mcp/<slug>`. Authenticates the bearer token before looking
 * at the slug (see docs/architecture.md, "HTTP behaviour of /mcp/<slug>").
 */
export async function handleMcpRequest(req: Request, slug: string): Promise<Response> {
  void slug;
  if (req.method !== 'POST') return methodNotAllowedResponse();
  const token = parseBearer(req.headers.get('authorization'));
  if (token === null) return invalidTokenResponse();
  return jsonRpcError(501, -32603, 'Not implemented');
}
