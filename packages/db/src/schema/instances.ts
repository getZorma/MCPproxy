import type { InstanceId, UserId } from '@zorma/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  json,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  text,
  varchar,
} from 'drizzle-orm/mysql-core';
import {
  asciiVarchar,
  binaryBytes,
  blobBytes,
  createdAt,
  datetime3,
  riskEnum,
  updatedAt,
  uuid,
} from './columns.ts';
import { connectorTypes } from './connectors.ts';
import { users } from './users.ts';

/**
 * MCP server instances. Never hard-deleted: soft delete sets `deleted_at`, wipes the secrets and
 * keeps the slug reserved (the slug is immutable and never reused). The only rows that ever
 * disappear are user-owned instances (`owner_user_id`), together with their owner.
 */
export const instances = mysqlTable(
  'instances',
  {
    id: uuid('id').$type<InstanceId>().primaryKey(),
    slug: asciiVarchar('slug', { length: 48 }).notNull().unique('uq_instances_slug'),
    connectorTypeId: asciiVarchar('connector_type_id', { length: 64 })
      .notNull()
      .references(() => connectorTypes.id),
    displayName: varchar('display_name', { length: 255 }).notNull(),
    config: json('config').$type<Record<string, unknown>>().notNull(),
    secretsCiphertext: blobBytes('secrets_ciphertext'),
    secretsKeyId: asciiVarchar('secrets_key_id', { length: 64 }),
    /** When the secrets were last set or replaced. */
    secretsRotatedAt: datetime3('secrets_rotated_at'),
    tlsMode: mysqlEnum('tls_mode', ['system', 'custom_ca', 'pinned', 'insecure'])
      .notNull()
      .default('system'),
    tlsCaPem: text('tls_ca_pem'),
    tlsFingerprintSha256: binaryBytes('tls_fingerprint_sha256', { length: 32 }),
    tlsObservedFingerprintSha256: binaryBytes('tls_observed_fingerprint_sha256', { length: 32 }),
    enabled: boolean('enabled').notNull().default(true),
    maxRisk: riskEnum('max_risk').notNull().default('destructive'),
    /** Incremented on every config or secret change (client cache key). */
    revision: bigint('revision', { mode: 'number', unsigned: true }).notNull().default(1),
    lastTestAt: datetime3('last_test_at'),
    lastTestOk: boolean('last_test_ok'),
    lastTestError: text('last_test_error'),
    createdBy: uuid('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    /**
     * NULL = managed by administrators and reached through grants. Set = owned by this user:
     * only the owner has any rights on it (no administrator, no grant, no group). Never changes
     * after creation. Deleting the owner removes the row (the one exception to "never
     * hard-deleted"): nobody else may ever see its configuration.
     */
    ownerUserId: uuid('owner_user_id')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: datetime3('deleted_at'),
  },
  (t) => [
    index('ix_instances_owner').on(t.ownerUserId, t.deletedAt),
    check(
      'ck_instances_slug',
      sql`CHAR_LENGTH(slug) BETWEEN 3 AND 48 AND REGEXP_LIKE(slug, '^[a-z0-9]+(-[a-z0-9]+)*$', 'c')`,
    ),
    check(
      'ck_instances_secrets',
      sql`deleted_at IS NOT NULL OR (secrets_ciphertext IS NOT NULL AND secrets_key_id IS NOT NULL)`,
    ),
  ],
);

/** Per-instance tool switch. Absent row = tool enabled. */
export const instanceToolOverrides = mysqlTable(
  'instance_tool_overrides',
  {
    instanceId: uuid('instance_id')
      .$type<InstanceId>()
      .notNull()
      .references(() => instances.id, { onDelete: 'cascade' }),
    toolName: asciiVarchar('tool_name', { length: 128 }).notNull(),
    enabled: boolean('enabled').notNull(),
  },
  (t) => [primaryKey({ columns: [t.instanceId, t.toolName] })],
);
