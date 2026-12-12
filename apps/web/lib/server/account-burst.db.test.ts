/**
 * A burst of parallel self-service changes by one signed-in user must not starve the connection
 * pool. Each change runs in a transaction that locks the user's row; an audit write that took a
 * second pool connection instead of the transaction's own one used to hold every connection of the
 * pool (row-lock waiters plus the lock holder waiting for a connection) until MySQL's lock wait
 * timeout, stalling every other request, the gateway included.
 */
import { randomBytes } from 'node:crypto';
import type * as PasswordModule from '../../../../packages/auth/src/password.ts';
import {
  AUTH_FAILURE_WINDOW,
  createSecretBox,
  hashPassword,
  createSession,
  type IssuedSession,
} from '@zorma/auth';
import { auditAdminEvents, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { parseConfig } from '@zorma/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Services, UserActor } from './services';

const holder = vi.hoisted(() => ({ services: undefined as unknown, verifications: 0 }));
vi.mock('./container', () => ({ getServices: async () => holder.services }));
// The module itself (not the package export), so the login service's own calls are counted too.
vi.mock('../../../../packages/auth/src/password.ts', async (importOriginal) => {
  const real = await importOriginal<typeof PasswordModule>();
  return {
    ...real,
    verifyPassword: async (...args: Parameters<typeof real.verifyPassword>) => {
      if (args[0]) holder.verifications++;
      return real.verifyPassword(...args);
    },
  };
});

const { createServices } = await import('./services');
const account = await import('./account');

const PASSWORD = 'correct horse battery staple 42';
/** More parallel requests than the test pool has connections (4). */
const BURST = 12;
/** Generous for a dozen small transactions; a stalled pool waits for the 50 s lock timeout. */
const QUICK_MS = 8_000;

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe.skipIf(!hasTestDatabase())('a burst of own-account changes (MySQL)', () => {
  let t: TestDatabase;
  let services: Services;
  let actor: UserActor;
  let current: IssuedSession;

  beforeAll(async () => {
    t = await createTestDatabase();
    services = createServices({
      config: parseConfig({
        DATABASE_URL: t.url,
        PUBLIC_BASE_URL: 'https://mcp.example.test',
        MASTER_KEY_FILE: '/not/used/in/this/test',
      }),
      db: t.db,
      pool: t.pool,
      secretBox: createSecretBox({ current: randomBytes(32) }),
    });
    holder.services = services;
    const code = (await services.setup.issueCode()) as { ok: true; value: { code: string } };
    const created = await services.setup.createFirstAdmin(code.value.code, 'root', PASSWORD, null);
    if (!created.ok) throw new Error('setup failed');
    actor = {
      kind: 'user',
      userId: created.value.userId,
      username: 'root',
      role: 'admin',
      ip: '203.0.113.5',
      requestId: 'burst',
    };
    current = await createSession(t.db, { userId: actor.userId, mfaAt: new Date() });
  });

  afterAll(async () => {
    await t?.[Symbol.asyncDispose]();
  });

  async function auditCount(action: string): Promise<number> {
    const [row] = await t.db
      .select({ n: sql<number>`count(*)` })
      .from(auditAdminEvents)
      .where(eq(auditAdminEvents.action, action));
    return Number(row?.n ?? 0);
  }

  it('e-mail changes complete quickly and other queries are served meanwhile', async () => {
    const started = Date.now();
    const burst = Promise.all(
      Array.from({ length: BURST }, (_, i) =>
        account.updateOwnEmail(actor, `root+${i}@example.org`),
      ),
    );
    // An unrelated query issued while the burst runs gets a connection.
    const unrelated = await within(t.db.execute(sql`select 1 as one`), QUICK_MS, 'unrelated query');
    expect(unrelated).toBeDefined();
    const results = await within(burst, QUICK_MS, 'e-mail burst');
    expect(results.every((r) => r.ok)).toBe(true);
    expect(Date.now() - started).toBeLessThan(QUICK_MS);
    expect(await auditCount('user.update_email')).toBe(BURST);
  });

  it('password changes complete quickly and other queries are served meanwhile', async () => {
    const started = Date.now();
    const burst = Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        account.changeOwnPassword(
          { ...actor, ip: `198.51.100.${i + 1}` },
          current.token,
          // Only the first one knows the current password; the rest fail on it or on the new one.
          { currentPassword: PASSWORD, newPassword: `a brand new passphrase ${i}` },
        ),
      ),
    );
    const unrelated = await within(t.db.execute(sql`select 1 as one`), QUICK_MS, 'unrelated query');
    expect(unrelated).toBeDefined();
    const results = await within(burst, 2 * QUICK_MS, 'password burst');
    expect(results.some((r) => r.ok)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2 * QUICK_MS);
  });

  it('a burst of wrong current passwords is checked at most the per-IP limit times', async () => {
    holder.verifications = 0;
    const attacker = { ...actor, ip: '192.0.2.77' };
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        account.changeOwnPassword(attacker, current.token, {
          currentPassword: `guess number ${i}`,
          newPassword: 'a brand new passphrase x',
        }),
      ),
    );
    expect(holder.verifications).toBeLessThanOrEqual(AUTH_FAILURE_WINDOW.limit);
    expect(results.every((r) => !r.ok)).toBe(true);
    expect(results.some((r) => !r.ok && r.field === 'form')).toBe(true);
  });

  it('wrong current passwords from many addresses are throttled per account', async () => {
    await t.db
      .update(users)
      .set({ failedLogins: 0, lockedUntil: null, passwordHash: await hashPassword(PASSWORD) })
      .where(eq(users.id, actor.userId));
    holder.verifications = 0;
    // One address each: the per-IP limit alone would let every one of them be checked.
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        account.changeOwnPassword(
          { ...actor, ip: `198.18.${Math.floor(i / 200)}.${(i % 200) + 1}` },
          current.token,
          { currentPassword: `guess number ${i}`, newPassword: 'a brand new passphrase y' },
        ),
      ),
    );
    expect(holder.verifications).toBeLessThanOrEqual(1);
    expect(results.every((r) => !r.ok && r.field === 'currentPassword')).toBe(true);
    const [row] = await t.db.select().from(users).where(eq(users.id, actor.userId));
    expect(row!.failedLogins).toBe(1);
    // Once the throttle has passed, the right password works.
    const right = { currentPassword: PASSWORD, newPassword: 'a brand new passphrase z' };
    await new Promise((resolve) =>
      setTimeout(resolve, row!.lockedUntil!.getTime() - Date.now() + 50),
    );
    expect(await account.changeOwnPassword(actor, current.token, right)).toMatchObject({
      ok: true,
    });
  });
});
