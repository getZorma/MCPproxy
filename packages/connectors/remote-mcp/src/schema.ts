import { z } from 'zod';

/** RFC 9110 `token`: the characters a header name may consist of. */
export const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** An authentication scheme is a `token` as well (`Bearer`, `Token`, …); empty sends the raw value. */
export const HEADER_SCHEME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{0,64}$/;
/** Visible ASCII without spaces: no CR/LF or other control characters can reach a header line. */
export const CREDENTIAL_RE = /^[\x21-\x7e]*$/;
/** RFC 6749 scope tokens separated by single spaces, or nothing. */
export const SCOPES_RE = /^([\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*)?$/;

/**
 * Header names that must never carry the credential: hop-by-hop and framing headers, headers
 * that identify the target or the caller, and the headers the gateway forwards from the caller
 * (a credential there would replace what the MCP client sent).
 */
const RESERVED_HEADER_NAMES = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'cookie',
  'expect',
  'forwarded',
  'host',
  'keep-alive',
  'last-event-id',
  'origin',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'via',
]);

/** True if `name` may be configured as the credential header. */
export function isAllowedHeaderName(name: string): boolean {
  if (!HEADER_NAME_RE.test(name)) return false;
  const n = name.toLowerCase();
  return (
    !RESERVED_HEADER_NAMES.has(n) &&
    !n.startsWith('mcp-') &&
    !n.startsWith('proxy-') &&
    !n.startsWith('x-forwarded-') &&
    !n.startsWith('sec-')
  );
}

function isPlainEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.hash === '' && !value.includes('#') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/** True for an `http://` (unencrypted) endpoint. */
export function isPlainHttp(value: string): boolean {
  try {
    return new URL(value).protocol === 'http:';
  } catch {
    return false;
  }
}

export const remoteMcpConfigSchema = z.object({
  baseUrl: z
    .url({ protocol: /^https?$/, error: 'Must be an https:// or http:// URL' })
    .max(2048)
    .refine(isPlainEndpoint, 'The URL must not contain a #fragment or credentials')
    .meta({
      title: 'MCP endpoint URL',
      description:
        'Full address of the remote MCP server (Streamable HTTP), including the path, e.g. https://mcp.example.com/mcp. Plain http:// works with token authentication only and sends the token unencrypted.',
    }),
  auth: z.enum(['token', 'oauth']).default('token').meta({
    title: 'Authentication',
    description:
      '"token": a static token sent in a header. "oauth": the gateway signs in at the server with OAuth 2 (authorize after creating the server).',
  }),
  headerName: z
    .string()
    .refine(isAllowedHeaderName, 'Must be a valid HTTP header name that may carry a credential')
    .default('Authorization')
    .meta({
      title: 'Header name',
      description: 'Token authentication only: the header that carries the token.',
    }),
  headerScheme: z
    .string()
    .regex(HEADER_SCHEME_RE, 'Letters, digits and -._~+ only, without spaces (or empty)')
    .default('Bearer')
    .meta({
      title: 'Scheme',
      description:
        'Token authentication only: written before the token ("Bearer" sends "Bearer <token>"). Leave empty to send the token alone.',
    }),
  oauthClientId: z
    .string()
    .max(255)
    .regex(CREDENTIAL_RE, 'Visible characters only, without spaces')
    .default('')
    .meta({
      title: 'OAuth client ID',
      description:
        'OAuth only: the client ID registered at the server. Leave empty to register the gateway automatically (dynamic client registration).',
    }),
  oauthScopes: z
    .string()
    .max(1024)
    .regex(SCOPES_RE, 'Scopes separated by single spaces')
    .default('')
    .meta({
      title: 'OAuth scopes',
      description:
        'OAuth only: space-separated scopes to request. Leave empty for the scopes the server announces.',
    }),
});

export const remoteMcpSecretSchema = z.object({
  token: z
    .string()
    .max(8192)
    .regex(CREDENTIAL_RE, 'Visible characters only, without spaces or line breaks')
    .optional()
    .meta({
      title: 'Token',
      description: 'Token authentication only: the token for the remote server.',
    }),
  oauthClientSecret: z
    .string()
    .max(1024)
    .regex(CREDENTIAL_RE, 'Visible characters only, without spaces or line breaks')
    .optional()
    .meta({
      title: 'OAuth client secret',
      description:
        'OAuth only, for a pre-registered confidential client. Leave empty for public clients and dynamic registration.',
    }),
});

export type RemoteMcpConfig = z.infer<typeof remoteMcpConfigSchema>;
export type RemoteMcpSecrets = z.infer<typeof remoteMcpSecretSchema>;

/** Cross-field rules of a remote MCP instance (`ConnectorDefinition.checkInput`). */
export function checkRemoteMcpInput(
  cfg: RemoteMcpConfig,
  secrets: RemoteMcpSecrets,
): Record<string, string[]> | null {
  const errors: Record<string, string[]> = {};
  if (cfg.auth === 'oauth' && isPlainHttp(cfg.baseUrl)) {
    errors['config.baseUrl'] = ['OAuth needs an https:// URL'];
  }
  if (cfg.auth === 'token') {
    if (!secrets.token) errors['secrets.token'] = ['Required for token authentication'];
  } else if (secrets.oauthClientSecret && cfg.oauthClientId === '') {
    errors['config.oauthClientId'] = ['A client secret needs the client ID it belongs to'];
  }
  return Object.keys(errors).length > 0 ? errors : null;
}
