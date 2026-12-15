import { stripFieldPrefixes } from './tls-input.ts';

/**
 * Form logic of the "Remote MCP server" connector (`@zorma/connector-remote-mcp`): the state of
 * its purpose-built form, the payload the server actions take, the checks the connector will
 * repeat, and what a change does to a stored OAuth authorization. Pure, so it is unit-tested.
 *
 * The connector package is not imported here: this module runs in the browser and the package
 * brings the whole HTTP client along. A test keeps the rules below in step with its schema.
 */

/** `connector_types.id` of the connector (`REMOTE_MCP_CONNECTOR_TYPE`). */
export const REMOTE_MCP_TYPE = 'remote-mcp';

export const DEFAULT_HEADER_NAME = 'Authorization';
export const DEFAULT_HEADER_SCHEME = 'Bearer';

export type RemoteMcpAuth = 'token' | 'oauth';

/** Everything the form edits. Secrets live in memory only and are never filled from storage. */
export interface RemoteMcpFormValue {
  baseUrl: string;
  auth: RemoteMcpAuth;
  token: string;
  headerName: string;
  headerScheme: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScopes: string;
}

export type RemoteMcpField = keyof RemoteMcpFormValue;
export type RemoteMcpErrors = Partial<Record<RemoteMcpField, string>>;

export const EMPTY_REMOTE_MCP: RemoteMcpFormValue = {
  baseUrl: '',
  auth: 'token',
  token: '',
  headerName: DEFAULT_HEADER_NAME,
  headerScheme: DEFAULT_HEADER_SCHEME,
  oauthClientId: '',
  oauthClientSecret: '',
  oauthScopes: '',
};

const FIELDS: readonly RemoteMcpField[] = Object.keys(EMPTY_REMOTE_MCP) as RemoteMcpField[];

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/** The form value for a stored config. Secrets start empty. */
export function remoteMcpFromConfig(config: Record<string, unknown>): RemoteMcpFormValue {
  return {
    baseUrl: text(config.baseUrl, ''),
    auth: config.auth === 'oauth' ? 'oauth' : 'token',
    token: '',
    headerName: text(config.headerName, DEFAULT_HEADER_NAME),
    headerScheme: text(config.headerScheme, DEFAULT_HEADER_SCHEME),
    oauthClientId: text(config.oauthClientId, ''),
    oauthClientSecret: '',
    oauthScopes: text(config.oauthScopes, ''),
  };
}

// The connector's own rules (`packages/connectors/remote-mcp/src/schema.ts`).
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const HEADER_SCHEME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{0,64}$/;
const CREDENTIAL_RE = /^[\x21-\x7e]*$/;
const SCOPES_RE = /^([\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*)?$/;

/** Scopes as the connector stores them: single spaces, no leading or trailing blanks. */
export function normalizeScopes(scopes: string): string {
  return scopes.trim().split(/\s+/).filter(Boolean).join(' ');
}

function urlProblem(raw: string): string | null {
  const value = raw.trim();
  if (value === '') return 'The endpoint URL is required.';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Enter a full address such as https://mcp.example.com/mcp.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'The URL must start with https:// or http://.';
  }
  if (url.username !== '' || url.password !== '') {
    return 'The URL must not contain a user name or password.';
  }
  if (value.includes('#')) return 'The URL must not contain a #fragment.';
  return null;
}

/** True for an `http://` endpoint, whose requests and token travel unencrypted. */
export function isPlainHttpUrl(raw: string): boolean {
  try {
    return new URL(raw.trim()).protocol === 'http:';
  } catch {
    return false;
  }
}

export interface ValidateOptions {
  /** The token is required (a new server, or an edit that replaces the stored secrets). */
  requireToken: boolean;
}

/** Client-side check of the form; the services repeat it and own the final say. */
export function validateRemoteMcp(
  value: RemoteMcpFormValue,
  options: ValidateOptions,
): RemoteMcpErrors {
  const errors: RemoteMcpErrors = {};
  const url = urlProblem(value.baseUrl);
  if (url) errors.baseUrl = url;
  else if (value.auth === 'oauth' && isPlainHttpUrl(value.baseUrl)) {
    errors.baseUrl = 'OAuth needs an https:// URL.';
  }

  if (value.auth === 'token') {
    const token = value.token.trim();
    if (token === '') {
      if (options.requireToken) errors.token = 'The token is required for token authentication.';
    } else if (!CREDENTIAL_RE.test(token)) {
      errors.token = 'Visible characters only, without spaces or line breaks.';
    }
    if (!HEADER_NAME_RE.test(value.headerName.trim())) {
      errors.headerName = 'Enter a valid HTTP header name, for example Authorization.';
    }
    if (!HEADER_SCHEME_RE.test(value.headerScheme.trim())) {
      errors.headerScheme = 'Letters, digits and -._~+ only, without spaces (or leave it empty).';
    }
  } else {
    const clientId = value.oauthClientId.trim();
    const secret = value.oauthClientSecret.trim();
    if (clientId.length > 255 || !CREDENTIAL_RE.test(clientId)) {
      errors.oauthClientId = 'Visible characters only, without spaces.';
    }
    if (secret !== '' && !CREDENTIAL_RE.test(secret)) {
      errors.oauthClientSecret = 'Visible characters only, without spaces or line breaks.';
    }
    if (secret !== '' && clientId === '' && !errors.oauthClientId) {
      errors.oauthClientId = 'A client secret needs the client ID it belongs to.';
    }
    if (!SCOPES_RE.test(normalizeScopes(value.oauthScopes))) {
      errors.oauthScopes = 'Scopes separated by spaces.';
    }
  }
  return errors;
}

export interface RemoteMcpPayload {
  config: Record<string, string>;
  /** Only what the chosen mode uses, and only what was typed. */
  secrets: Record<string, string>;
}

/**
 * What the create, probe and update actions take. Settings of the other authentication mode go
 * back to their defaults, so a stored config never carries stale values of a mode that is off.
 */
export function toRemoteMcpPayload(value: RemoteMcpFormValue): RemoteMcpPayload {
  const token = value.auth === 'token';
  const config: Record<string, string> = {
    baseUrl: value.baseUrl.trim(),
    auth: value.auth,
    headerName: token ? value.headerName.trim() || DEFAULT_HEADER_NAME : DEFAULT_HEADER_NAME,
    // An empty scheme is meaningful (the raw token is sent), so it is sent as typed.
    headerScheme: token ? value.headerScheme.trim() : DEFAULT_HEADER_SCHEME,
    oauthClientId: token ? '' : value.oauthClientId.trim(),
    oauthScopes: token ? '' : normalizeScopes(value.oauthScopes),
  };
  const secrets: Record<string, string> = {};
  if (token && value.token.trim() !== '') secrets.token = value.token.trim();
  if (!token && value.oauthClientSecret.trim() !== '') {
    secrets.oauthClientSecret = value.oauthClientSecret.trim();
  }
  return { config, secrets };
}

/** The credential header a token server will send, with a placeholder for the token. */
export function headerExample(
  value: Pick<RemoteMcpFormValue, 'headerName' | 'headerScheme'>,
): string {
  const name = value.headerName.trim() || DEFAULT_HEADER_NAME;
  const scheme = value.headerScheme.trim();
  return `${name}: ${scheme ? `${scheme} ` : ''}<token>`;
}

/** Field errors of a service failure (`config.baseUrl`, `secrets.token`) by plain field name. */
export function remoteMcpErrorsFrom(fieldErrors: Record<string, string> | undefined): {
  fields: RemoteMcpErrors;
  /** Messages for keys the form has no field for (`secrets`, `config`, …). */
  other: string[];
} {
  const fields: RemoteMcpErrors = {};
  const other: string[] = [];
  for (const [key, message] of Object.entries(stripFieldPrefixes(fieldErrors))) {
    if ((FIELDS as readonly string[]).includes(key)) fields[key as RemoteMcpField] = message;
    else if (message) other.push(message);
  }
  return { fields, other };
}

/** The OAuth state of a stored server as far as a change is concerned. */
export type AuthorizationState =
  'none' | 'not_authorized' | 'authorized' | 'reauthorization_required';

export interface ChangeImpact {
  /** Nothing differs from what is stored. */
  unchanged: boolean;
  /**
   * The endpoint, the authentication mode or the OAuth client changed: the stored secrets are
   * replaced (the form asks for them again) and any stored authorization is discarded.
   */
  replacesSecrets: boolean;
  /** A stored authorization will be lost by saving. */
  discardsAuthorization: boolean;
  /** After saving, the server needs an authorization (OAuth mode, nothing valid stored). */
  needsAuthorization: boolean;
  /** Only the scopes changed while an authorization exists: they apply to the next one. */
  scopesApplyLater: boolean;
}

function same(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/**
 * What saving `next` over `stored` does. The service wipes a stored authorization when the
 * endpoint, the authentication mode, the OAuth client ID or any secret changes.
 */
export function describeChange(
  stored: RemoteMcpFormValue,
  next: RemoteMcpFormValue,
  authorization: AuthorizationState,
): ChangeImpact {
  const binding =
    !same(stored.baseUrl, next.baseUrl) ||
    stored.auth !== next.auth ||
    (next.auth === 'oauth' && !same(stored.oauthClientId, next.oauthClientId));
  const scopes =
    next.auth === 'oauth' &&
    stored.auth === 'oauth' &&
    normalizeScopes(stored.oauthScopes) !== normalizeScopes(next.oauthScopes);
  const tokenMode =
    next.auth === 'token' &&
    (!same(stored.headerName, next.headerName) || !same(stored.headerScheme, next.headerScheme));
  const hasAuthorization =
    authorization === 'authorized' || authorization === 'reauthorization_required';
  return {
    unchanged: !binding && !scopes && !tokenMode,
    replacesSecrets: binding,
    discardsAuthorization: binding && hasAuthorization,
    needsAuthorization: next.auth === 'oauth' && (binding || authorization !== 'authorized'),
    scopesApplyLater: !binding && scopes && hasAuthorization,
  };
}

/** The input of `updateConfig`: the secrets go along only when the change replaces them. */
export function toUpdateInput(
  stored: RemoteMcpFormValue,
  next: RemoteMcpFormValue,
): { config: Record<string, string>; secrets?: Record<string, string> } {
  const { config, secrets } = toRemoteMcpPayload(next);
  const impact = describeChange(stored, next, 'none');
  return impact.replacesSecrets ? { config, secrets } : { config };
}

/** The input of `rotateSecrets`: the one secret of the current mode. */
export function toRotateInput(value: RemoteMcpFormValue): Record<string, string> {
  return toRemoteMcpPayload(value).secrets;
}

/** "Access token (Authorization: Bearer)" or "OAuth 2", for lists and the overview. */
export function authSummary(config: Record<string, unknown>): string {
  if (config.auth === 'oauth') return 'OAuth 2';
  const name = text(config.headerName, DEFAULT_HEADER_NAME);
  const scheme = text(config.headerScheme, DEFAULT_HEADER_SCHEME);
  return `Access token (${name}${scheme ? `: ${scheme}` : ''})`;
}

export function isOAuthConfig(config: Record<string, unknown>): boolean {
  return config.auth === 'oauth';
}
