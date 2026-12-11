import type { GrantId, GroupId, InstanceId, UserId } from '@zorma/shared';
import { sql } from 'drizzle-orm';
import { check, index, mysqlTable, uniqueIndex } from 'drizzle-orm/mysql-core';
import { asciiVarchar, createdAt, datetime3, riskEnum, uuid } from './columns.ts';
import { instances } from './instances.ts';
import { userGroups, users } from './users.ts';

/**
 * A grant gives one subject (user XOR group) exactly one scope on one instance:
 * the whole instance (`tool_name` and `max_risk` NULL), all tools up to `max_risk`,
 * or the single tool `tool_name`.
 *
 * `subject_id` and `scope_key` are STORED generated columns backing the unique key, so that
 * duplicates are rejected even when the nullable columns are NULL. MySQL forbids cascading
 * foreign keys on base columns of generated columns and CHECK constraints, so `user_id` and
 * `group_id` use NO ACTION; services delete a subject's grants before deleting the subject.
 */
export const grants = mysqlTable(
  'grants',
  {
    id: uuid('id').$type<GrantId>().primaryKey(),
    instanceId: uuid('instance_id')
      .$type<InstanceId>()
      .notNull()
      .references(() => instances.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'no action' }),
    groupId: uuid('group_id')
      .$type<GroupId>()
      .references(() => userGroups.id, { onDelete: 'no action' }),
    toolName: asciiVarchar('tool_name', { length: 128 }),
    maxRisk: riskEnum('max_risk'),
    expiresAt: datetime3('expires_at'),
    createdBy: uuid('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    subjectId: uuid('subject_id')
      .notNull()
      .generatedAlwaysAs(sql`COALESCE(user_id, group_id)`, { mode: 'stored' }),
    scopeKey: asciiVarchar('scope_key', { length: 134 })
      .notNull()
      .generatedAlwaysAs(
        sql`CASE WHEN tool_name IS NOT NULL THEN CONCAT('t:', tool_name) WHEN max_risk IS NOT NULL THEN CONCAT('r:', max_risk) ELSE '*' END`,
        { mode: 'stored' },
      ),
  },
  (t) => [
    uniqueIndex('uq_grants').on(t.instanceId, t.subjectId, t.scopeKey),
    index('ix_grants_user').on(t.userId, t.instanceId, t.expiresAt, t.toolName, t.maxRisk),
    index('ix_grants_group').on(t.groupId, t.instanceId, t.expiresAt, t.toolName, t.maxRisk),
    check('ck_grants_one_subject', sql`(user_id IS NULL) <> (group_id IS NULL)`),
    check('ck_grants_one_scope', sql`tool_name IS NULL OR max_risk IS NULL`),
  ],
);
