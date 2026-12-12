/**
 * The signed-in user's own account operations against real MySQL: e-mail, password change with
 * session revocation, the session list, and recovery codes. `getServices()` is replaced by
 * services built on the test database.
 */
import { randomBytes } from 'node:crypto';
import {
  consumeRecoveryCode,
  createSecretBox,
  createSession,
  verifyPassword,
  type IssuedSession,
} from '@zorma/auth';
import { auditAdminEvents, sessions, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { parseConfig, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Services, UserActor } from './services';

const holder = vi.hoisted(() => ({ services: undefined as unknown }));
vi.mock('./container', () => ({ getServices: async () => holder.services }));

const { createServices } = await import('./services');
const account = await import('./account');

const PASSWORD = 'correct horse battery staple 42';

describe.skipIf(!hasTestDatabase())('own account operations (MySQL)', () => {
  let t: TestDatabase;
  let services: Services;
  let actor: UserActor;
  let other: UserActor;
  let current: IssuedSession;

  const signedIn = (userId: UserId, userAgent: string) =>
    createSession(t.db, { userId, ip: '203.0.113.5', userAgent, mfaAt: new Date() });

  async function passwordHash(userId: UserId): Promise<string | null> {
    const [row] = await t.db
      .select({ hash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId));
    return row?.hash ?? null;
  }

  /** Waits until the per-account throttle after a wrong password has passed (at most 8 s). */
  async function waitOutThrottle(userId: UserId): Promise<void> {
    const [row] = await t.db
      .select({ lockedUntil: users.lockedUntil })
      .from(users)
      .where(eq(users.id, userId));
    const left = (row?.lockedUntil?.getTime() ?? 0) - Date.now();
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left + 50));
  }

  async function auditActions(userId: UserId): Promise<string[]> {
    const rows = await t.db
      .select({ action: auditAdminEvents.action })
      .from(auditAdminEvents)
      .where(eq(auditAdminEvents.actorUserId, userId))
      .orderBy(auditAdminEvents.id);
    return rows.map((r) => r.action).filter((a) => a.startsWith('user.') && a !== 'user.create');
  }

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
      requestId: 'test',
    };

    const invited = await services.users.createUser(actor, {
      username: 'bob',
      role: 'user',
      kind: 'human',
    });
    if (!invited.ok) throw new Error('could not create bob');
    other = { ...actor, userId: invited.value.user.id, username: 'bob', role: 'user' };
    current = await signedIn(actor.userId, 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0');
  });

  afterAll(async () => {
    await t?.[Symbol.asyncDispose]();
  });

  it('reads the own profile', async () => {
    const profile = await account.getOwnProfile(actor);
    expect(profile).toMatchObject({ username: 'root', role: 'admin', email: null });
  });

  describe('email', () => {
    it('rejects an invalid address and keeps the old one', async () => {
      expect(await account.updateOwnEmail(actor, 'not an address')).toEqual({
        ok: false,
        message: 'Enter a valid email address.',
      });
      expect((await account.getOwnProfile(actor))?.email).toBeNull();
    });

    it('sets, trims and clears the address, auditing only real changes', async () => {
      expect(await account.updateOwnEmail(actor, '  root@example.org ')).toEqual({
        ok: true,
        email: 'root@example.org',
      });
      expect((await account.getOwnProfile(actor))?.email).toBe('root@example.org');
      await account.updateOwnEmail(actor, 'root@example.org');
      expect(await account.updateOwnEmail(actor, '')).toEqual({ ok: true, email: null });
      expect((await account.getOwnProfile(actor))?.email).toBeNull();
      expect(await auditActions(actor.userId)).toEqual(['user.update_email', 'user.update_email']);
    });
  });

  describe('sessions', () => {
    it('lists signed-in sessions of the user only, marking the current one', async () => {
      await signedIn(actor.userId, 'Mozilla/5.0 (Windows NT 10.0) Firefox/130.0');
      await createSession(t.db, { userId: actor.userId, mfaAt: null }); // a pending login
      await signedIn(other.userId, 'someone else');

      const listed = await account.listOwnSessions(actor, current.token);
      expect(listed).toHaveLength(2);
      expect(listed[0]).toMatchObject({ current: true, ip: '203.0.113.5' });
      expect(listed[1]!.current).toBe(false);

      // Another session can be ended; the current one cannot, nor can a stranger's.
      expect(await account.revokeOwnSession(actor, current.token, listed[0]!.id)).toBe(false);
      expect(await account.revokeOwnSession(actor, current.token, 'zz')).toBe(false);
      const [bobs] = await account.listOwnSessions(other, 'x'.repeat(43));
      expect(await account.revokeOwnSession(actor, current.token, bobs!.id)).toBe(false);
      expect(await account.revokeOwnSession(actor, current.token, listed[1]!.id)).toBe(true);
      expect((await account.listOwnSessions(actor, current.token)).map((s) => s.current)).toEqual([
        true,
      ]);
      await t.db.delete(sessions).where(eq(sessions.userId, other.userId));
    });
  });

  describe('password', () => {
    it('refuses a wrong current password and a weak new one, changing nothing', async () => {
      const before = await passwordHash(actor.userId);
      expect(
        await account.changeOwnPassword(actor, current.token, {
          currentPassword: 'not the password',
          newPassword: 'a brand new passphrase 1',
        }),
      ).toMatchObject({ ok: false, field: 'currentPassword' });
      expect(
        await account.changeOwnPassword(actor, current.token, {
          currentPassword: PASSWORD,
          newPassword: 'short',
        }),
      ).toMatchObject({ ok: false, field: 'newPassword', message: 'Use at least 12 characters.' });
      expect(
        await account.changeOwnPassword(actor, current.token, {
          currentPassword: PASSWORD,
          newPassword: 'my name is root, ok?',
        }),
      ).toMatchObject({ ok: false, field: 'newPassword' });
      expect(await passwordHash(actor.userId)).toBe(before);
      // The wrong current password started the account's short throttle.
      await waitOutThrottle(actor.userId);
    });

    it('changes the password and ends every other session but keeps the current one', async () => {
      await signedIn(actor.userId, 'laptop');
      await signedIn(actor.userId, 'phone');
      const newPassword = 'a brand new passphrase 1';

      const result = await account.changeOwnPassword(actor, current.token, {
        currentPassword: PASSWORD,
        newPassword,
      });
      // Two new sessions plus the unfinished login created in the session test.
      expect(result).toEqual({ ok: true, signedOutSessions: 3 });

      expect((await verifyPassword(await passwordHash(actor.userId), newPassword)).ok).toBe(true);
      expect((await verifyPassword(await passwordHash(actor.userId), PASSWORD)).ok).toBe(false);
      const left = await account.listOwnSessions(actor, current.token);
      expect(left.map((s) => s.current)).toEqual([true]);
      expect(await services.sessions.validate(current.token)).not.toBeNull();
      expect(await auditActions(actor.userId)).toContain('user.change_password');
    });
  });

  describe('recovery codes', () => {
    it('regenerates ten codes, replacing the old ones', async () => {
      expect(await account.getOwnTotpStatus(actor)).toEqual({
        confirmedAt: null,
        unusedRecoveryCodes: 0,
      });
      const first = await account.regenerateOwnRecoveryCodes(actor);
      expect(first).toHaveLength(10);
      for (const code of first) expect(code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
      expect((await account.getOwnTotpStatus(actor)).unusedRecoveryCodes).toBe(10);

      expect(await consumeRecoveryCode(t.db, actor.userId, first[0]!)).toBe(true);
      expect((await account.getOwnTotpStatus(actor)).unusedRecoveryCodes).toBe(9);

      const second = await account.regenerateOwnRecoveryCodes(actor);
      expect(second.filter((code) => first.includes(code))).toEqual([]);
      expect(await consumeRecoveryCode(t.db, actor.userId, first[1]!)).toBe(false);
      expect((await account.getOwnTotpStatus(actor)).unusedRecoveryCodes).toBe(10);
      expect(await auditActions(actor.userId)).toContain('user.recovery_codes_regenerate');
    });
  });

  it('ends all sessions of the user on request, counting only signed-in ones', async () => {
    await signedIn(actor.userId, 'tablet');
    // An unfinished sign-in of the same account (password done, code pending).
    const pending = await createSession(t.db, { userId: actor.userId, ip: '203.0.113.9' });
    const listed = await account.listOwnSessions(actor, current.token);
    const shown = listed.length;
    expect(shown).toBeGreaterThanOrEqual(2);

    expect(await account.revokeAllOwnSessions(actor)).toBe(shown);
    expect(await account.listOwnSessions(actor, current.token)).toEqual([]);
    // The pending login was ended too.
    expect(await t.db.select().from(sessions).where(eq(sessions.userId, actor.userId))).toEqual([]);
    expect(await services.sessions.validate(pending.token)).toBeNull();
    const [event] = await t.db
      .select()
      .from(auditAdminEvents)
      .where(eq(auditAdminEvents.action, 'user.sessions_revoke_all'));
    expect(event!.diff).toEqual({ after: { sessionsEnded: shown, pendingLoginsEnded: 1 } });
  });
});
