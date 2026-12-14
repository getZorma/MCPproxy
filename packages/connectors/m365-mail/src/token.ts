import { createHash, randomUUID, sign } from 'node:crypto';
import type { KeyObject, X509Certificate } from 'node:crypto';
import { upstreamFetch } from '@zorma/connector-sdk';
import type { UpstreamDispatcher } from '@zorma/connector-sdk';
import { M365Error, toM365Error } from './errors.ts';

/** Refresh this long before the token expires. */
const EARLY_REFRESH_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 15_000;

export type ClientCredential =
  | { kind: 'client_secret'; secret: string }
  | { kind: 'certificate'; certificate: X509Certificate; privateKey: KeyObject };

export interface TokenSourceOptions {
  upstream: UpstreamDispatcher;
  /** `https://login.microsoftonline.com` (overridable for tests). */
  authorityUrl: string;
  /** Resource of the requested token, `https://graph.microsoft.com`. */
  resource: string;
  tenantId: string;
  clientId: string;
  credential: ClientCredential;
  now?: () => number;
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

/** Signed client assertion (RFC 7523) with the `x5t#S256` header Entra ID expects. */
export function clientAssertion(
  credential: Extract<ClientCredential, { kind: 'certificate' }>,
  clientId: string,
  audience: string,
  nowMs: number,
): string {
  const header = {
    alg: 'PS256',
    typ: 'JWT',
    'x5t#S256': b64url(createHash('sha256').update(credential.certificate.raw).digest()),
  };
  const now = Math.floor(nowMs / 1000);
  const payload = {
    aud: audience,
    iss: clientId,
    sub: clientId,
    jti: randomUUID(),
    nbf: now - 60,
    iat: now,
    exp: now + 600,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: credential.privateKey,
    padding: 6, // RSA_PKCS1_PSS_PADDING
    saltLength: 32,
  });
  return `${input}.${b64url(signature)}`;
}

/** Messages for the Entra error codes an administrator most likely runs into. */
const AADSTS_HINTS: Record<string, string> = {
  AADSTS7000215: 'the client secret is wrong',
  AADSTS7000222: 'the client secret has expired',
  AADSTS700027: 'the certificate is not registered on the app registration, or has expired',
  AADSTS700016: 'there is no application with this client ID in the tenant',
  AADSTS90002: 'the tenant does not exist',
  AADSTS900023: 'the tenant ID is not valid',
  AADSTS700024: 'the client assertion is outside its validity period (check the server clock)',
  AADSTS7000112: 'the application is disabled',
  AADSTS50034: 'the application or tenant does not exist',
};

/**
 * Client-credentials token source for one app registration. Tokens are kept in memory until
 * shortly before they expire; parallel callers share one request. Token material is never
 * returned in errors.
 */
export class TokenSource {
  readonly #opts: TokenSourceOptions;
  #cached: CachedToken | undefined;
  #pending: Promise<CachedToken> | undefined;

  constructor(options: TokenSourceOptions) {
    this.#opts = options;
  }

  get tokenUrl(): string {
    return `${this.#opts.authorityUrl}/${encodeURIComponent(this.#opts.tenantId)}/oauth2/v2.0/token`;
  }

  #now(): number {
    return this.#opts.now?.() ?? Date.now();
  }

  /** Current access token. `rejected`: a token Graph just refused, forces a new one. */
  async accessToken(options: { signal?: AbortSignal; rejected?: string } = {}): Promise<string> {
    const cached = this.#cached;
    if (
      cached &&
      cached.value !== options.rejected &&
      cached.expiresAt - EARLY_REFRESH_MS > this.#now()
    ) {
      return cached.value;
    }
    if (cached && cached.value === options.rejected) this.#cached = undefined;
    this.#pending ??= this.#request(options.signal).finally(() => {
      this.#pending = undefined;
    });
    return (await this.#pending).value;
  }

  async #request(signal: AbortSignal | undefined): Promise<CachedToken> {
    const o = this.#opts;
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: o.clientId,
      scope: `${o.resource}/.default`,
    });
    if (o.credential.kind === 'client_secret') {
      form.set('client_secret', o.credential.secret);
    } else {
      form.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
      form.set(
        'client_assertion',
        clientAssertion(o.credential, o.clientId, this.tokenUrl, this.#now()),
      );
    }
    let res;
    try {
      res = await upstreamFetch(o.upstream, {
        url: this.tokenUrl,
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal,
        timeoutMs: TOKEN_TIMEOUT_MS,
        maxResponseBytes: 256 * 1024,
      });
    } catch (err) {
      throw toM365Error(err, 'Microsoft Entra ID');
    }
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(res.body) as Record<string, unknown>;
    } catch {
      // handled below
    }
    if (res.status === 200 && typeof body.access_token === 'string') {
      const expiresIn = Number(body.expires_in);
      const token = {
        value: body.access_token,
        expiresAt:
          this.#now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
      };
      this.#cached = token;
      return token;
    }
    const description = typeof body.error_description === 'string' ? body.error_description : '';
    const code = /AADSTS\d+/.exec(description)?.[0];
    const hint = code ? AADSTS_HINTS[code] : undefined;
    const status = res.status;
    if (status >= 500 || status === 429) {
      throw new M365Error('unavailable', `Microsoft Entra ID is unavailable (HTTP ${status}).`, {
        status,
        retryable: true,
      });
    }
    throw new M365Error(
      'unauthenticated',
      `The gateway could not sign in to Microsoft 365${code ? ` (${code}${hint ? `: ${hint}` : ''})` : typeof body.error === 'string' ? ` (${body.error.slice(0, 60)})` : ''}. An administrator must check the server credentials.`,
      { status, details: code ? { aadsts: code } : undefined },
    );
  }
}

/** The `roles` claim of an access token (decoded, not verified; for the connection test only). */
export function tokenRoles(accessToken: string): string[] {
  const part = accessToken.split('.')[1];
  if (!part) return [];
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as {
      roles?: unknown;
    };
    return Array.isArray(claims.roles)
      ? claims.roles.filter((r): r is string => typeof r === 'string')
      : [];
  } catch {
    return [];
  }
}
