import { REMOTE_MCP_CONNECTOR_TYPE } from '@zorma/connector-remote-mcp';
import { normalizeScope } from './protocol/discovery.ts';

/**
 * The OAuth-relevant fields of a `remote-mcp` instance, read defensively from the stored config
 * (the connector's schema validated it on the way in; this module only needs four fields and must
 * not break on anything else).
 */
export interface OAuthInstanceConfig {
  /** Full URL of the remote MCP endpoint. */
  baseUrl: string;
  /** Configured client id; empty means dynamic client registration. */
  clientId: string;
  /** Configured scope, normalized; empty means "what the server asks for". */
  scopes: string;
}

/** An instance authenticates upstream with gateway-managed OAuth tokens. */
export function isOAuthInstance(row: { connectorTypeId: string; config: unknown }): boolean {
  return oauthConfigOf(row) !== null;
}

export function oauthConfigOf(row: {
  connectorTypeId: string;
  config: unknown;
}): OAuthInstanceConfig | null {
  if (row.connectorTypeId !== REMOTE_MCP_CONNECTOR_TYPE) return null;
  const config = row.config;
  if (config === null || typeof config !== 'object') return null;
  const c = config as Record<string, unknown>;
  if (c.auth !== 'oauth' || typeof c.baseUrl !== 'string' || !c.baseUrl) return null;
  return {
    baseUrl: c.baseUrl,
    clientId: typeof c.oauthClientId === 'string' ? c.oauthClientId.trim() : '',
    scopes: typeof c.oauthScopes === 'string' ? normalizeScope(c.oauthScopes) : '',
  };
}

/** The configured client secret from the opened instance secrets, if any. */
export function configuredClientSecret(secrets: unknown): string | undefined {
  if (secrets === null || typeof secrets !== 'object') return undefined;
  const value = (secrets as Record<string, unknown>).oauthClientSecret;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Config fields an upstream authorization is bound to: a token is issued by one server, for one
 * client. When one of them changes, stored tokens and pending authorization requests must go, so
 * a token issued for server A is never sent to server B. (Scopes and TLS settings need a new
 * authorization only by the user's choice; pending requests die with the revision bump anyway.)
 */
const BINDING_FIELDS = ['baseUrl', 'auth', 'oauthClientId'] as const;

export function oauthBindingChanged(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  return BINDING_FIELDS.some((key) => before[key] !== after[key]);
}
