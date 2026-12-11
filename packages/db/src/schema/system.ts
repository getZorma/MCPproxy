import type { UserId } from '@zorma/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  int,
  json,
  mysqlTable,
  primaryKey,
  tinyint,
} from 'drizzle-orm/mysql-core';
import { asciiVarchar, datetime3, updatedAt, uuid } from './columns.ts';

export const settings = mysqlTable('settings', {
  name: asciiVarchar('name', { length: 128 }).primaryKey(),
  value: json('value').$type<unknown>().notNull(),
  updatedBy: uuid('updated_by').$type<UserId>(),
  updatedAt: updatedAt(),
});

/**
 * Exactly one row (id = 1, inserted by the migrate script). Every policy-relevant write
 * increments `policy_epoch` in the same transaction.
 */
export const gatewayMeta = mysqlTable(
  'gateway_meta',
  {
    id: tinyint('id', { unsigned: true }).primaryKey(),
    policyEpoch: bigint('policy_epoch', { mode: 'number', unsigned: true }).notNull().default(1),
  },
  () => [check('ck_gateway_meta_single_row', sql`id = 1`)],
);

/** Fixed-window rate limit counters. */
export const rateCounters = mysqlTable(
  'rate_counters',
  {
    bucket: asciiVarchar('bucket', { length: 191 }).notNull(),
    windowStart: datetime3('window_start').notNull(),
    hits: int('hits', { unsigned: true }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.bucket, t.windowStart] }),
    index('ix_rate_counters_window').on(t.windowStart),
  ],
);
