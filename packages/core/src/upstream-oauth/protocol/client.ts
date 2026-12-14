import type { AuthorizationServerMetadata, TokenEndpointAuthMethod } from './discovery.ts';
import { OAuthProtocolError, sanitizeOAuthError } from './errors.ts';
import { jsonObject, stringArray, type OAuthHttp } from './http.ts';

/** How the gateway identifies itself to the authorization server. */
export interface OAuthClient {
  clientId: string;
  /** Absent for a public client (`none`). */
  clientSecret?: string;
  authMethod: TokenEndpointAuthMethod;
}

const MAX_CLIENT_ID_CHARS = 512;
const MAX_CLIENT_SECRET_CHARS = 4096;

/**
 * Token endpoint authentication for a client id entered in the instance settings. Without a
 * secret it is a public client (`none`). With one, HTTP Basic is preferred (RFC 6749 requires
 * servers to support it, and it is the RFC 8414 default), `client_secret_post` is used when only
 * that is announced.
 */
export function configuredClient(
  as: AuthorizationServerMetadata,
  clientId: string,
  clientSecret: string | undefined,
): OAuthClient {
  if (!clientSecret) return { clientId, authMethod: 'none' };
  const announced = as.tokenEndpointAuthMethodsSupported;
  if (!announced || announced.includes('client_secret_basic')) {
    return { clientId, clientSecret, authMethod: 'client_secret_basic' };
  }
  if (announced.includes('client_secret_post')) {
    return { clientId, clientSecret, authMethod: 'client_secret_post' };
  }
  throw new OAuthProtocolError(
    'metadata',
    'The authorization server supports neither client_secret_basic nor client_secret_post',
  );
}

/** The method to ask for in a registration: a public client unless the server only takes secrets. */
function registrationAuthMethod(as: AuthorizationServerMetadata): TokenEndpointAuthMethod {
  const announced = as.tokenEndpointAuthMethodsSupported;
  if (!announced || announced.includes('none')) return 'none';
  if (announced.includes('client_secret_basic')) return 'client_secret_basic';
  if (announced.includes('client_secret_post')) return 'client_secret_post';
  return 'none';
}

const AUTH_METHODS = new Set<string>(['none', 'client_secret_basic', 'client_secret_post']);

/**
 * RFC 7591 dynamic client registration of the gateway as a client with exactly one redirect URI,
 * for the authorization code grant with refresh tokens.
 */
export async function registerClient(
  http: OAuthHttp,
  as: AuthorizationServerMetadata,
  options: { redirectUri: string; clientName: string; signal?: AbortSignal },
): Promise<OAuthClient> {
  if (!as.registrationEndpoint) {
    throw new OAuthProtocolError(
      'no_client',
      'The authorization server does not offer dynamic client registration; enter a client id',
    );
  }
  const requested = registrationAuthMethod(as);
  const res = await http.request({
    url: as.registrationEndpoint,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: options.clientName,
      redirect_uris: [options.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: requested,
    }),
    ...(options.signal && { signal: options.signal }),
  });
  const doc = jsonObject(res.body);
  if (res.status >= 500 || res.status === 429) {
    throw new OAuthProtocolError(
      'transient',
      `The client registration is not available (HTTP ${res.status})`,
      { status: res.status },
    );
  }
  if (res.status !== 200 && res.status !== 201) {
    throw new OAuthProtocolError(
      'registration',
      `The authorization server refused the client registration (${sanitizeOAuthError(doc?.error)})`,
      { oauthError: sanitizeOAuthError(doc?.error), status: res.status },
    );
  }
  const clientId = doc?.client_id;
  if (typeof clientId !== 'string' || !clientId || clientId.length > MAX_CLIENT_ID_CHARS) {
    throw new OAuthProtocolError('registration', 'The client registration returned no client id');
  }
  const redirects = stringArray(doc?.redirect_uris);
  if (redirects && !redirects.includes(options.redirectUri)) {
    throw new OAuthProtocolError(
      'registration',
      'The client registration did not keep the redirect URI',
    );
  }
  const secret = doc?.client_secret;
  const clientSecret =
    typeof secret === 'string' && secret && secret.length <= MAX_CLIENT_SECRET_CHARS
      ? secret
      : undefined;
  const granted = doc?.token_endpoint_auth_method;
  const authMethod =
    typeof granted === 'string' && AUTH_METHODS.has(granted)
      ? (granted as TokenEndpointAuthMethod)
      : requested;
  if (authMethod !== 'none' && !clientSecret) {
    throw new OAuthProtocolError(
      'registration',
      'The client registration requires a client secret but returned none',
    );
  }
  return authMethod === 'none'
    ? { clientId, authMethod }
    : { clientId, clientSecret: clientSecret!, authMethod };
}
