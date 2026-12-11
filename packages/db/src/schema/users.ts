import type { GroupId, InviteId, RecoveryCodeId, UserId } from '@zorma/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  int,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  text,
  varchar,
} from 'drizzle-orm/mysql-core';
import {
  asciiVarchar,
  binaryBytes,
  createdAt,
  datetime3,
  nameVarchar,
  updatedAt,
  uuid,
  varbinaryBytes,
} from './columns.ts';

export const users = mysqlTable(
  'users',
  {
    id: uuid('id').$type<UserId>().primaryKey(),
    username: nameVarchar('username', { length: 64 }).notNull().unique('uq_users_username'),
    email: varchar('email', { length: 320 }),
    passwordHash: asciiVarchar('password_hash', { length: 255 }),
    kind: mysqlEnum('kind', ['human', 'service']).notNull().default('human'),
    role: mysqlEnum('role', ['admin', 'user']).notNull().default('user'),
    status: mysqlEnum('status', ['active', 'disabled']).notNull().default('active'),
    failedLogins: int('failed_logins', { unsigned: true }).notNull().default(0),
    lockedUntil: datetime3('locked_until'),
    lastLoginAt: datetime3('last_login_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  () => [check('ck_users_service_no_password', sql`kind = 'human' OR password_hash IS NULL`)],
);

export const userTotp = mysqlTable('user_totp', {
  userId: uuid('user_id')
    .$type<UserId>()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secretCiphertext: varbinaryBytes('secret_ciphertext', { length: 255 }).notNull(),
  secretKeyId: asciiVarchar('secret_key_id', { length: 64 }).notNull(),
  confirmedAt: datetime3('confirmed_at'),
  createdAt: createdAt(),
  /** Latest TOTP time step accepted for this user (replay guard: only later steps are valid). */
  lastUsedStep: bigint('last_used_step', { mode: 'number', unsigned: true }),
});

export const userRecoveryCodes = mysqlTable(
  'user_recovery_codes',
  {
    id: uuid('id').$type<RecoveryCodeId>().primaryKey(),
    userId: uuid('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: asciiVarchar('code_hash', { length: 255 }).notNull(),
    usedAt: datetime3('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('ix_urc_user').on(t.userId)],
);

export const userInvites = mysqlTable('user_invites', {
  id: uuid('id').$type<InviteId>().primaryKey(),
  userId: uuid('user_id')
    .$type<UserId>()
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenSha256: binaryBytes('token_sha256', { length: 32 })
    .notNull()
    .unique('uq_user_invites_token'),
  expiresAt: datetime3('expires_at').notNull(),
  usedAt: datetime3('used_at'),
  /** No FK: the inviting admin may be deleted later. */
  createdBy: uuid('created_by').$type<UserId>(),
  createdAt: createdAt(),
});

/** `groups` is a reserved word in MySQL 8, hence `user_groups`. */
export const userGroups = mysqlTable('user_groups', {
  id: uuid('id').$type<GroupId>().primaryKey(),
  name: nameVarchar('name', { length: 128 }).notNull().unique('uq_user_groups_name'),
  description: text('description'),
  createdAt: createdAt(),
});

export const groupMembers = mysqlTable(
  'group_members',
  {
    groupId: uuid('group_id')
      .$type<GroupId>()
      .notNull()
      .references(() => userGroups.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .$type<UserId>()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    addedBy: uuid('added_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    addedAt: createdAt('added_at'),
  },
  (t) => [
    primaryKey({ columns: [t.groupId, t.userId] }),
    index('ix_gm_user').on(t.userId, t.groupId),
  ],
);
