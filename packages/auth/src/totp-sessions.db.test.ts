import { decodeBase32IgnorePadding } from '@oslojs/encoding';
import { sessions, userRecoveryCodes, userTotp } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import type { UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOUR, MINUTE, SECOND } from './clock.ts';
import { sha256 } from './crypto.ts';
import {
  createSession,
  isReauthFresh,
  markSessionMfa,
  markSessionReauthenticated,
  purgeExpiredSessions,
  revokeAllSessionsForUser,
  revokeSession,
  rotateSession,
  touchSession,
  validateSession,
  verifyCsrfToken,
} from './sessions.ts';
import { createUser, testClock, testSecretBox, totpCode } from './test-helpers.ts';
import {
  beginTotpEnrollment,
  confirmTotpEnrollment,
  consumeRecoveryCode,
  countUnusedRecoveryCodes,
  hasConfirmedTotp,
  regenerateRecoveryCodes,
  resetTotp,
  verifyTotpCode,
} from './totp.ts';

describe.skipIf(!hasTestDatabase())('TOTP and sessions (MySQL)', () => {
  let t: TestDatabase;
  const clock = testClock();
  const secretBox = testSecretBox();
  const deps = { secretBox, now: clock.now };

  beforeAll(async () => {
    t = await createTestDatabase();
  });

  afterAll(async () => {
    await t?.drop();
  });

  async function enrolled(): Promise<{ userId: UserId; secret: string; recoveryCodes: string[] }> {
    const userId = await createUser(t.db);
    const begun = await beginTotpEnrollment(
      t.db,
      userId,
      { issuer: 'Zorma', accountName: 'a' },
      deps,
    );
    if (!begun.ok) throw new Error(begun.error);
    const confirmed = await confirmTotpEnrollment(
      t.db,
      userId,
      totpCode(begun.value.secret, clock.current()),
      deps,
    );
    if (!confirmed.ok) throw new Error(confirmed.error);
    clock.advance(90 * SECOND); // move the whole ±1 window past the confirmation step
    return { userId, secret: begun.value.secret, recoveryCodes: confirmed.value.recoveryCodes };
  }

  describe('TOTP', () => {
    it('enrolls with an encrypted secret and an otpauth URI', async () => {
      const userId = await createUser(t.db, { username: 'totp-alice' });
      const begun = await beginTotpEnrollment(
        t.db,
        userId,
        { issuer: 'Zorma MCP', accountName: 'totp-alice' },
        deps,
      );
      if (!begun.ok) throw new Error(begun.error);
      expect(begun.value.uri).toMatch(/^otpauth:\/\/totp\/Zorma%20MCP:totp-alice\?/);
      expect(begun.value.uri).toContain(`secret=${begun.value.secret}`);
      expect(begun.value.uri).toContain('period=30');
      expect(begun.value.uri).toContain('digits=6');

      const [row] = await t.db.select().from(userTotp).where(eq(userTotp.userId, userId));
      expect(row!.confirmedAt).toBeNull();
      expect(row!.secretKeyId).toBe(secretBox.keyId);
      const key = Buffer.from(decodeBase32IgnorePadding(begun.value.secret));
      expect(row!.secretCiphertext.includes(key)).toBe(false);
      // AAD binds the ciphertext to this user.
      await expect(
        secretBox.open(
          { keyId: row!.secretKeyId, ciphertext: row!.secretCiphertext },
          'totp:other',
        ),
      ).rejects.toThrow();
      expect(await hasConfirmedTotp(t.db, userId)).toBe(false);
      expect(
        await verifyTotpCode(t.db, userId, totpCode(begun.value.secret, clock.current()), deps),
      ).toBe(false);
    });

    it('shows the same unconfirmed secret again and replaces it only on request', async () => {
      const userId = await createUser(t.db);
      const label = { issuer: 'Z', accountName: 'again' };
      const first = await beginTotpEnrollment(t.db, userId, label, deps);
      if (!first.ok) throw new Error(first.error);
      // A second page load (or a cross-site navigation) keeps the secret already scanned.
      expect(await beginTotpEnrollment(t.db, userId, label, deps)).toEqual(first);

      const restarted = await beginTotpEnrollment(t.db, userId, label, deps, { restart: true });
      if (!restarted.ok) throw new Error(restarted.error);
      expect(restarted.value.secret).not.toBe(first.value.secret);
      expect(await beginTotpEnrollment(t.db, userId, label, deps)).toEqual(restarted);
      expect(
        await confirmTotpEnrollment(
          t.db,
          userId,
          totpCode(first.value.secret, clock.current()),
          deps,
        ),
      ).toEqual({ ok: false, error: 'invalid_code' });
      expect(
        (
          await confirmTotpEnrollment(
            t.db,
            userId,
            totpCode(restarted.value.secret, clock.current(), 1),
            deps,
          )
        ).ok,
      ).toBe(true);
      clock.advance(90 * SECOND);
    });

    it('confirms with a valid code and issues 10 hashed recovery codes', async () => {
      const userId = await createUser(t.db);
      const begun = await beginTotpEnrollment(
        t.db,
        userId,
        { issuer: 'Z', accountName: 'b' },
        deps,
      );
      if (!begun.ok) throw new Error(begun.error);
      expect(await confirmTotpEnrollment(t.db, userId, '000000', deps)).toEqual({
        ok: false,
        error: 'invalid_code',
      });
      const ok = await confirmTotpEnrollment(
        t.db,
        userId,
        totpCode(begun.value.secret, clock.current()),
        deps,
      );
      if (!ok.ok) throw new Error(ok.error);
      expect(ok.value.recoveryCodes).toHaveLength(10);
      expect(new Set(ok.value.recoveryCodes).size).toBe(10);
      for (const c of ok.value.recoveryCodes)
        expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
      const stored = await t.db
        .select()
        .from(userRecoveryCodes)
        .where(eq(userRecoveryCodes.userId, userId));
      expect(stored).toHaveLength(10);
      for (const row of stored) {
        expect(row.codeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(ok.value.recoveryCodes.join()).not.toContain(row.codeHash);
      }
      expect(await hasConfirmedTotp(t.db, userId)).toBe(true);
      expect(
        await beginTotpEnrollment(t.db, userId, { issuer: 'Z', accountName: 'b' }, deps),
      ).toEqual({
        ok: false,
        error: 'already_enrolled',
      });
      expect(await confirmTotpEnrollment(t.db, userId, '123456', deps)).toEqual({
        ok: false,
        error: 'not_enrolling',
      });
    });

    it('accepts ±1 step and rejects codes further away', async () => {
      const { userId, secret } = await enrolled();
      const now = clock.current();
      expect(await verifyTotpCode(t.db, userId, totpCode(secret, now, -2), deps)).toBe(false);
      expect(await verifyTotpCode(t.db, userId, totpCode(secret, now, 2), deps)).toBe(false);
      expect(await verifyTotpCode(t.db, userId, totpCode(secret, now, -1), deps)).toBe(true);
      clock.advance(30 * SECOND);
      expect(await verifyTotpCode(t.db, userId, totpCode(secret, clock.current(), 1), deps)).toBe(
        true,
      );
      expect(await verifyTotpCode(t.db, userId, 'abcdef', deps)).toBe(false);
      expect(await verifyTotpCode(t.db, userId, '12345', deps)).toBe(false);
    });

    it('rejects replayed codes and codes older than the last used one', async () => {
      const { userId, secret } = await enrolled();
      const code = totpCode(secret, clock.current());
      expect(await verifyTotpCode(t.db, userId, code, deps)).toBe(true);
      expect(await verifyTotpCode(t.db, userId, code, deps)).toBe(false);
      // Previous step is still in the window but older than the used one.
      expect(await verifyTotpCode(t.db, userId, totpCode(secret, clock.current(), -1), deps)).toBe(
        false,
      );
      // Concurrent submissions of the same fresh code: exactly one wins.
      clock.advance(30 * SECOND);
      const fresh = totpCode(secret, clock.current());
      const results = await Promise.all([
        verifyTotpCode(t.db, userId, fresh, deps),
        verifyTotpCode(t.db, userId, fresh, deps),
        verifyTotpCode(t.db, userId, fresh, deps),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('consumes recovery codes once, case- and dash-insensitively', async () => {
      const { userId, recoveryCodes } = await enrolled();
      const [first, second] = recoveryCodes as [string, string];
      expect(
        await consumeRecoveryCode(t.db, userId, first.toLowerCase().replaceAll('-', ' ')),
      ).toBe(true);
      expect(await consumeRecoveryCode(t.db, userId, first)).toBe(false);
      expect(await countUnusedRecoveryCodes(t.db, userId)).toBe(9);
      const other = await enrolled();
      expect(await consumeRecoveryCode(t.db, other.userId, second)).toBe(false);
      expect(await consumeRecoveryCode(t.db, userId, 'short')).toBe(false);

      const fresh = await regenerateRecoveryCodes(t.db, userId);
      expect(await consumeRecoveryCode(t.db, userId, second)).toBe(false);
      expect(await countUnusedRecoveryCodes(t.db, userId)).toBe(10);
      expect(await consumeRecoveryCode(t.db, userId, fresh[0]!)).toBe(true);
    });

    it('admin reset removes TOTP, recovery codes and sessions', async () => {
      const { userId, secret } = await enrolled();
      await createSession(t.db, { userId }, { now: clock.now });
      await resetTotp(t.db, userId);
      expect(await hasConfirmedTotp(t.db, userId)).toBe(false);
      expect(await countUnusedRecoveryCodes(t.db, userId)).toBe(0);
      expect(await t.db.select().from(sessions).where(eq(sessions.userId, userId))).toEqual([]);
      expect(await verifyTotpCode(t.db, userId, totpCode(secret, clock.current()), deps)).toBe(
        false,
      );
      const again = await beginTotpEnrollment(
        t.db,
        userId,
        { issuer: 'Z', accountName: 'x' },
        deps,
      );
      expect(again.ok).toBe(true);
    });
  });

  describe('sessions', () => {
    const timeouts = { idleMs: 30 * MINUTE, absoluteMs: 12 * HOUR };

    it('creates a session stored by SHA-256 and validates it', async () => {
      const userId = await createUser(t.db, { username: 'sess-alice' });
      const issued = await createSession(
        t.db,
        { userId, ip: '192.0.2.10', userAgent: 'test-agent', mfaAt: clock.current() },
        { now: clock.now, timeouts },
      );
      expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const [row] = await t.db.select().from(sessions).where(eq(sessions.userId, userId));
      expect(row!.idSha256.equals(sha256(issued.token))).toBe(true);
      expect(row!.expiresAt).toEqual(new Date(clock.current().getTime() + 12 * HOUR));

      const session = await validateSession(t.db, issued.token, { now: clock.now, timeouts });
      expect(session).toMatchObject({
        userId,
        username: 'sess-alice',
        role: 'user',
        mfaAt: clock.current(),
        ip: '192.0.2.10',
        userAgent: 'test-agent',
      });
      expect(session!.csrfToken).toBe(issued.session.csrfToken);
      expect(verifyCsrfToken(session!, issued.session.csrfToken)).toBe(true);
      expect(verifyCsrfToken(session!, 'x')).toBe(false);
      expect(await validateSession(t.db, 'nope', { now: clock.now })).toBeNull();
      expect(await validateSession(t.db, 'A'.repeat(43), { now: clock.now })).toBeNull();
    });

    it('does not treat a password-only (second factor pending) session as signed in', async () => {
      const userId = await createUser(t.db);
      const { token } = await createSession(t.db, { userId }, { now: clock.now, timeouts });
      expect(await validateSession(t.db, token, { now: clock.now, timeouts })).toBeNull();
      // The login flow can still find it.
      const pending = await validateSession(t.db, token, {
        now: clock.now,
        timeouts,
        allowPending: true,
      });
      expect(pending).toMatchObject({ userId, mfaAt: null });
      // Not hidden by deletion: completing the second factor makes it a full session.
      await markSessionMfa(t.db, token, { now: clock.now });
      expect(await validateSession(t.db, token, { now: clock.now, timeouts })).toMatchObject({
        userId,
        mfaAt: clock.current(),
      });
    });

    it('enforces the idle timeout and refreshes it on use', async () => {
      const userId = await createUser(t.db);
      const { token } = await createSession(
        t.db,
        { userId, mfaAt: clock.current() },
        { now: clock.now, timeouts },
      );
      clock.advance(29 * MINUTE);
      expect(await validateSession(t.db, token, { now: clock.now, timeouts })).not.toBeNull();
      clock.advance(29 * MINUTE);
      expect(await validateSession(t.db, token, { now: clock.now, timeouts })).not.toBeNull();
      clock.advance(30 * MINUTE);
      expect(await validateSession(t.db, token, { now: clock.now, timeouts })).toBeNull();
      // Expired sessions are deleted.
      expect(await t.db.select().from(sessions).where(eq(sessions.userId, userId))).toEqual([]);
    });

    it('enforces the absolute timeout regardless of activity', async () => {
      const userId = await createUser(t.db);
      const { token } = await createSession(t.db, { userId }, { now: clock.now, timeouts });
      for (let i = 0; i < 25; i++) {
        clock.advance(29 * MINUTE);
        await touchSession(t.db, token, { now: clock.now });
      }
      expect(await validateSession(t.db, token, { now: clock.now, timeouts })).toBeNull();
    });

    it('rejects sessions of disabled users', async () => {
      const userId = await createUser(t.db, { status: 'disabled' });
      const { token } = await createSession(t.db, { userId }, { now: clock.now });
      expect(await validateSession(t.db, token, { now: clock.now })).toBeNull();
    });

    it('never accepts a session of a service account', async () => {
      const userId = await createUser(t.db, { kind: 'service' });
      const { token } = await createSession(
        t.db,
        { userId, mfaAt: clock.now() },
        { now: clock.now },
      );
      expect(await validateSession(t.db, token, { now: clock.now })).toBeNull();
      expect(await validateSession(t.db, token, { now: clock.now, allowPending: true })).toBeNull();
    });

    it('rotates the id and CSRF secret while keeping MFA and re-auth state', async () => {
      const userId = await createUser(t.db);
      const { token, session } = await createSession(
        t.db,
        { userId },
        { now: clock.now, timeouts },
      );
      await markSessionMfa(t.db, token, { now: clock.now });
      await markSessionReauthenticated(t.db, token, { now: clock.now });
      const rotated = await rotateSession(t.db, token, { now: clock.now, timeouts });
      expect(rotated).not.toBeNull();
      expect(rotated!.token).not.toBe(token);
      expect(rotated!.session.csrfToken).not.toBe(session.csrfToken);
      expect(await validateSession(t.db, token, { now: clock.now })).toBeNull();
      const v = await validateSession(t.db, rotated!.token, { now: clock.now, timeouts });
      expect(v!.mfaAt).toEqual(clock.current());
      expect(v!.reauthAt).toEqual(clock.current());
      expect(v!.expiresAt).toEqual(session.expiresAt);
      expect(await rotateSession(t.db, token, { now: clock.now })).toBeNull();
    });

    it('tracks re-authentication for five minutes', async () => {
      const userId = await createUser(t.db);
      const { token } = await createSession(
        t.db,
        { userId, mfaAt: clock.current() },
        { now: clock.now },
      );
      let s = await validateSession(t.db, token, { now: clock.now });
      expect(isReauthFresh(s!, clock.current())).toBe(false);
      await markSessionReauthenticated(t.db, token, { now: clock.now });
      s = await validateSession(t.db, token, { now: clock.now });
      expect(isReauthFresh(s!, clock.current())).toBe(true);
      expect(isReauthFresh(s!, new Date(clock.current().getTime() + 5 * MINUTE - 1))).toBe(true);
      expect(isReauthFresh(s!, new Date(clock.current().getTime() + 5 * MINUTE))).toBe(false);
    });

    it('revokes one, all, or all but the current session', async () => {
      const userId = await createUser(t.db);
      const a = await createSession(t.db, { userId, mfaAt: clock.current() }, { now: clock.now });
      const b = await createSession(t.db, { userId, mfaAt: clock.current() }, { now: clock.now });
      const c = await createSession(t.db, { userId, mfaAt: clock.current() }, { now: clock.now });
      expect(await revokeSession(t.db, a.token)).toBe(true);
      expect(await revokeSession(t.db, a.token)).toBe(false);
      expect(await revokeAllSessionsForUser(t.db, userId, { exceptToken: c.token })).toBe(1);
      expect(await validateSession(t.db, b.token, { now: clock.now })).toBeNull();
      expect(await validateSession(t.db, c.token, { now: clock.now })).not.toBeNull();
      expect(await revokeAllSessionsForUser(t.db, userId)).toBe(1);
    });

    it('purges expired sessions', async () => {
      const userId = await createUser(t.db);
      const old = await createSession(t.db, { userId, mfaAt: clock.current() }, { now: clock.now });
      clock.advance(31 * MINUTE);
      const fresh = await createSession(
        t.db,
        { userId, mfaAt: clock.current() },
        { now: clock.now },
      );
      expect(await purgeExpiredSessions(t.db, { now: clock.now })).toBeGreaterThanOrEqual(1);
      expect(await validateSession(t.db, old.token, { now: clock.now })).toBeNull();
      expect(await validateSession(t.db, fresh.token, { now: clock.now })).not.toBeNull();
    });
  });
});
