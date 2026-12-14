/**
 * How the upstream OAuth state of a remote MCP server is shown. The pages read the status with
 * `services.upstreamOAuth.getStatus` and hand this plain, serialisable shape to components.
 */

export type UpstreamOAuthState = 'not_authorized' | 'authorized' | 'reauthorization_required';

/** `UpstreamOAuthStatusDto` with dates as ISO strings and the user reduced to a name. */
export interface UpstreamOAuthInfo {
  status: UpstreamOAuthState;
  issuer: string | null;
  scope: string | null;
  clientId: string | null;
  clientSource: 'configured' | 'registered' | null;
  authorizedAt: string | null;
  authorizedBy: string | null;
  accessExpiresAt: string | null;
  lastRefreshAt: string | null;
  lastError: string | null;
  hasRefreshToken: boolean;
}

/** The part of the service's DTO this module reads (structural, so tests need no database). */
export interface UpstreamOAuthStatusSource {
  status: UpstreamOAuthState;
  issuer: string | null;
  scope: string | null;
  clientId: string | null;
  clientSource: 'configured' | 'registered' | null;
  authorizedAt: Date | null;
  authorizedBy: { username: string } | null;
  accessExpiresAt: Date | null;
  lastRefreshAt: Date | null;
  lastError: string | null;
  hasRefreshToken: boolean;
}

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

export function toUpstreamOAuthInfo(dto: UpstreamOAuthStatusSource): UpstreamOAuthInfo {
  return {
    status: dto.status,
    issuer: dto.issuer,
    scope: dto.scope,
    clientId: dto.clientId,
    clientSource: dto.clientSource,
    authorizedAt: iso(dto.authorizedAt),
    authorizedBy: dto.authorizedBy?.username ?? null,
    accessExpiresAt: iso(dto.accessExpiresAt),
    lastRefreshAt: iso(dto.lastRefreshAt),
    lastError: dto.lastError,
    hasRefreshToken: dto.hasRefreshToken,
  };
}

export type StatusTone = 'success' | 'warning' | 'danger' | 'default';

export interface StatusPresentation {
  label: string;
  tone: StatusTone;
  /** One sentence for the card and the overview. */
  summary: string;
  /** The call to action; `Authorize again` when something is stored already. */
  actionLabel: 'Authorize' | 'Authorize again';
  /** The server cannot be used until an administrator or the owner acts. */
  needsAction: boolean;
  /** Something is stored that can be disconnected. */
  canDisconnect: boolean;
}

export function presentStatus(status: UpstreamOAuthState): StatusPresentation {
  switch (status) {
    case 'authorized':
      return {
        label: 'Authorized',
        tone: 'success',
        summary: 'The gateway is signed in at the remote server.',
        actionLabel: 'Authorize again',
        needsAction: false,
        canDisconnect: true,
      };
    case 'reauthorization_required':
      return {
        label: 'Authorization required again',
        tone: 'danger',
        summary:
          'The remote server no longer accepts the stored authorization. Requests to this server fail until it is authorized again.',
        actionLabel: 'Authorize again',
        needsAction: true,
        canDisconnect: true,
      };
    case 'not_authorized':
      return {
        label: 'Not authorized',
        tone: 'warning',
        summary: 'The gateway is not signed in at the remote server yet, so it cannot be used.',
        actionLabel: 'Authorize',
        needsAction: true,
        canDisconnect: false,
      };
  }
}

/** Space-separated scopes as a list; `[]` for none. */
export function scopeList(scope: string | null): string[] {
  return scope ? scope.split(/\s+/).filter(Boolean) : [];
}

/** "abc123 (entered in the settings)" or "abc123 (registered by the gateway)". */
export function clientText(info: Pick<UpstreamOAuthInfo, 'clientId' | 'clientSource'>): string {
  if (!info.clientId) return 'Not registered yet';
  if (info.clientSource === 'registered') return `${info.clientId} (registered by the gateway)`;
  if (info.clientSource === 'configured') return `${info.clientId} (entered in the settings)`;
  return info.clientId;
}

/** `2026-12-11 20:04 UTC`; the same text on the server and in the browser. */
export function formatInstant(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * The access token's lifetime in words, with whether it renews itself. Access tokens are short
 * lived: without a refresh token the server needs a new authorization once this one runs out.
 */
export function accessTokenText(
  info: Pick<UpstreamOAuthInfo, 'accessExpiresAt' | 'hasRefreshToken' | 'status'>,
  now: Date,
): string {
  if (info.status === 'not_authorized') return 'No access token stored';
  const expires = info.accessExpiresAt ? new Date(info.accessExpiresAt) : null;
  const known = expires !== null && !Number.isNaN(expires.getTime());
  const when = known ? formatInstant(info.accessExpiresAt) : null;
  const expired = known && expires.getTime() <= now.getTime();
  const renewal = info.hasRefreshToken
    ? 'renews automatically'
    : 'cannot renew itself: authorize again when it runs out';
  if (!known) return info.hasRefreshToken ? 'Renews automatically' : 'Does not renew itself';
  if (expired) {
    return info.hasRefreshToken
      ? `Expired ${when}; the gateway renews it with the next request`
      : `Expired ${when}; it cannot renew itself, authorize again`;
  }
  return `Expires ${when}, ${renewal}`;
}

export type OAuthMarker = 'authorized' | 'denied' | 'failed';

/** The `?oauth=` marker the callback route adds; anything else is ignored. */
export function parseOAuthMarker(value: string | string[] | undefined): OAuthMarker | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === 'authorized' || first === 'denied' || first === 'failed' ? first : null;
}

export interface MarkerMessage {
  tone: 'success' | 'warning' | 'danger';
  title: string;
  description: string;
}

/**
 * The message for a marker. `place` says where the browser landed: a server's settings page, or
 * a list (the callback could not tell which server was meant).
 */
export function markerMessage(
  marker: OAuthMarker,
  place: 'server' | 'list' = 'server',
): MarkerMessage {
  if (place === 'list') {
    return {
      tone: 'danger',
      title: 'The authorization could not be completed',
      description:
        'The request was unknown or has expired, so nothing was stored. Open the server and choose “Authorize” to start again.',
    };
  }
  switch (marker) {
    case 'authorized':
      return {
        tone: 'success',
        title: 'The server is authorized',
        description:
          'The gateway is signed in at the remote server. Run “Test now” on the overview to check the connection.',
      };
    case 'denied':
      return {
        tone: 'warning',
        title: 'Authorization was declined',
        description:
          'The remote server did not grant access, so nothing was stored. Choose “Authorize” to try again.',
      };
    case 'failed':
      return {
        tone: 'danger',
        title: 'The authorization could not be completed',
        description:
          'Nothing was stored. The request may have expired or the remote server refused the exchange. Choose “Authorize” to start again.',
      };
  }
}

/** Only web addresses are followed after a successful `begin`. */
export function isFollowableUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}
