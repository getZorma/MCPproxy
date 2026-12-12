/**
 * An administrator's two-factor reset of another user: the reset, the end of the user's sessions,
 * the policy epoch and the audit row commit together or not at all.
 */
import { randomBytes } from 'node:crypto';
import { beginTotpEnrollment, createSecretBox, createSession, validateSession } from '@zorma/auth';
import { auditAdminEvents, gatewayMeta, userTotp } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { parseConfig, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetTwoFactor } from './identity-admin';
import { createServices, type Services, type UserActor } from './services';

describe.skipIf(!hasTestDatabase())('admin two-factor reset (MySQL)', () => {
  let t: TestDatabase;
  let services: Services;
  let admin: UserActor;
  const secretBox = createSecretBox({ current: randomBytes(32) });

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
      secretBox,
    });
    const code = (await services.setup.issueCode()) as { ok: true; value: { code: string } };
    const created = await services.setup.createFirstAdmin(
      code.value.code,
      'root',
      'correct horse battery staple 42',
      null,
    );
    if (!created.ok) throw new Error('setup failed');
    admin = {
      kind: 'user',
      userId: created.value.userId,
      username: 'root',
      role: 'admin',
      ip: null,
      requestId: 'reset',
    };
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await t?.[Symbol.asyncDispose]();
  });

  /** A user with a confirmed authenticator and one signed-in session. */
  async function enrolledUser(username: string): Promise<{ id: UserId; session: string }> {
    const invited = await services.users.createUser(admin, {
      username,
      role: 'user',
      kind: 'human',
    });
    if (!invited.ok) throw new Error(invited.error.message);
    const id = invited.value.user.id;
    const begun = await beginTotpEnrollment(
      t.db,
      id,
      { issuer: 'Z', accountName: username },
      {
        secretBox,
      },
    );
    if (!begun.ok) throw new Error(begun.error);
    // Confirmed directly: the code check itself is not what this test is about.
    await t.db.update(userTotp).set({ confirmedAt: new Date() }).where(eq(userTotp.userId, id));
    const session = await createSession(t.db, { userId: id, mfaAt: new Date() });
    return { id, session: session.token };
  }

  const epoch = async () => (await t.db.select().from(gatewayMeta))[0]!.policyEpoch;
  const totpRows = async (id: UserId) =>
    (await t.db.select().from(userTotp).where(eq(userTotp.userId, id))).length;
  const resetEvents = async (id: UserId) =>
    (await t.db.select().from(auditAdminEvents).where(eq(auditAdminEvents.targetId, id))).filter(
      (row) => row.action === 'user.reset_totp',
    ).length;

  it('resets, ends the sessions, bumps the policy epoch and audits in one step', async () => {
    const user = await enrolledUser('reset-ok');
    const before = await epoch();
    const result = await resetTwoFactor(services, admin, user.id);
    expect(result).toEqual({ ok: true, value: { username: 'reset-ok' } });
    expect(await totpRows(user.id)).toBe(0);
    expect(await validateSession(t.db, user.session)).toBeNull();
    expect(await epoch()).toBe(before + 1);
    expect(await resetEvents(user.id)).toBe(1);
  });

  it('a failed audit write leaves the authenticator and the sessions in place', async () => {
    const user = await enrolledUser('reset-rollback');
    const before = await epoch();
    const original = services.audit.recordAdminEvent.bind(services.audit);
    const spy = vi
      .spyOn(services.audit, 'recordAdminEvent')
      .mockImplementation(async (event, tx) => {
        await original(event, tx);
        throw new Error('audit failure after the write');
      });
    try {
      await expect(resetTwoFactor(services, admin, user.id)).rejects.toThrow('audit failure');
    } finally {
      spy.mockRestore();
    }
    expect(await totpRows(user.id)).toBe(1);
    expect(await validateSession(t.db, user.session)).not.toBeNull();
    expect(await epoch()).toBe(before);
    expect(await resetEvents(user.id)).toBe(0);
  });
});
