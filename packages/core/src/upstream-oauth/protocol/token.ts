import type { OAuthClient } from './client.ts';
import { OAuthProtocolError, sanitizeOAuthError } from './errors.ts';
import { jsonObject, type OAuthHttp } from './http.ts';

/** A validated token response. */
export interface TokenSet {
  accessToken: string;
  tokenType: 'bearer';
  /** Seconds; undefined when the server did not say (the token is used until it is rejected). */
  expiresIn?: number;
  refreshToken?: string;
  /** Granted scope, when the server states it. */
  scope?: string;
}

const MAX_TOKEN_CHARS = 16 * 1024;
const MAX_SCOPE_CHARS = 2048;
/** Longer lifetimes are clamped: a year is plenty, and the date must stay representable. */
const MAX_EXPIRES_IN_SECONDS = 366 * 24 * 3600;

/** `application/x-www-form-urlencoded` encoding, also used inside HTTP Basic (RFC 6749 §2.3.1). */
function formEncode(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '+');
}

function basicAuth(clientId: string, clientSecret: string): string {
  const raw = `${formEncode(clientId)}:${formEncode(clientSecret)}`;
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
}

/** Form body and headers of a request to the token or revocation endpoint, with client authentication. */
function clientRequest(
  client: OAuthClient,
  params: Record<string, string>,
): { headers: Record<string, string>; body: string } {
  const form = new URLSearchParams(params);
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  switch (client.authMethod) {
    case 'none':
      form.set('client_id', client.clientId);
      break;
    case 'client_secret_post':
      form.set('client_id', client.clientId);
      form.set('client_secret', client.clientSecret ?? '');
      break;
    case 'client_secret_basic':
      headers.authorization = basicAuth(client.clientId, client.clientSecret ?? '');
      break;
  }
  return { headers, body: form.toString() };
}

function parseExpiresIn(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.floor(n), MAX_EXPIRES_IN_SECONDS);
}

function parseTokenResponse(doc: Record<string, unknown>): TokenSet {
  const accessToken = doc.access_token;
  if (typeof accessToken !== 'string' || !accessToken || accessToken.length > MAX_TOKEN_CHARS) {
    throw new OAuthProtocolError('invalid_response', 'The token response has no access token');
  }
  if (typeof doc.token_type !== 'string' || doc.token_type.toLowerCase() !== 'bearer') {
    throw new OAuthProtocolError(
      'invalid_response',
      'The token response is not a bearer token, which is the only kind supported',
    );
  }
  const refresh = doc.refresh_token;
  const scope = doc.scope;
  const expiresIn = parseExpiresIn(doc.expires_in);
  return {
    accessToken,
    tokenType: 'bearer',
    ...(expiresIn !== undefined && { expiresIn }),
    ...(typeof refresh === 'string' &&
      refresh &&
      refresh.length <= MAX_TOKEN_CHARS && { refreshToken: refresh }),
    ...(typeof scope === 'string' &&
      scope.trim() &&
      scope.length <= MAX_SCOPE_CHARS && { scope: scope.trim().split(/\s+/).join(' ') }),
  };
}

async function tokenRequest(
  http: OAuthHttp,
  tokenEndpoint: string,
  client: OAuthClient,
  params: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<TokenSet> {
  const res = await http.request({
    url: tokenEndpoint,
    method: 'POST',
    ...clientRequest(client, params),
    ...(signal && { signal }),
  });
  const doc = jsonObject(res.body);
  if (res.status === 200 && doc) return parseTokenResponse(doc);
  const oauthError = sanitizeOAuthError(doc?.error);
  if (
    res.status >= 500 ||
    res.status === 429 ||
    oauthError === 'temporarily_unavailable' ||
    oauthError === 'server_error'
  ) {
    throw new OAuthProtocolError(
      'transient',
      `The authorization server is not available (HTTP ${res.status})`,
      { status: res.status, oauthError },
    );
  }
  if ((res.status === 400 || res.status === 401) && doc?.error !== undefined) {
    throw new OAuthProtocolError(
      'oauth_error',
      `The authorization server refused the request (${oauthError})`,
      { status: res.status, oauthError },
    );
  }
  throw new OAuthProtocolError(
    'invalid_response',
    `Unexpected answer from the token endpoint (HTTP ${res.status})`,
    { status: res.status },
  );
}

export interface CodeExchange {
  tokenEndpoint: string;
  client: OAuthClient;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  resource: string;
  signal?: AbortSignal;
}

/** Authorization code grant with PKCE and the resource indicator (RFC 6749, 7636, 8707). */
export function exchangeCode(http: OAuthHttp, request: CodeExchange): Promise<TokenSet> {
  return tokenRequest(
    http,
    request.tokenEndpoint,
    request.client,
    {
      grant_type: 'authorization_code',
      code: request.code,
      redirect_uri: request.redirectUri,
      code_verifier: request.codeVerifier,
      resource: request.resource,
    },
    request.signal,
  );
}

export interface RefreshRequest {
  tokenEndpoint: string;
  client: OAuthClient;
  refreshToken: string;
  resource: string;
  signal?: AbortSignal;
}

/** Refresh token grant; no `scope`, so the original grant is kept (RFC 6749 §6). */
export function refreshTokens(http: OAuthHttp, request: RefreshRequest): Promise<TokenSet> {
  return tokenRequest(
    http,
    request.tokenEndpoint,
    request.client,
    {
      grant_type: 'refresh_token',
      refresh_token: request.refreshToken,
      resource: request.resource,
    },
    request.signal,
  );
}

export interface RevocationRequest {
  revocationEndpoint: string;
  client: OAuthClient;
  token: string;
  tokenTypeHint: 'refresh_token' | 'access_token';
  signal?: AbortSignal;
}

/** RFC 7009 token revocation. Resolves to whether the server confirmed it (HTTP 200). */
export async function revokeToken(http: OAuthHttp, request: RevocationRequest): Promise<boolean> {
  const res = await http.request({
    url: request.revocationEndpoint,
    method: 'POST',
    ...clientRequest(request.client, {
      token: request.token,
      token_type_hint: request.tokenTypeHint,
    }),
    ...(request.signal && { signal: request.signal }),
  });
  return res.status === 200;
}
