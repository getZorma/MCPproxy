import { OAuthProtocolError } from './errors.ts';
import { httpsUrl, jsonObject, stringArray, type OAuthHttp } from './http.ts';

/**
 * Discovery as the MCP authorization specification (revisions 2025-06-18 and 2025-11-25)
 * describes it: protected resource metadata (RFC 9728) names the authorization server, whose
 * metadata (RFC 8414 or OpenID Connect discovery) names the endpoints. Every document is
 * untrusted input; every URL in it is fetched through the caller's {@link OAuthHttp}, which
 * applies the instance's target-address policy and TLS settings.
 */

export type TokenEndpointAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

/** What the gateway uses of an authorization server's metadata, validated. */
export interface AuthorizationServerMetadata {
  /** Exactly as the metadata states it (RFC 9207 compares `iss` with this string). */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  /** As announced; undefined when the server did not say (RFC 8414 default: `client_secret_basic`). */
  tokenEndpointAuthMethodsSupported?: string[];
  scopesSupported?: string[];
  /** RFC 9207 `authorization_response_iss_parameter_supported`. */
  issParameterSupported: boolean;
}

export interface DiscoveryResult {
  /** RFC 8707 resource indicator sent with every authorization and token request. */
  resource: string;
  /** Where the protected resource metadata was found; undefined for servers without one. */
  resourceMetadataUrl?: string;
  /**
   * Scope to request when none is configured: the `scope` of the server's `401` challenge,
   * otherwise the protected resource's `scopes_supported` (the MCP scope selection strategy).
   */
  defaultScope?: string;
  authorizationServer: AuthorizationServerMetadata;
}

/** The MCP server URL as a resource indicator: the URL without fragment (RFC 8707, MCP spec). */
export function canonicalResourceUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.hash = '';
  return url.href;
}

const MAX_CHALLENGE_CHARS = 8192;
const TOKEN_CHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;

/**
 * Parameters of the first `Bearer` challenge of a `WWW-Authenticate` header (RFC 9110 syntax:
 * several challenges, quoted or plain values), keys lower-cased. Undefined without one.
 */
export function parseBearerChallenge(header: string): Record<string, string> | undefined {
  const text = header.slice(0, MAX_CHALLENGE_CHARS);
  let i = 0;
  let found: Record<string, string> | undefined;
  let inBearer = false;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i]!)) i++;
    const start = i;
    while (i < text.length && TOKEN_CHAR.test(text[i]!)) i++;
    const token = text.slice(start, i);
    if (!token) {
      i++;
      continue;
    }
    let j = i;
    while (j < text.length && text[j] === ' ') j++;
    if (text[j] !== '=') {
      // A token not followed by `=` starts the next challenge.
      if (found && inBearer) return found;
      inBearer = token.toLowerCase() === 'bearer';
      if (inBearer) found = {};
      continue;
    }
    i = j + 1;
    while (i < text.length && text[i] === ' ') i++;
    let value = '';
    if (text[i] === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length) i++;
        value += text[i];
        i++;
      }
      i++;
    } else {
      const from = i;
      while (i < text.length && text[i] !== ',' && !/\s/.test(text[i]!)) i++;
      value = text.slice(from, i);
    }
    if (inBearer && found && !(token.toLowerCase() in found)) found[token.toLowerCase()] = value;
  }
  return found;
}

type WellKnownForm = 'insert' | 'root' | 'append';

/** `/.well-known/<suffix>` in the three placements RFC 8414, RFC 9728 and OIDC use. */
function wellKnownUrl(base: URL, suffix: string, form: WellKnownForm): string {
  const path = base.pathname.replace(/\/+$/, '');
  switch (form) {
    case 'insert':
      return `${base.origin}/.well-known/${suffix}${path}`;
    case 'root':
      return `${base.origin}/.well-known/${suffix}`;
    case 'append':
      return `${base.origin}${path}/.well-known/${suffix}`;
  }
}

function unique(urls: string[]): string[] {
  return [...new Set(urls)];
}

/**
 * The resource the metadata describes must be the MCP server itself: same origin, and its path a
 * prefix of the server's path on a segment boundary (`https://host/` or `https://host/mcp` for
 * `https://host/mcp`). Anything else would let one server send the gateway to tokens meant for
 * another resource.
 */
function resourceCovers(resource: URL, server: URL): boolean {
  if (resource.origin !== server.origin || resource.search) return false;
  const prefix = resource.pathname.replace(/\/+$/, '');
  const path = server.pathname.replace(/\/+$/, '');
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
}

interface ProtectedResource {
  resource: string;
  metadataUrl: string;
  authorizationServer: string;
  scopesSupported?: string[];
}

function parseProtectedResource(
  doc: Record<string, unknown>,
  metadataUrl: string,
  server: URL,
): ProtectedResource {
  const resource = httpsUrl(doc.resource);
  if (!resource || !resourceCovers(resource, server)) {
    throw new OAuthProtocolError(
      'metadata',
      'The protected resource metadata describes a different resource than this server',
    );
  }
  // The first usable entry, as the exact string: the server's own metadata must repeat it.
  const issuer = (stringArray(doc.authorization_servers) ?? []).find((s) => {
    const url = httpsUrl(s);
    return url !== undefined && !url.search;
  });
  if (!issuer) {
    throw new OAuthProtocolError(
      'metadata',
      'The protected resource metadata names no usable authorization server (https:// required)',
    );
  }
  const scopes = stringArray(doc.scopes_supported);
  return {
    // As stated (validated above): the authorization server may compare it as a string.
    resource: doc.resource as string,
    metadataUrl,
    authorizationServer: issuer,
    ...(scopes && scopes.length > 0 && { scopesSupported: scopes }),
  };
}

/** Body of the unauthenticated request that asks the MCP server for its `401` challenge. */
const PROBE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'mcp-gateway', version: '1.0.0' },
  },
});

interface Challenge {
  resourceMetadata?: string;
  scope?: string;
}

/**
 * Sends one unauthenticated MCP request and reads the `WWW-Authenticate` challenge of a `401`.
 * Best effort: a server that answers differently, or not at all, just has no challenge, and
 * discovery continues with the well-known locations (which fail loudly if the host is
 * unreachable).
 */
async function readChallenge(
  http: OAuthHttp,
  server: URL,
  signal: AbortSignal | undefined,
): Promise<Challenge> {
  try {
    const res = await http.request({
      url: server,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: PROBE_BODY,
      ...(signal && { signal }),
    });
    if (res.status !== 401) return {};
    const params = parseBearerChallenge(res.headers['www-authenticate'] ?? '');
    if (!params) return {};
    return {
      ...(params.resource_metadata && { resourceMetadata: params.resource_metadata }),
      ...(params.scope?.trim() && { scope: normalizeScope(params.scope) }),
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return {};
  }
}

async function findProtectedResource(
  http: OAuthHttp,
  server: URL,
  challenge: Challenge,
  signal: AbortSignal | undefined,
): Promise<ProtectedResource | undefined> {
  const candidates: string[] = [];
  const announced = challenge.resourceMetadata ? httpsUrl(challenge.resourceMetadata) : undefined;
  if (announced) candidates.push(announced.href);
  candidates.push(
    wellKnownUrl(server, 'oauth-protected-resource', 'insert'),
    wellKnownUrl(server, 'oauth-protected-resource', 'root'),
  );
  for (const url of unique(candidates)) {
    const res = await http.request({
      url,
      method: 'GET',
      headers: { accept: 'application/json' },
      ...(signal && { signal }),
    });
    if (res.status !== 200) continue;
    const doc = jsonObject(res.body);
    if (!doc) continue;
    return parseProtectedResource(doc, url, server);
  }
  return undefined;
}

/** RFC 8414 says "identical"; `https://as` and `https://as/` are one URL, so both are accepted. */
function sameIssuer(stated: string, expected: string): boolean {
  if (stated === expected) return true;
  const a = httpsUrl(stated);
  const b = httpsUrl(expected);
  return (
    a !== undefined &&
    b !== undefined &&
    a.pathname === '/' &&
    b.pathname === '/' &&
    !a.search &&
    !b.search &&
    a.origin === b.origin
  );
}

function parseAuthorizationServer(
  doc: Record<string, unknown>,
  expectedIssuer: string,
): AuthorizationServerMetadata {
  if (typeof doc.issuer !== 'string' || !sameIssuer(doc.issuer, expectedIssuer)) {
    throw new OAuthProtocolError(
      'metadata',
      'The authorization server metadata names a different issuer than the one asked for',
    );
  }
  const authorization = httpsUrl(doc.authorization_endpoint);
  const token = httpsUrl(doc.token_endpoint);
  if (!authorization || !token) {
    throw new OAuthProtocolError(
      'metadata',
      'The authorization server must offer https:// authorization and token endpoints',
    );
  }
  const responseTypes = stringArray(doc.response_types_supported);
  if (!responseTypes?.includes('code')) {
    throw new OAuthProtocolError(
      'metadata',
      'The authorization server does not support the authorization code flow',
    );
  }
  const grantTypes = stringArray(doc.grant_types_supported);
  if (grantTypes && !grantTypes.includes('authorization_code')) {
    throw new OAuthProtocolError(
      'metadata',
      'The authorization server does not support the authorization code grant',
    );
  }
  // The MCP specification: a client must refuse to proceed when the server does not announce
  // PKCE with S256 (a missing field included).
  if (!stringArray(doc.code_challenge_methods_supported)?.includes('S256')) {
    throw new OAuthProtocolError(
      'metadata',
      'The authorization server does not support PKCE with S256, which is required',
    );
  }
  const registration = httpsUrl(doc.registration_endpoint);
  const revocation = httpsUrl(doc.revocation_endpoint);
  const authMethods = stringArray(doc.token_endpoint_auth_methods_supported);
  const scopes = stringArray(doc.scopes_supported);
  return {
    issuer: doc.issuer,
    authorizationEndpoint: authorization.href,
    tokenEndpoint: token.href,
    // Optional endpoints that break the https rule are left out; they are never needed.
    ...(registration && { registrationEndpoint: registration.href }),
    ...(revocation && { revocationEndpoint: revocation.href }),
    ...(authMethods && { tokenEndpointAuthMethodsSupported: authMethods }),
    ...(scopes && scopes.length > 0 && { scopesSupported: scopes }),
    issParameterSupported: doc.authorization_response_iss_parameter_supported === true,
  };
}

/**
 * Authorization server metadata in the order the MCP specification gives: for an issuer with a
 * path, RFC 8414 with path insertion, OpenID Connect discovery with path insertion, then with
 * path appending; for an issuer without a path, RFC 8414, then OpenID Connect discovery.
 */
export async function discoverAuthorizationServer(
  http: OAuthHttp,
  issuer: string,
  signal?: AbortSignal,
): Promise<AuthorizationServerMetadata> {
  const base = httpsUrl(issuer);
  if (!base || base.search) {
    throw new OAuthProtocolError('metadata', 'The authorization server URL must be https://');
  }
  const hasPath = base.pathname.replace(/\/+$/, '') !== '';
  const candidates = hasPath
    ? [
        wellKnownUrl(base, 'oauth-authorization-server', 'insert'),
        wellKnownUrl(base, 'openid-configuration', 'insert'),
        wellKnownUrl(base, 'openid-configuration', 'append'),
      ]
    : [
        wellKnownUrl(base, 'oauth-authorization-server', 'root'),
        wellKnownUrl(base, 'openid-configuration', 'root'),
      ];
  for (const url of candidates) {
    const res = await http.request({
      url,
      method: 'GET',
      headers: { accept: 'application/json' },
      ...(signal && { signal }),
    });
    if (res.status >= 500 || res.status === 429) {
      throw new OAuthProtocolError(
        'transient',
        `The authorization server is not available (HTTP ${res.status})`,
        { status: res.status },
      );
    }
    if (res.status !== 200) continue;
    const doc = jsonObject(res.body);
    if (!doc) {
      throw new OAuthProtocolError('metadata', 'The authorization server metadata is not JSON');
    }
    return parseAuthorizationServer(doc, issuer);
  }
  throw new OAuthProtocolError(
    'discovery',
    'The authorization server publishes no OAuth metadata (RFC 8414 or OpenID Connect discovery)',
  );
}

/** Space-separated scope with single spaces. */
export function normalizeScope(scope: string): string {
  return scope.trim().split(/\s+/).filter(Boolean).join(' ');
}

/**
 * Finds the authorization server of an MCP server. Without protected resource metadata (servers
 * built for the 2025-03-26 revision) the MCP server's origin is taken as the issuer.
 */
export async function discover(
  http: OAuthHttp,
  mcpUrl: string,
  signal?: AbortSignal,
): Promise<DiscoveryResult> {
  const server = httpsUrl(mcpUrl);
  if (!server) throw new OAuthProtocolError('metadata', 'The server URL must be https://');
  const challenge = await readChallenge(http, server, signal);
  // Network failures propagate: a host that cannot be reached is reported as such, not as "no
  // metadata".
  const prm = await findProtectedResource(http, server, challenge, signal);
  const issuer = prm?.authorizationServer ?? server.origin;
  const authorizationServer = await discoverAuthorizationServer(http, issuer, signal);
  const scopes = prm?.scopesSupported;
  const defaultScope = challenge.scope ?? (scopes ? normalizeScope(scopes.join(' ')) : undefined);
  return {
    resource: prm?.resource ?? canonicalResourceUrl(mcpUrl),
    ...(prm && { resourceMetadataUrl: prm.metadataUrl }),
    ...(defaultScope && { defaultScope }),
    authorizationServer,
  };
}
