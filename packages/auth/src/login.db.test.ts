import { hash } from '@node-rs/argon2';
import { gatewayMeta, settings, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import type { UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFirstAdmin,
  isSetupRequired,
  issueSetupCode,
  SETUP_CODE_SETTING,
} from './bootstrap.ts';
import { MINUTE, SECOND } from './clock.ts';
import {
  ACCOUNT_FAILURE_WINDOW,
  createLoginService,
  LOGIN_BACKOFF_MAX_MS,
  loginBackoffMs,
  type LoginService,
} from './login.ts';

/** The per-account throttle must never exceed a few seconds (no remote account lockout). */
const THROTTLE_CAP_MS = 8 * SECOND;
import { hashPassword } from './password.ts';
import { createAuthFailureLimiter, createDbRateLimiter, purgeRateCounters } from './rate-limit.ts';
import { isReauthFresh, validateSession } from './sessions.ts';
import { createUser, testClock, testSecretBox, totpCode } from './test-helpers.ts';
import { beginTotpEnrollment, confirmTotpEnrollment } from './totp.ts';

const PASSWORD = 'violet-tractor-glides';

describe('loginBackoffMs', () => {
  it('doubles from one second up to a short cap of 8 seconds', () => {
    expect([0, 1, 2, 3, 4, 10].map((n) => loginBackoffMs(n))).toEqual([
      0, 1000, 2000, 4000, 8000, 8000,
    ]);
    expect(loginBackoffMs(1000)).toBe(LOGIN_BACKOFF_MAX_MS);
    expect(LOGIN_BACKOFF_MAX_MS).toBe(8 * SECOND);
  });

  it('stays at the cap above the hourly per-account ceiling', () => {
    expect(loginBackoffMs(1, true)).toBe(LOGIN_BACKOFF_MAX_MS);
    expect(loginBackoffMs(0, true)).toBe(0);
  });
});

describe.skipIf(!hasTestDatabase())('login, bootstrap and rate limits (MySQL)', () => {
  let t: TestDatabase;
  let passwordHash: string;
  const clock = testClock();
  const secretBox = testSecretBox();
  let login: LoginService;

  beforeAll(async () => {
    t = await createTestDatabase();
    passwordHash = await hashPassword(PASSWORD);
    login = createLoginService({ db: t.db, secretBox, now: clock.now });
  });

  afterAll(async () => {
    await t?.drop();
  });

  async function enrolledUser(username: string): Promise<{ userId: UserId; secret: string }> {
    const userId = await createUser(t.db, { username, passwordHash });
    const deps = { secretBox, now: clock.now };
    const begun = await beginTotpEnrollment(
      t.db,
      userId,
      { issuer: 'Z', accountName: username },
      deps,
    );
    if (!begun.ok) throw new Error(begun.error);
    const ok = await confirmTotpEnrollment(
      t.db,
      userId,
      totpCode(begun.value.secret, clock.current()),
      deps,
    );
    if (!ok.ok) throw new Error(ok.error);
    clock.advance(90 * SECOND);
    return { userId, secret: begun.value.secret };
  }

  async function userRow(userId: UserId) {
    return (await t.db.select().from(users).where(eq(users.id, userId)))[0]!;
  }

  describe('login flow', () => {
    it('requires TOTP after the password and issues a full session', async () => {
      const { userId, secret } = await enrolledUser('login-alice');
      const begun = await login.beginLogin(' login-alice ', PASSWORD, '192.0.2.1', 'ua');
      expect(begun.status).toBe('totp_required');
      if (begun.status !== 'totp_required') return;

      // Not signed in yet: only the login flow sees the pending session.
      expect(await validateSession(t.db, begun.pendingToken, { now: clock.now })).toBeNull();
      const pending = await validateSession(t.db, begun.pendingToken, {
        now: clock.now,
        allowPending: true,
      });
      expect(pending!.mfaAt).toBeNull();
      expect(pending!.expiresAt).toEqual(new Date(clock.current().getTime() + 10 * MINUTE));

      const done = await login.completeLogin(
        begun.pendingToken,
        totpCode(secret, clock.current()),
        '192.0.2.1',
      );
      expect(done.status).toBe('success');
      if (done.status !== 'success') return;
      expect(done.usedRecoveryCode).toBe(false);
      expect(done.session.token).not.toBe(begun.pendingToken);
      expect(await validateSession(t.db, begun.pendingToken, { now: clock.now })).toBeNull();
      const full = await validateSession(t.db, done.session.token, { now: clock.now });
      expect(full!.mfaAt).toEqual(clock.current());
      expect(full!.expiresAt).toEqual(new Date(clock.current().getTime() + 12 * 60 * MINUTE));
      expect((await userRow(userId)).lastLoginAt).toEqual(clock.current());
      // The pending token cannot be completed twice.
      expect(
        (await login.completeLogin(begun.pendingToken, totpCode(secret, clock.current()), null))
          .status,
      ).toBe('failure');
    });

    it('accepts a recovery code as second factor', async () => {
      const userId = await createUser(t.db, { username: 'login-rc', passwordHash });
      const deps = { secretBox, now: clock.now };
      const begun = await beginTotpEnrollment(
        t.db,
        userId,
        { issuer: 'Z', accountName: 'rc' },
        deps,
      );
      if (!begun.ok) throw new Error(begun.error);
      const ok = await confirmTotpEnrollment(
        t.db,
        userId,
        totpCode(begun.value.secret, clock.current()),
        deps,
      );
      if (!ok.ok) throw new Error(ok.error);
      const start = await login.beginLogin('login-rc', PASSWORD, null);
      if (start.status !== 'totp_required') throw new Error(start.status);
      const done = await login.completeLogin(start.pendingToken, ok.value.recoveryCodes[3]!, null);
      expect(done).toMatchObject({ status: 'success', usedRecoveryCode: true });
    });

    it('requires TOTP enrollment for accounts without TOTP', async () => {
      await createUser(t.db, { username: 'login-new', passwordHash });
      const begun = await login.beginLogin('login-new', PASSWORD, null);
      expect(begun.status).toBe('totp_enrollment_required');
      if (begun.status !== 'totp_enrollment_required') return;
      // The TOTP step is not available before enrollment.
      expect((await login.completeLogin(begun.pendingToken, '123456', null)).status).toBe(
        'failure',
      );

      const enrollment = await login.startTotpEnrollment(begun.pendingToken);
      expect(enrollment!.uri).toContain('login-new');
      // Showing the page again keeps the secret; only an explicit restart replaces it.
      expect(await login.startTotpEnrollment(begun.pendingToken)).toEqual(enrollment);
      const restarted = await login.startTotpEnrollment(begun.pendingToken, { restart: true });
      expect(restarted!.secret).not.toBe(enrollment!.secret);
      expect(await login.startTotpEnrollment(begun.pendingToken)).toEqual(restarted);
      clock.advance(5 * SECOND); // past the backoff from the failed attempt above
      expect((await login.completeTotpEnrollment(begun.pendingToken, '000000', null)).status).toBe(
        'failure',
      );
      clock.advance(5 * SECOND);
      const done = await login.completeTotpEnrollment(
        begun.pendingToken,
        totpCode(restarted!.secret, clock.current()),
        null,
      );
      expect(done.status).toBe('success');
      if (done.status !== 'success') return;
      expect(done.recoveryCodes).toHaveLength(10);
      expect(
        (await validateSession(t.db, done.session.token, { now: clock.now }))!.mfaAt,
      ).not.toBeNull();
    });

    it('returns the same failure for unknown, wrong, disabled and service accounts', async () => {
      await createUser(t.db, { username: 'login-disabled', passwordHash, status: 'disabled' });
      await createUser(t.db, { username: 'login-svc', kind: 'service' });
      await createUser(t.db, { username: 'login-wrong', passwordHash });
      for (const [name, pw] of [
        ['nobody-here', PASSWORD],
        ['login-wrong', 'not-the-password!'],
        ['login-disabled', PASSWORD],
        ['login-svc', PASSWORD],
        ['', PASSWORD],
        ['x'.repeat(65), PASSWORD],
      ] as const) {
        expect(await login.beginLogin(name, pw, null)).toEqual({ status: 'failure' });
      }
    });

    it('applies a short exponential per-account throttle and never locks', async () => {
      const { userId } = await enrolledUser('login-backoff');
      expect((await login.beginLogin('login-backoff', 'wrong-password-1', null)).status).toBe(
        'failure',
      );
      let row = await userRow(userId);
      expect(row.failedLogins).toBe(1);
      expect(row.lockedUntil).toEqual(new Date(clock.current().getTime() + 1000));

      // During the throttle even the right password fails and the counter does not grow.
      expect((await login.beginLogin('login-backoff', PASSWORD, null)).status).toBe('failure');
      expect((await userRow(userId)).failedLogins).toBe(1);

      clock.advance(SECOND);
      expect((await login.beginLogin('login-backoff', 'wrong-password-2', null)).status).toBe(
        'failure',
      );
      row = await userRow(userId);
      expect(row.failedLogins).toBe(2);
      expect(row.lockedUntil).toEqual(new Date(clock.current().getTime() + 2000));

      await t.db.update(users).set({ failedLogins: 40 }).where(eq(users.id, userId));
      clock.advance(2 * SECOND);
      await login.beginLogin('login-backoff', 'wrong-password-3', null);
      row = await userRow(userId);
      expect(row.lockedUntil).toEqual(new Date(clock.current().getTime() + THROTTLE_CAP_MS));

      clock.advance(THROTTLE_CAP_MS);
      const ok = await login.beginLogin('login-backoff', PASSWORD, null);
      expect(ok.status).toBe('totp_required');
      // The counter resets only after the second factor.
      expect((await userRow(userId)).failedLogins).toBe(41);
    });

    it('lets the right password in from another IP within the cap after many failures from one IP', async () => {
      const limiter = createAuthFailureLimiter(createDbRateLimiter(t.db, { now: clock.now }));
      const limited = createLoginService({
        db: t.db,
        secretBox,
        now: clock.now,
        authFailures: limiter,
      });
      const { userId } = await enrolledUser('login-target');
      // Each wrong attempt arrives just as the previous throttle lapses, so every one reaches the
      // account; 25 stay below the per-IP limit of 30.
      let lastFailureAt = clock.current();
      for (let i = 0; i < 25; i++) {
        const r = await limited.beginLogin('login-target', `guess-${i}-password`, '203.0.113.66');
        expect(r.status).toBe('failure');
        lastFailureAt = clock.current();
        const { lockedUntil } = await userRow(userId);
        clock.advance(Math.max(0, lockedUntil!.getTime() - clock.current().getTime()));
      }
      expect((await userRow(userId)).failedLogins).toBe(25);
      // The victim, from elsewhere, one throttle cap after the attacker's last try.
      clock.set(new Date(lastFailureAt.getTime() + THROTTLE_CAP_MS));
      expect((await limited.beginLogin('login-target', PASSWORD, '198.51.100.20')).status).toBe(
        'totp_required',
      );
    });

    it('degrades to the short throttle, not a lock, above the hourly per-account ceiling', async () => {
      const { userId } = await enrolledUser('login-ceiling');
      // Many addresses, each failure after the previous throttle has passed.
      for (let i = 0; i <= ACCOUNT_FAILURE_WINDOW.limit + 5; i++) {
        expect(
          (await login.beginLogin('login-ceiling', 'wrong-password!', `192.0.2.${i + 1}`)).status,
        ).toBe('failure');
        clock.advance(THROTTLE_CAP_MS);
      }
      // A successful login resets the consecutive counter …
      await t.db.update(users).set({ failedLogins: 0 }).where(eq(users.id, userId));
      await login.beginLogin('login-ceiling', 'wrong-password!', '192.0.2.200');
      // … but above the ceiling the next failure gets the full (short) throttle at once.
      const row = await userRow(userId);
      expect(row.lockedUntil).toEqual(new Date(clock.current().getTime() + THROTTLE_CAP_MS));
      clock.advance(THROTTLE_CAP_MS);
      expect((await login.beginLogin('login-ceiling', PASSWORD, '192.0.2.201')).status).toBe(
        'totp_required',
      );
    });

    it('ignores a long lock left behind by the earlier lockout design', async () => {
      const { userId } = await enrolledUser('login-legacy-lock');
      await t.db
        .update(users)
        .set({ failedLogins: 30, lockedUntil: new Date(clock.current().getTime() + 15 * MINUTE) })
        .where(eq(users.id, userId));
      expect((await login.beginLogin('login-legacy-lock', PASSWORD, null)).status).toBe(
        'totp_required',
      );
    });

    it('counts wrong TOTP codes towards the backoff and resets on success', async () => {
      const { userId, secret } = await enrolledUser('login-totp-fail');
      const begun = await login.beginLogin('login-totp-fail', PASSWORD, null);
      if (begun.status !== 'totp_required') throw new Error(begun.status);
      expect((await login.completeLogin(begun.pendingToken, '000000', null)).status).toBe(
        'failure',
      );
      expect((await userRow(userId)).failedLogins).toBe(1);
      // Locked for 1 s: even the right code fails.
      expect(
        (await login.completeLogin(begun.pendingToken, totpCode(secret, clock.current()), null))
          .status,
      ).toBe('failure');
      clock.advance(SECOND);
      expect(
        (await login.completeLogin(begun.pendingToken, totpCode(secret, clock.current()), null))
          .status,
      ).toBe('success');
      const row = await userRow(userId);
      expect(row.failedLogins).toBe(0);
      expect(row.lockedUntil).toBeNull();
    });

    it('rehashes passwords with outdated parameters on login', async () => {
      const weak = await hash(PASSWORD, { memoryCost: 8192, timeCost: 1 });
      const userId = await createUser(t.db, { username: 'login-rehash', passwordHash: weak });
      expect((await login.beginLogin('login-rehash', PASSWORD, null)).status).toBe(
        'totp_enrollment_required',
      );
      expect((await userRow(userId)).passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    });

    it('expires a pending login after ten minutes', async () => {
      const { secret } = await enrolledUser('login-slow');
      const begun = await login.beginLogin('login-slow', PASSWORD, null);
      if (begun.status !== 'totp_required') throw new Error(begun.status);
      clock.advance(10 * MINUTE);
      expect(
        (await login.completeLogin(begun.pendingToken, totpCode(secret, clock.current()), null))
          .status,
      ).toBe('failure');
    });

    it('re-authenticates with password and TOTP', async () => {
      const { secret } = await enrolledUser('login-reauth');
      const begun = await login.beginLogin('login-reauth', PASSWORD, null);
      if (begun.status !== 'totp_required') throw new Error(begun.status);
      const done = await login.completeLogin(
        begun.pendingToken,
        totpCode(secret, clock.current()),
        null,
      );
      if (done.status !== 'success') throw new Error(done.status);
      const token = done.session.token;
      clock.advance(60 * SECOND);

      expect(
        (
          await login.reauthenticate(
            token,
            'wrong-password!',
            totpCode(secret, clock.current()),
            null,
          )
        ).status,
      ).toBe('failure');
      clock.advance(2 * SECOND);
      expect((await login.reauthenticate(token, PASSWORD, '000000', null)).status).toBe('failure');
      clock.advance(5 * SECOND);
      expect(
        (await login.reauthenticate(token, PASSWORD, totpCode(secret, clock.current()), null))
          .status,
      ).toBe('success');
      const s = await validateSession(t.db, token, { now: clock.now });
      expect(isReauthFresh(s!, clock.current())).toBe(true);
      // Pending sessions cannot re-authenticate.
      const pending = await login.beginLogin('login-reauth', PASSWORD, null);
      if (pending.status !== 'totp_required') throw new Error(pending.status);
      clock.advance(30 * SECOND);
      expect(
        (
          await login.reauthenticate(
            pending.pendingToken,
            PASSWORD,
            totpCode(secret, clock.current()),
            null,
          )
        ).status,
      ).toBe('failure');
    });

    it('blocks an IP after too many failures', async () => {
      const limiter = createAuthFailureLimiter(createDbRateLimiter(t.db, { now: clock.now }), {
        authFailure: { limit: 3, windowMs: 15 * MINUTE },
      });
      const limited = createLoginService({
        db: t.db,
        secretBox,
        now: clock.now,
        authFailures: limiter,
      });
      await createUser(t.db, { username: 'login-ip', passwordHash });
      for (let i = 0; i < 3; i++) {
        expect(
          (await limited.beginLogin('nobody', 'whatever-password', '203.0.113.9')).status,
        ).toBe('failure');
      }
      const blocked = await limited.beginLogin('login-ip', PASSWORD, '203.0.113.9');
      expect(blocked.status).toBe('rate_limited');
      expect(blocked.status === 'rate_limited' && blocked.retryAfterMs).toBeGreaterThan(0);
      expect((await limited.beginLogin('login-ip', PASSWORD, '203.0.113.10')).status).toBe(
        'totp_enrollment_required',
      );
    });
  });

  describe('DB rate limiter', () => {
    it('counts per fixed window and survives new limiter instances', async () => {
      const window = { limit: 2, windowMs: MINUTE };
      clock.set(new Date('2026-07-01T00:00:10.000Z'));
      const a = createDbRateLimiter(t.db, { now: clock.now });
      expect(await a.hit('test:bucket', window)).toEqual({
        allowed: true,
        hits: 1,
        retryAfterMs: 0,
      });
      expect((await a.hit('test:bucket', window)).allowed).toBe(true);
      const b = createDbRateLimiter(t.db, { now: clock.now });
      expect(await b.peek('test:bucket', window)).toEqual({
        allowed: false,
        hits: 2,
        retryAfterMs: 50_000,
      });
      expect(await b.hit('test:bucket', window)).toEqual({
        allowed: false,
        hits: 3,
        retryAfterMs: 50_000,
      });
      expect((await b.hit('test:other', window)).allowed).toBe(true);
      clock.advance(50 * SECOND);
      expect(await b.hit('test:bucket', window)).toEqual({
        allowed: true,
        hits: 1,
        retryAfterMs: 0,
      });
      await b.reset('test:bucket', window);
      expect((await b.peek('test:bucket', window)).hits).toBe(0);
      expect(await purgeRateCounters(t.db, new Date('2026-07-01T00:01:00.000Z'))).toBeGreaterThan(
        0,
      );
      await expect(b.hit('', window)).rejects.toThrow(RangeError);
    });

    it('counts concurrent hits exactly and tells each one its own rank', async () => {
      const limiter = createDbRateLimiter(t.db, { now: clock.now });
      const window = { limit: 100, windowMs: MINUTE };
      const hits = await Promise.all(
        Array.from({ length: 20 }, () => limiter.hit('test:concurrent', window)),
      );
      expect((await limiter.peek('test:concurrent', window)).hits).toBe(20);
      expect(hits.map((h) => h.hits).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
      // With a limit of 5, exactly five of a concurrent burst are allowed.
      const small = { limit: 5, windowMs: MINUTE };
      const taken = await Promise.all(
        Array.from({ length: 20 }, () => limiter.take('test:burst', small)),
      );
      expect(taken.filter((d) => d.allowed)).toHaveLength(5);
      await Promise.all(taken.slice(0, 3).map((d) => d.refund()));
      expect((await limiter.peek('test:burst', small)).hits).toBe(17);
    });
  });

  // Runs last: creating an admin ends the setup phase for this schema.
  describe('bootstrap', () => {
    it('issues a 128-bit code only while no admin exists and creates the first admin', async () => {
      expect(await isSetupRequired(t.db)).toBe(true);
      const issued = await issueSetupCode(t.db, { now: clock.now });
      if (!issued.ok) throw new Error(issued.error);
      expect(issued.value.code.replaceAll('-', '')).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(issued.value.expiresAt).toEqual(new Date(clock.current().getTime() + 30 * MINUTE));
      const [row] = await t.db.select().from(settings).where(eq(settings.name, SETUP_CODE_SETTING));
      expect(JSON.stringify(row!.value)).not.toContain(issued.value.code.replaceAll('-', ''));

      expect(
        await createFirstAdmin(t.db, issued.value.code, 'root', 'short', { now: clock.now }),
      ).toEqual({
        ok: false,
        error: { kind: 'weak_password', violation: 'too_short' },
      });
      expect(
        await createFirstAdmin(t.db, 'WRONG-CODE', 'root', PASSWORD, { now: clock.now }),
      ).toEqual({
        ok: false,
        error: { kind: 'invalid_code' },
      });
      // The same username rule as every later account (USERNAME_PATTERN in @zorma/shared).
      for (const bad of ['r', 'ro', 'ro ot', '-root', 'röot', 'x'.repeat(65)]) {
        expect(
          await createFirstAdmin(t.db, issued.value.code, bad, PASSWORD, { now: clock.now }),
        ).toEqual({ ok: false, error: { kind: 'invalid_username' } });
      }
      const [meta] = await t.db.select().from(gatewayMeta);
      const created = await createFirstAdmin(
        t.db,
        issued.value.code.toLowerCase(),
        'root',
        PASSWORD,
        { now: clock.now },
      );
      if (!created.ok) throw new Error(JSON.stringify(created.error));
      const admin = await userRow(created.value.userId);
      expect(admin).toMatchObject({
        username: 'root',
        role: 'admin',
        kind: 'human',
        status: 'active',
      });
      expect(admin.passwordHash).toMatch(/^\$argon2id\$/);
      const [meta2] = await t.db.select().from(gatewayMeta);
      expect(meta2!.policyEpoch).toBe(meta!.policyEpoch + 1);

      expect(await isSetupRequired(t.db)).toBe(false);
      expect(
        await t.db.select().from(settings).where(eq(settings.name, SETUP_CODE_SETTING)),
      ).toEqual([]);
      expect(
        await createFirstAdmin(t.db, issued.value.code, 'root2', PASSWORD, { now: clock.now }),
      ).toEqual({
        ok: false,
        error: { kind: 'setup_unavailable' },
      });
      expect(await issueSetupCode(t.db)).toEqual({ ok: false, error: 'admin_exists' });

      // The new admin logs in and has to enroll TOTP.
      expect((await login.beginLogin('root', PASSWORD, null)).status).toBe(
        'totp_enrollment_required',
      );
    });
  });
});

describe.skipIf(!hasTestDatabase())('bootstrap code invalidation (MySQL)', () => {
  let t: TestDatabase;
  const clock = testClock();

  beforeAll(async () => {
    t = await createTestDatabase();
  });

  afterAll(async () => {
    await t?.drop();
  });

  it('invalidates the code after five wrong attempts', async () => {
    const issued = await issueSetupCode(t.db, { now: clock.now });
    if (!issued.ok) throw new Error(issued.error);
    for (let i = 0; i < 5; i++) {
      expect(
        await createFirstAdmin(t.db, `bad-${i}`, 'root', PASSWORD, { now: clock.now }),
      ).toEqual({
        ok: false,
        error: { kind: 'invalid_code' },
      });
    }
    expect(
      await createFirstAdmin(t.db, issued.value.code, 'root', PASSWORD, { now: clock.now }),
    ).toEqual({
      ok: false,
      error: { kind: 'setup_unavailable' },
    });
  });

  it('expires the code after 30 minutes and replaces it on reissue', async () => {
    const first = await issueSetupCode(t.db, { now: clock.now });
    const second = await issueSetupCode(t.db, { now: clock.now });
    if (!first.ok || !second.ok) throw new Error('issue failed');
    expect(
      await createFirstAdmin(t.db, first.value.code, 'root', PASSWORD, { now: clock.now }),
    ).toEqual({
      ok: false,
      error: { kind: 'invalid_code' },
    });
    clock.advance(30 * MINUTE);
    expect(
      await createFirstAdmin(t.db, second.value.code, 'root', PASSWORD, { now: clock.now }),
    ).toEqual({
      ok: false,
      error: { kind: 'setup_unavailable' },
    });
  });

  it('rate-limits setup attempts per IP', async () => {
    const issued = await issueSetupCode(t.db, { now: clock.now });
    if (!issued.ok) throw new Error(issued.error);
    const limiter = createAuthFailureLimiter(createDbRateLimiter(t.db, { now: clock.now }), {
      setupCode: { limit: 1, windowMs: 15 * MINUTE },
    });
    const opts = { now: clock.now, ip: '198.51.100.1', limiter };
    expect((await createFirstAdmin(t.db, 'bad', 'root', PASSWORD, opts)).ok).toBe(false);
    const limited = await createFirstAdmin(t.db, issued.value.code, 'root', PASSWORD, opts);
    expect(!limited.ok && limited.error.kind).toBe('rate_limited');
    const ok = await createFirstAdmin(t.db, issued.value.code, 'root', PASSWORD, {
      ...opts,
      ip: '198.51.100.2',
    });
    expect(ok.ok).toBe(true);
  });
});
