import { OAuthProtocolError } from './errors.ts';
import { httpsUrl } from './http.ts';

export interface AuthorizationRequest {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
  scope?: string | undefined;
}

/**
 * The URL the browser is sent to. The endpoint comes from upstream metadata and is only ever a
 * redirect target, so it must be an absolute `https:` URL (never `javascript:`, `data:` or plain
 * http). Parameters the endpoint already carries are kept, except that the gateway's own values
 * replace any of the same name: metadata cannot pre-set the redirect URI or the challenge.
 */
export function buildAuthorizationUrl(request: AuthorizationRequest): string {
  const url = httpsUrl(request.authorizationEndpoint);
  if (!url) {
    throw new OAuthProtocolError('metadata', 'The authorization endpoint must be https://');
  }
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    state: request.state,
    code_challenge: request.codeChallenge,
    code_challenge_method: 'S256',
    resource: request.resource,
  };
  if (request.scope) params.scope = request.scope;
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}
