import type { UserId } from '@zorma/shared';
import { index, int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { asciiVarchar, binaryBytes, createdAt, datetime3, uuid } from './columns.ts';
import { users } from './users.ts';

/** Dashboard sessions, keyed by the SHA-256 of the cookie value. */
export const sessions = mysqlTable(
  'sessions',
  {
    idSha256: binaryBytes('id_sha256', { length: 32 }).primaryKey(),
    userId: uuid('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    csrfSecret: binaryBytes('csrf_secret', { length: 32 }).notNull(),
    mfaAt: datetime3('mfa_at'),
    reauthAt: datetime3('reauth_at'),
    /**
     * Wrong credentials entered through this session in a row: second-factor codes while the
     * login is pending, password/code confirmations once signed in. Counted before the check;
     * the session ends when it reaches the limit (`SESSION_AUTH_FAILURE_LIMIT` in `@zorma/auth`).
     */
    authFailures: int('auth_failures', { unsigned: true }).notNull().default(0),
    ip: asciiVarchar('ip', { length: 45 }),
    userAgent: varchar('user_agent', { length: 255 }),
    createdAt: createdAt(),
    lastSeenAt: createdAt('last_seen_at'),
    expiresAt: datetime3('expires_at').notNull(),
  },
  (t) => [index('ix_sessions_user').on(t.userId), index('ix_sessions_expires').on(t.expiresAt)],
);
