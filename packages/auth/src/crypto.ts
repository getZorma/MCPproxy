import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** SHA-256 digest of a UTF-8 string or bytes. */
export function sha256(data: string | Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}

/**
 * Constant-time equality for byte strings. Different lengths return false without leaking where
 * they differ; the comparison work is still done on equally sized buffers.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    timingSafeEqual(Buffer.from(a), Buffer.from(a));
    return false;
  }
  return timingSafeEqual(a, b);
}

/** Crockford base32 alphabet (no I, L, O, U): unambiguous when read aloud or typed. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Random Crockford base32 string of `length` characters (5 bits each). */
export function randomCrockford(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += CROCKFORD[bytes[i]! & 31];
  return out;
}

/**
 * Normalises user-typed Crockford base32: upper case, drops spaces and dashes, maps the
 * commonly confused letters I/L → 1 and O → 0.
 */
export function normalizeCrockford(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}
