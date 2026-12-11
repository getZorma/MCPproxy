/**
 * Column helpers for the MySQL 8.4 schema.
 *
 * Drizzle's built-in mysql-core columns cannot express per-column character sets/collations,
 * and its `binary` column decodes to string. These custom types emit the exact DDL instead:
 * drizzle-kit copies `dataType()` verbatim into the generated migration.
 */
import { bufferToUuid, RISKS, uuidToBuffer } from '@zorma/shared';
import { sql } from 'drizzle-orm';
import { customType, datetime, mysqlEnum } from 'drizzle-orm/mysql-core';

/** UUID stored as `BINARY(16)`, exposed as a canonical lowercase string. */
export const uuid = customType<{ data: string; driverData: Buffer }>({
  dataType: () => 'binary(16)',
  toDriver: (value) => uuidToBuffer(value),
  fromDriver: (value) => bufferToUuid(value),
});

/** Fixed-length bytes, e.g. a SHA-256 digest as `BINARY(32)`. */
export const binaryBytes = customType<{
  data: Buffer;
  driverData: Buffer;
  config: { length: number };
  configRequired: true;
}>({
  dataType: (config) => `binary(${config.length})`,
});

/** Variable-length bytes (`VARBINARY(n)`), e.g. small ciphertexts. */
export const varbinaryBytes = customType<{
  data: Buffer;
  driverData: Buffer;
  config: { length: number };
  configRequired: true;
}>({
  dataType: (config) => `varbinary(${config.length})`,
});

/** `BLOB` (up to 64 KiB) as Buffer. */
export const blobBytes = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'blob',
});

/** `VARCHAR(n) CHARACTER SET ascii COLLATE ascii_bin` for slugs, tool names, hashes and ids. */
export const asciiVarchar = customType<{
  data: string;
  config: { length: number };
  configRequired: true;
}>({
  dataType: (config) => `varchar(${config.length}) CHARACTER SET ascii COLLATE ascii_bin`,
});

/** `CHAR(n) CHARACTER SET ascii COLLATE ascii_bin`. */
export const asciiChar = customType<{
  data: string;
  config: { length: number };
  configRequired: true;
}>({
  dataType: (config) => `char(${config.length}) CHARACTER SET ascii COLLATE ascii_bin`,
});

/**
 * `VARCHAR(n) COLLATE utf8mb4_0900_as_ci`: case-insensitive, accent-sensitive. Used for
 * usernames and group names so that `Alice` and `alice` collide but `é` and `e` do not.
 */
export const nameVarchar = customType<{
  data: string;
  config: { length: number };
  configRequired: true;
}>({
  dataType: (config) => `varchar(${config.length}) COLLATE utf8mb4_0900_as_ci`,
});

/**
 * `DATETIME(3)` in UTC, exposed as `Date`. Uses the built-in column (not a custom type) so that
 * drizzle-kit understands `ON UPDATE`; the mysql2 driver reads and writes it as UTC text,
 * independent of the pool's `timezone` option.
 */
export function datetime3(name: string) {
  return datetime(name, { fsp: 3, mode: 'date' });
}

/** `DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)`. */
export function createdAt(name = 'created_at') {
  return datetime3(name)
    .notNull()
    .default(sql`CURRENT_TIMESTAMP(3)`);
}

/** `DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)`. */
export function updatedAt(name = 'updated_at') {
  return datetime3(name)
    .notNull()
    .default(sql`CURRENT_TIMESTAMP(3)`)
    .onUpdateNow({ fsp: 3 });
}

/** `ENUM('read','write','destructive')`. */
export function riskEnum(name: string) {
  return mysqlEnum(name, RISKS);
}
