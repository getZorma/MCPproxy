import type { ApiTokenId, InstanceId, UserId } from '@zorma/shared';
import {
  bigint,
  index,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  smallint,
  varchar,
} from 'drizzle-orm/mysql-core';
import { asciiVarchar, binaryBytes, createdAt, riskEnum, uuid } from './columns.ts';

// Audit tables have no foreign keys by design and keep snapshots of username and slug.

export const auditToolCalls = mysqlTable(
  'audit_tool_calls',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    ts: createdAt('ts'),
    requestId: asciiVarchar('request_id', { length: 64 }).notNull(),
    userId: uuid('user_id').$type<UserId>(),
    username: varchar('username', { length: 64 }).notNull(),
    tokenId: uuid('token_id').$type<ApiTokenId>(),
    sourceIp: asciiVarchar('source_ip', { length: 45 }),
    clientName: varchar('client_name', { length: 255 }),
    instanceId: uuid('instance_id').$type<InstanceId>(),
    instanceSlug: asciiVarchar('instance_slug', { length: 48 }),
    /**
     * Snapshot of `instances.owner_user_id` at the time of the call: NULL for an admin-managed
     * instance (and when no instance is recorded). Rows with an owner are the owner's alone:
     * administrators never see them, and the snapshot keeps that true after the instance and its
     * owner are gone.
     */
    instanceOwnerId: uuid('instance_owner_id').$type<UserId>(),
    toolName: asciiVarchar('tool_name', { length: 128 }),
    risk: riskEnum('risk'),
    decision: mysqlEnum('decision', ['allow', 'deny']).notNull(),
    denyReason: asciiVarchar('deny_reason', { length: 64 }),
    matchedGrantIds: json('matched_grant_ids').$type<string[]>(),
    argsRedacted: json('args_redacted').$type<unknown>(),
    argsSha256: binaryBytes('args_sha256', { length: 32 }),
    // Same values, same order as TOOL_CALL_OUTCOMES in @zorma/shared (asserted in schema.test.ts).
    outcome: mysqlEnum('outcome', [
      'ok',
      'tool_error',
      'upstream_error',
      'timeout',
      'not_executed',
      'cancelled',
    ]).notNull(),
    upstreamStatus: smallint('upstream_status'),
    durationMs: int('duration_ms', { unsigned: true }),
    resultBytes: int('result_bytes', { unsigned: true }),
  },
  (t) => [
    index('ix_atc_ts').on(t.ts),
    index('ix_atc_user_ts').on(t.userId, t.ts),
    index('ix_atc_instance_ts').on(t.instanceId, t.ts),
    index('ix_atc_request').on(t.requestId),
  ],
);

export const auditAdminEvents = mysqlTable(
  'audit_admin_events',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    ts: createdAt('ts'),
    requestId: asciiVarchar('request_id', { length: 64 }).notNull(),
    actorUserId: uuid('actor_user_id').$type<UserId>(),
    actorUsername: varchar('actor_username', { length: 64 }).notNull(),
    sourceIp: asciiVarchar('source_ip', { length: 45 }),
    action: asciiVarchar('action', { length: 64 }).notNull(),
    targetType: asciiVarchar('target_type', { length: 32 }).notNull(),
    targetId: asciiVarchar('target_id', { length: 64 }),
    targetLabel: varchar('target_label', { length: 255 }),
    diff: json('diff').$type<unknown>(),
  },
  (t) => [
    index('ix_aae_ts').on(t.ts),
    index('ix_aae_actor_ts').on(t.actorUserId, t.ts),
    index('ix_aae_target_ts').on(t.targetType, t.targetId, t.ts),
  ],
);
