import { randomBytes } from 'node:crypto';
import { sha256 } from './crypto.ts';

/**
 * Personal access token: `zmcp_pat_<public id>_<secret>`.
 *
 * - public id: 18 random bytes, base64url → 24 characters; stored in `api_tokens.public_id`.
 * - secret: 32 random bytes (256 bits), base64url → 43 characters; only its SHA-256 is stored.
 *
 * Base64url may itself contain `_`, so the token is parsed by fixed offsets, never by splitting.
 */
export const PAT_PREFIX = 'zmcp_pat_';
export const PAT_PUBLIC_ID_LENGTH = 24;
export const PAT_SECRET_LENGTH = 43;
export const PAT_LENGTH = PAT_PREFIX.length + PAT_PUBLIC_ID_LENGTH + 1 + PAT_SECRET_LENGTH;

const PUBLIC_ID_BYTES = 18;
const SECRET_BYTES = 32;
const B64URL = /^[A-Za-z0-9_-]+$/;

export interface ParsedToken {
  publicId: string;
  secret: string;
}

export interface GeneratedToken extends ParsedToken {
  /** The full token, shown to the user exactly once. */
  plaintext: string;
  /** SHA-256 of the secret part, stored in `api_tokens.secret_sha256`. */
  secretSha256: Buffer;
}

export function formatToken(publicId: string, secret: string): string {
  return `${PAT_PREFIX}${publicId}_${secret}`;
}

/** Parses a PAT by fixed offsets. Returns `null` for anything that is not a well-formed token. */
export function parseToken(token: string): ParsedToken | null {
  if (token.length !== PAT_LENGTH || !token.startsWith(PAT_PREFIX)) return null;
  const idStart = PAT_PREFIX.length;
  const sep = idStart + PAT_PUBLIC_ID_LENGTH;
  if (token[sep] !== '_') return null;
  const publicId = token.slice(idStart, sep);
  const secret = token.slice(sep + 1);
  if (!B64URL.test(publicId) || !B64URL.test(secret)) return null;
  return { publicId, secret };
}

export function hashTokenSecret(secret: string): Buffer {
  return sha256(secret);
}

export function generateToken(): GeneratedToken {
  const publicId = randomBytes(PUBLIC_ID_BYTES).toString('base64url');
  const secret = randomBytes(SECRET_BYTES).toString('base64url');
  return {
    publicId,
    secret,
    plaintext: formatToken(publicId, secret),
    secretSha256: hashTokenSecret(secret),
  };
}
