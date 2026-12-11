import type { ApiTokenId, InstanceId, UserId } from '@zorma/shared';
import { index, mysqlEnum, mysqlTable, primaryKey, varchar } from 'drizzle-orm/mysql-core';
import {
  asciiChar,
  asciiVarchar,
  binaryBytes,
  createdAt,
  datetime3,
  riskEnum,
  uuid,
} from './columns.ts';
import { instances } from './instances.ts';
import { users } from './users.ts';

/** API tokens; only the SHA-256 of the secret part is stored. */
export const apiTokens = mysqlTable(
  'api_tokens',
  {
    id: uuid('id').$type<ApiTokenId>().primaryKey(),
    userId: uuid('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: mysqlEnum('kind', ['pat', 'oauth_access', 'oauth_refresh']).notNull().default('pat'),
    name: varchar('name', { length: 128 }),
    publicId: asciiChar('public_id', { length: 24 }).notNull().unique('uq_api_tokens_public_id'),
    secretSha256: binaryBytes('secret_sha256', { length: 32 }).notNull(),
    maxRisk: riskEnum('max_risk'),
    expiresAt: datetime3('expires_at'),
    revokedAt: datetime3('revoked_at'),
    lastUsedAt: datetime3('last_used_at'),
    lastUsedIp: asciiVarchar('last_used_ip', { length: 45 }),
    createdAt: createdAt(),
  },
  (t) => [
    index('ix_api_tokens_user').on(t.userId, t.kind),
    index('ix_api_tokens_expires').on(t.expiresAt),
  ],
);

/** Instance allow-list of a token. No rows = token may reach every instance it has grants for. */
export const apiTokenInstances = mysqlTable(
  'api_token_instances',
  {
    tokenId: uuid('token_id')
      .$type<ApiTokenId>()
      .notNull()
      .references(() => apiTokens.id, { onDelete: 'cascade' }),
    instanceId: uuid('instance_id')
      .$type<InstanceId>()
      .notNull()
      .references(() => instances.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.tokenId, t.instanceId] }),
    index('ix_ati_instance').on(t.instanceId),
  ],
);
