import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getRuntime } from '@zorma/shared';

/**
 * Short-lived confirmation tokens for two-step destructive tools. The first call returns a
 * preview plus a token; the second call must present the token. A token is an HMAC (key random
 * per process) over the binding — principal, instance, tool, a hash of the arguments and an
 * optional upstream state digest — so it is useless for any other call or after the target
 * changed. Tokens are single-use and expire after `ttlMs` (default 120 s). A restart
 * invalidates all outstanding tokens, which is harmless: the caller asks for a new preview.
 */

declare module '@zorma/shared' {
  interface ZormaRuntime {
    confirmationKey?: Buffer;
    /** Consumed token nonces → expiry (ms since epoch). */
    confirmationUsed?: Map<string, number>;
  }
}

export interface ConfirmationBinding {
  principalId: string;
  instanceId: string;
  tool: string;
  /** Tool arguments without the confirmation token itself. */
  args: unknown;
  /** Upstream state the preview was based on (e.g. a config digest). */
  stateDigest?: string;
}

export interface IssuedConfirmation {
  token: string;
  /** ISO timestamp. */
  expiresAt: string;
}

export type ConfirmationCheck =
  { ok: true } | { ok: false; reason: 'malformed' | 'mismatch' | 'expired' | 'used' };

export const DEFAULT_CONFIRMATION_TTL_MS = 120_000;

function runtimeKey(): Buffer {
  const rt = getRuntime();
  return (rt.confirmationKey ??= randomBytes(32));
}

function usedNonces(): Map<string, number> {
  const rt = getRuntime();
  return (rt.confirmationUsed ??= new Map());
}

/** JSON with object keys sorted recursively; `undefined` members are dropped. */
export function canonicalJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v: unknown) => {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) sorted[k] = (v as Record<string, unknown>)[k];
      return sorted;
    }) ?? 'null'
  );
}

function bindingHash(b: ConfirmationBinding): string {
  return createHash('sha256')
    .update(
      canonicalJson([
        b.principalId,
        b.instanceId,
        b.tool,
        canonicalJson(b.args),
        b.stateDigest ?? null,
      ]),
    )
    .digest('base64url');
}

function mac(payload: string, binding: ConfirmationBinding): Buffer {
  return createHmac('sha256', runtimeKey())
    .update(`${payload}\n${bindingHash(binding)}`)
    .digest();
}

/** Issues a token for exactly this binding. */
export function issueConfirmationToken(
  binding: ConfirmationBinding,
  options: { ttlMs?: number; now?: number } = {},
): IssuedConfirmation {
  const expires = (options.now ?? Date.now()) + (options.ttlMs ?? DEFAULT_CONFIRMATION_TTL_MS);
  const payload = `${expires.toString(36)}.${randomBytes(12).toString('base64url')}`;
  return {
    token: `${payload}.${mac(payload, binding).toString('base64url')}`,
    expiresAt: new Date(expires).toISOString(),
  };
}

/**
 * Checks a token against the binding of the current call. With `consume` (default true) a valid
 * token is marked as used and cannot be presented again.
 */
export function verifyConfirmationToken(
  token: string,
  binding: ConfirmationBinding,
  options: { now?: number; consume?: boolean } = {},
): ConfirmationCheck {
  const now = options.now ?? Date.now();
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) {
    return { ok: false, reason: 'malformed' };
  }
  const [expiresRaw, nonce, sig] = parts as [string, string, string];
  const payload = `${expiresRaw}.${nonce}`;
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(payload, binding);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'mismatch' };
  }
  const expires = parseInt(expiresRaw, 36);
  if (!Number.isFinite(expires) || expires <= now) return { ok: false, reason: 'expired' };

  const used = usedNonces();
  for (const [n, exp] of used) if (exp <= now) used.delete(n);
  if (used.has(nonce)) return { ok: false, reason: 'used' };
  if (options.consume !== false) used.set(nonce, expires);
  return { ok: true };
}
