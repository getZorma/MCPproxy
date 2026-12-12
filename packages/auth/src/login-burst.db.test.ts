/**
 * Parallel bursts against the login, second-factor, enrollment, re-authentication and setup
 * steps. Every limit must be taken before the credential is checked, so a burst far above a limit
 * gets at most that many checks. The verifiers are wrapped to count how often they really ran.
 */
import type * as TotpModule from './totp.ts';
import type * as PasswordModule from './password.ts';
import { createDb, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import type { UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  /** Argon2 verifications, real and dummy. */
  argon2: 0,
  /** Verifications against a stored hash (a real account's password). */
  passwords: 0,
  totp: 0,
  recovery: 0,
  enrollment: 0,
}));

vi.mock('./password.ts', async (importOriginal) => {
  const real = await importOriginal<typeof PasswordModule>();
  return {
    ...real,
    verifyPassword: async (stored: string | null | undefined, password: string) => {
      calls.argon2++;
      if (stored) calls.passwords++;
      return real.verifyPassword(stored, password);
    },
  };
});

vi.mock('./totp.ts', async (importOriginal) => {
  const real = await importOriginal<typeof TotpModule>();
  return {
    ...real,
    verifyTotpCode: async (...args: Parameters<typeof real.verifyTotpCode>) => {
      calls.totp++;
      return real.verifyTotpCode(...args);
    },
    consumeRecoveryCode: async (...args: Parameters<typeof real.consumeRecoveryCode>) => {
      calls.recovery++;
      return real.consumeRecoveryCode(...args);
    },
    confirmTotpEnrollment: async (...args: Parameters<typeof real.confirmTotpEnrollment>) => {
      calls.enrollment++;
      return real.confirmTotpEnrollment(...args);
    },
  };
});

const { createFirstAdmin, issueSetupCode, SETUP_CODE_MAX_FAILURES } =
  await import('./bootstrap.ts');
const { MINUTE, SECOND } = await import('./clock.ts');
const { createLoginService, LOGIN_BACKOFF_MAX_MS } = await import('./login.ts');
const { hashPassword } = await import('./password.ts');
const { AUTH_FAILURE_WINDOW, createAuthFailureLimiter, createDbRateLimiter } =
  await import('./rate-limit.ts');
const { SESSION_AUTH_FAILURE_LIMIT, validateSession } = await import('./sessions.ts');
const { createUser, testClock, testSecretBox, totpCode } = await import('./test-helpers.ts');
const { beginTotpEnrollment, confirmTotpEnrollment } = await import('./totp.ts');

const PASSWORD = 'violet-tractor-glides';
/** Far above every limit (30 per IP, one per throttle window per account, 5 per session). */
const BURST = 200;
const ATTACKER = '203.0.113.66';

describe.skipIf(!hasTestDatabase())('parallel bursts take every limit first (MySQL)', () => {
  let t: TestDatabase;
  let passwordHash: string;
  const clock = testClock();
  const secretBox = testSecretBox();
  let seq = 0;

  beforeAll(async () => {
    t = await createTestDatabase();
    passwordHash = await hashPassword(PASSWORD);
  });
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(() => {
    Object.assign(calls, { argon2: 0, passwords: 0, totp: 0, recovery: 0, enrollment: 0 });
    // A fresh window and throttle for every test.
    clock.advance(20 * MINUTE);
  });

  /** A login service with the real per-IP limit (30 failures per 15 minutes). */
  function service() {
    return createLoginService({
      db: t.db,
      secretBox,
      now: clock.now,
      authFailures: createAuthFailureLimiter(createDbRateLimiter(t.db, { now: clock.now }), {}),
    });
  }

  async function enrolledUser() {
    const username = `burst-${++seq}`;
    const userId = await createUser(t.db, { username, passwordHash });
    const deps = { secretBox, now: clock.now };
    const begun = await beginTotpEnrollment(
      t.db,
      userId,
      { issuer: 'Z', accountName: username },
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
    clock.advance(90 * SECOND);
    return {
      userId,
      username,
      secret: begun.value.secret,
      recovery: confirmed.value.recoveryCodes,
    };
  }

  async function pendingLogin(login: ReturnType<typeof service>, username: string) {
    const begun = await login.beginLogin(username, PASSWORD, '198.51.100.1');
    if (begun.status !== 'totp_required') throw new Error(begun.status);
    return begun.pendingToken;
  }

  async function signedIn(login: ReturnType<typeof service>, username: string, secret: string) {
    const pending = await pendingLogin(login, username);
    const done = await login.completeLogin(pending, totpCode(secret, clock.current()), null);
    if (done.status !== 'success') throw new Error(done.status);
    clock.advance(60 * SECOND);
    return done.session.token;
  }

  const burst = <T>(attempt: (i: number) => Promise<T>) =>
    Promise.all(Array.from({ length: BURST }, (_, i) => attempt(i)));

  const statuses = (results: { status: string }[]) => new Set(results.map((r) => r.status));

  it('passwords: one account check per throttle window, Argon2 at most the per-IP limit', async () => {
    const login = service();
    const { username } = await enrolledUser();
    const results = await burst((i) => login.beginLogin(username, `guess-${i}-password`, ATTACKER));
    expect(calls.passwords).toBeLessThanOrEqual(1);
    expect(calls.argon2).toBeLessThanOrEqual(AUTH_FAILURE_WINDOW.limit);
    expect(statuses(results)).toEqual(new Set(['failure', 'rate_limited']));
    // The owner, from another address, gets in within the throttle cap.
    clock.advance(LOGIN_BACKOFF_MAX_MS);
    expect((await login.beginLogin(username, PASSWORD, '198.51.100.20')).status).toBe(
      'totp_required',
    );
  });

  it('TOTP codes: one check for a burst on a pending login; the right code works afterwards', async () => {
    const login = service();
    const { username, secret } = await enrolledUser();
    const pending = await pendingLogin(login, username);
    calls.argon2 = calls.passwords = 0;
    const results = await burst((i) =>
      login.completeLogin(pending, String(i).padStart(6, '0'), ATTACKER),
    );
    expect(calls.totp).toBeLessThanOrEqual(1);
    expect(statuses(results)).toEqual(new Set(['failure', 'rate_limited']));
    clock.advance(LOGIN_BACKOFF_MAX_MS);
    const done = await login.completeLogin(pending, totpCode(secret, clock.current()), null);
    expect(done.status).toBe('success');
  });

  it('recovery codes: one check for a burst on a pending login', async () => {
    const login = service();
    const { username, recovery } = await enrolledUser();
    const pending = await pendingLogin(login, username);
    const results = await burst((i) =>
      login.completeLogin(pending, `AAAA-BBBB-CCCC-${String(i).padStart(4, '0')}`, ATTACKER),
    );
    expect(calls.recovery).toBeLessThanOrEqual(1);
    expect(statuses(results)).toEqual(new Set(['failure', 'rate_limited']));
    clock.advance(LOGIN_BACKOFF_MAX_MS);
    expect((await login.completeLogin(pending, recovery[0]!, null)).status).toBe('success');
  });

  it(`ends a pending login after ${SESSION_AUTH_FAILURE_LIMIT} wrong codes`, async () => {
    const login = service();
    const { username, secret, userId } = await enrolledUser();
    const pending = await pendingLogin(login, username);
    for (let i = 0; i < SESSION_AUTH_FAILURE_LIMIT; i++) {
      clock.advance(LOGIN_BACKOFF_MAX_MS);
      expect((await login.completeLogin(pending, '000000', null)).status).toBe('failure');
    }
    expect(calls.totp).toBe(SESSION_AUTH_FAILURE_LIMIT);
    expect(await validateSession(t.db, pending, { now: clock.now, allowPending: true })).toBeNull();
    // Even the right code is no longer checked; the password step must be repeated.
    clock.advance(LOGIN_BACKOFF_MAX_MS);
    expect(
      (await login.completeLogin(pending, totpCode(secret, clock.current()), null)).status,
    ).toBe('failure');
    expect(calls.totp).toBe(SESSION_AUTH_FAILURE_LIMIT);
    // The account itself is not locked.
    const [row] = await t.db
      .select()
      .from(users)
      .where(eq(users.id, userId as UserId));
    expect(row!.lockedUntil!.getTime() - clock.current().getTime()).toBeLessThanOrEqual(
      LOGIN_BACKOFF_MAX_MS,
    );
    await signedIn(login, username, secret);
  });

  it('enrollment codes: one check for a burst on a pending enrollment', async () => {
    const login = service();
    const username = `burst-enroll-${++seq}`;
    await createUser(t.db, { username, passwordHash });
    const begun = await login.beginLogin(username, PASSWORD, '198.51.100.1');
    if (begun.status !== 'totp_enrollment_required') throw new Error(begun.status);
    const enrollment = await login.startTotpEnrollment(begun.pendingToken);
    const results = await burst((i) =>
      login.completeTotpEnrollment(begun.pendingToken, String(i).padStart(6, '0'), ATTACKER),
    );
    expect(calls.enrollment).toBeLessThanOrEqual(1);
    expect(statuses(results)).toEqual(new Set(['failure', 'rate_limited']));
    clock.advance(LOGIN_BACKOFF_MAX_MS);
    const done = await login.completeTotpEnrollment(
      begun.pendingToken,
      totpCode(enrollment!.secret, clock.current()),
      null,
    );
    expect(done.status).toBe('success');
  });

  it('re-authentication: one check for a burst; the right confirmation works afterwards', async () => {
    const login = service();
    const { username, secret } = await enrolledUser();
    const token = await signedIn(login, username, secret);
    Object.assign(calls, { argon2: 0, passwords: 0, totp: 0 });
    const results = await burst((i) =>
      login.reauthenticate(token, PASSWORD, String(i).padStart(6, '0'), ATTACKER),
    );
    expect(calls.passwords).toBeLessThanOrEqual(1);
    expect(calls.totp).toBeLessThanOrEqual(1);
    expect(calls.argon2).toBeLessThanOrEqual(AUTH_FAILURE_WINDOW.limit);
    expect(statuses(results)).toEqual(new Set(['failure', 'rate_limited']));
    clock.advance(LOGIN_BACKOFF_MAX_MS);
    expect(
      (await login.reauthenticate(token, PASSWORD, totpCode(secret, clock.current()), null)).status,
    ).toBe('success');
  });

  it(`ends the session after ${SESSION_AUTH_FAILURE_LIMIT} wrong re-authentications in a row`, async () => {
    const login = service();
    const { username, secret } = await enrolledUser();
    const token = await signedIn(login, username, secret);
    for (let i = 0; i < SESSION_AUTH_FAILURE_LIMIT - 1; i++) {
      clock.advance(LOGIN_BACKOFF_MAX_MS);
      expect((await login.reauthenticate(token, 'wrong-password!', '000000', null)).status).toBe(
        'failure',
      );
    }
    // A success resets the count …
    clock.advance(LOGIN_BACKOFF_MAX_MS);
    expect(
      (await login.reauthenticate(token, PASSWORD, totpCode(secret, clock.current()), null)).status,
    ).toBe('success');
    for (let i = 0; i < SESSION_AUTH_FAILURE_LIMIT; i++) {
      clock.advance(LOGIN_BACKOFF_MAX_MS);
      expect((await login.reauthenticate(token, 'wrong-password!', '000000', null)).status).toBe(
        'failure',
      );
    }
    // … and the fifth wrong one in a row ends the session.
    expect(await validateSession(t.db, token, { now: clock.now })).toBeNull();
  });

  // Runs last: creating the admin ends the setup phase for this schema.
  it('setup codes: a burst checks at most the failure limit, then the code is gone', async () => {
    const issued = await issueSetupCode(t.db, { now: clock.now });
    if (!issued.ok) throw new Error(issued.error);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        createFirstAdmin(t.db, `WRONG-CODE-${i}`, `admin${i}`, PASSWORD, { now: clock.now }),
      ),
    );
    const kinds = results.map((r) => (r.ok ? 'created' : r.error.kind));
    expect(kinds.filter((k) => k === 'invalid_code').length).toBeLessThanOrEqual(
      SETUP_CODE_MAX_FAILURES,
    );
    expect(new Set(kinds)).toEqual(new Set(['invalid_code', 'setup_unavailable']));
    expect(
      await createFirstAdmin(t.db, issued.value.code, 'root', PASSWORD, { now: clock.now }),
    ).toEqual({ ok: false, error: { kind: 'setup_unavailable' } });
  });
});

describe.skipIf(!hasTestDatabase())(
  'a failed password step looks the same for every account (MySQL)',
  () => {
    let t: TestDatabase;
    const clock = testClock();
    const secretBox = testSecretBox();
    /** Statements sent to MySQL (pool queries and connections taken for transactions). */
    let statements = 0;

    beforeAll(async () => {
      t = await createTestDatabase();
    });
    afterAll(async () => {
      await t?.drop();
    });

    /** A Drizzle instance on the test pool that counts every statement and checkout. */
    function countingDb() {
      const counted = new Proxy(t.pool, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (
            typeof value === 'function' &&
            (property === 'query' || property === 'execute' || property === 'getConnection')
          ) {
            return (...args: unknown[]) => {
              statements++;
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return createDb(counted);
    }

    it('unknown, wrong, throttled, disabled and service accounts cost the same statements', async () => {
      const passwordHash = await hashPassword(PASSWORD);
      await createUser(t.db, { username: 'timing-known', passwordHash });
      await createUser(t.db, { username: 'timing-throttled', passwordHash });
      await createUser(t.db, { username: 'timing-disabled', passwordHash, status: 'disabled' });
      await createUser(t.db, { username: 'timing-service', kind: 'service' });
      const login = createLoginService({
        db: countingDb(),
        secretBox,
        now: clock.now,
        authFailures: createAuthFailureLimiter(
          createDbRateLimiter(countingDb(), { now: clock.now }),
        ),
      });
      // Put one account inside its throttle.
      await login.beginLogin('timing-throttled', 'wrong-password!', '192.0.2.9');

      const cost = async (username: string, options: { wait?: boolean } = {}) => {
        if (options.wait ?? true) clock.advance(10 * SECOND);
        statements = 0;
        const result = await login.beginLogin(username, 'wrong-password!', '192.0.2.10');
        expect(result).toEqual({ status: 'failure' });
        return statements;
      };
      const known = await cost('timing-known');
      // A wrong attempt puts the account inside its throttle; the next one is refused unchecked.
      await cost('timing-throttled');
      const throttled = await cost('timing-throttled', { wait: false });
      expect({
        unknown: await cost('timing-nobody'),
        throttled,
        disabled: await cost('timing-disabled'),
        service: await cost('timing-service'),
      }).toEqual({ unknown: known, throttled: known, disabled: known, service: known });
    });
  },
);
