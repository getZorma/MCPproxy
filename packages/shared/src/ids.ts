import { z } from 'zod';

declare const brand: unique symbol;

/** Nominal typing helper: `Brand<string, 'UserId'>` is not assignable from a plain string. */
export type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Canonical lowercase UUID string (8-4-4-4-12). */
export type Uuid = Brand<string, 'Uuid'>;

export type UserId = Brand<string, 'UserId'>;
export type GroupId = Brand<string, 'GroupId'>;
export type InstanceId = Brand<string, 'InstanceId'>;
export type GrantId = Brand<string, 'GrantId'>;
export type ApiTokenId = Brand<string, 'ApiTokenId'>;
export type InviteId = Brand<string, 'InviteId'>;
export type RecoveryCodeId = Brand<string, 'RecoveryCodeId'>;

export type EntityId =
  UserId | GroupId | InstanceId | GrantId | ApiTokenId | InviteId | RecoveryCodeId;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is Uuid {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Accepts any-case UUIDs and normalises them to lowercase. */
export const uuidSchema = z
  .string()
  .transform((s) => s.toLowerCase())
  .refine((s) => UUID_RE.test(s), { message: 'Invalid UUID' });

function formatUuid(bytes: Uint8Array): string {
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Generates a UUIDv7 (RFC 9562): 48-bit Unix millisecond timestamp, version 7,
 * variant 10, 74 random bits. Works in Node and in browsers (Web Crypto).
 */
export function uuidv7(now: number = Date.now()): Uuid {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let ts = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ts % 256;
    ts = Math.floor(ts / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return formatUuid(bytes) as Uuid;
}

/** New application-generated id for a table row. */
export function newId<T extends EntityId | Uuid = Uuid>(): T {
  return uuidv7() as string as T;
}

/** UUID string → 16-byte Buffer for `BINARY(16)` columns. Throws on malformed input. */
export function uuidToBuffer(uuid: string): Buffer {
  const lower = uuid.toLowerCase();
  if (!UUID_RE.test(lower)) throw new TypeError('Invalid UUID');
  return Buffer.from(lower.replaceAll('-', ''), 'hex');
}

/** 16-byte Buffer from a `BINARY(16)` column → canonical lowercase UUID string. */
export function bufferToUuid(buf: Uint8Array): Uuid {
  if (buf.length !== 16) throw new TypeError(`Expected 16 bytes, got ${buf.length}`);
  return formatUuid(buf) as Uuid;
}

/** Milliseconds since the epoch encoded in a UUIDv7. */
export function uuidv7Timestamp(uuid: string): number {
  return parseInt(uuid.replaceAll('-', '').slice(0, 12), 16);
}
