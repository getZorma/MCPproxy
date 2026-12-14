import type { InstanceId, UserId } from '@zorma/shared';
import { sql } from 'drizzle-orm';
import { bigint, check, index, json, mysqlEnum, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import {
  asciiVarchar,
  binaryBytes,
  blobBytes,
  createdAt,
  datetime3,
  updatedAt,
  uuid,
} from './columns.ts';
import { instances } from './instances.ts';
import { users } from './users.ts';

export type OauthTokenEndpointAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
export type OauthClientSource = 'configured' | 'registered';

/** Non-secret OAuth facts of an instance: where to authorize and refresh, and as which client. */
export interface InstanceOauthMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  tokenEndpointAuthMethod: OauthTokenEndpointAuthMethod;
  /** RFC 8707 resource indicator: the canonical URL of the MCP server. */
  resource: string;
  resourceMetadataUrl?: string;
  clientId: string;
  clientSource: OauthClientSource;
  /**
   * The instance's base URL (the MCP endpoint) at the time the authorization was completed. A
   * token source bound to another base URL hands out nothing: the access token was issued for
   * this endpoint only. Absent on authorizations stored before the field existed (not checked).
   */
  baseUrl?: string;
  /** Scope the authorization server granted, space-separated. */
  scope?: string;
  /**
   * Redirect URI a `registered` client was registered with. Such a client is reused for later
   * authorizations of the same instance only while issuer and redirect URI are unchanged; the
   * services drop this field when the server stops accepting the client, which ends the reuse.
   */
  redirectUri?: string;
}

/** Snapshot of everything the callback needs to finish one authorization request. */
export interface InstanceOauthFlowContext extends Omit<InstanceOauthMetadata, 'scope'> {
  redirectUri: string;
  /** Scope that was requested, space-separated. */
  scope?: string;
  /** RFC 9207: the authorization server announces an `iss` response parameter. */
  issParameterSupported?: boolean;
}

/**
 * Upstream OAuth 2 state of an instance, one row per instance that authenticates upstream with
 * OAuth instead of a static token. OAuth tokens rotate, so they live here and not in
 * `instances.secrets_ciphertext`. `secrets_ciphertext` is a SecretBox ciphertext (AES-256-GCM,
 * AAD `instance-oauth:<instanceId>`) of a JSON object with the access token, the refresh token
 * and a dynamically registered client secret; `metadata` holds only non-secret data. Both
 * secret columns are NULL until the first authorization. The row disappears with its instance
 * row (cascade); the services delete it on soft delete and whenever the base URL, the auth mode
 * or the OAuth client changes.
 */
export const instanceOauth = mysqlTable(
  'instance_oauth',
  {
    instanceId: uuid('instance_id')
      .$type<InstanceId>()
      .primaryKey()
      .references(() => instances.id, { onDelete: 'cascade' }),
    status: mysqlEnum('status', ['not_authorized', 'authorized', 'reauthorization_required'])
      .notNull()
      .default('not_authorized'),
    metadata: json('metadata').$type<InstanceOauthMetadata>().notNull(),
    secretsCiphertext: blobBytes('secrets_ciphertext'),
    secretsKeyId: asciiVarchar('secrets_key_id', { length: 64 }),
    /** Expiry of the current access token. */
    accessExpiresAt: datetime3('access_expires_at'),
    authorizedAt: datetime3('authorized_at'),
    authorizedBy: uuid('authorized_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    lastRefreshAt: datetime3('last_refresh_at'),
    lastError: varchar('last_error', { length: 255 }),
    /** Incremented on every token change: optimistic concurrency for token refresh. */
    version: bigint('version', { mode: 'number', unsigned: true }).notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  () => [
    check(
      'ck_instance_oauth_secrets',
      sql`(secrets_ciphertext IS NULL) = (secrets_key_id IS NULL)`,
    ),
  ],
);

/**
 * Pending upstream authorization requests (authorization code flow with PKCE): short-lived and
 * single use. Only the SHA-256 of the random `state` is stored, so the table cannot be used to
 * complete a flow. `verifier_ciphertext` is a SecretBox ciphertext of the PKCE code verifier
 * (AAD `oauth-flow:<id>`). `instance_revision` is the instance revision the flow started on;
 * the callback refuses to finish when the instance changed in between. Rows disappear with their
 * instance row (cascade) and with the user who started them; the services delete them on soft
 * delete and whenever the base URL, the auth mode or the OAuth client changes, and a job purges
 * expired and consumed ones.
 */
export const instanceOauthFlows = mysqlTable(
  'instance_oauth_flows',
  {
    id: uuid('id').primaryKey(),
    /** SHA-256 of the random `state` parameter. */
    stateHash: binaryBytes('state_hash', { length: 32 })
      .notNull()
      .unique('uq_instance_oauth_flows_state'),
    instanceId: uuid('instance_id')
      .$type<InstanceId>()
      .notNull()
      .references(() => instances.id, { onDelete: 'cascade' }),
    /** Who started the flow; only this user may finish it. */
    userId: uuid('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    instanceRevision: bigint('instance_revision', { mode: 'number', unsigned: true }).notNull(),
    verifierCiphertext: blobBytes('verifier_ciphertext').notNull(),
    verifierKeyId: asciiVarchar('verifier_key_id', { length: 64 }).notNull(),
    context: json('context').$type<InstanceOauthFlowContext>().notNull(),
    createdAt: createdAt(),
    expiresAt: datetime3('expires_at').notNull(),
    consumedAt: datetime3('consumed_at'),
  },
  (t) => [
    index('ix_instance_oauth_flows_expires').on(t.expiresAt),
    index('ix_instance_oauth_flows_instance').on(t.instanceId),
  ],
);
