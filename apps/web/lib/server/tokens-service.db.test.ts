/**
 * The dashboard's token service decides itself when minting a token needs a fresh
 * re-authentication, for creation and rotation alike, and never revives an expired token.
 */
import { randomBytes } from 'node:crypto';
import { createSecretBox } from '@zorma/auth';
import { apiTokens, auditAdminEvents } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ErrorCode, parseConfig, type ApiTokenId, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServices, type Services, type UserActor } from './services';

describe.skipIf(!hasTestDatabase())('token service re-authentication (MySQL)', () => {
  let t: TestDatabase;
  let services: Services;
  let actor: UserActor;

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
    const code = (await services.setup.issueCode()) as { ok: true; value: { code: string } };
    const created = await services.setup.createFirstAdmin(
      code.value.code,
      'root',
      'correct horse battery staple 42',
      null,
    );
    if (!created.ok) throw new Error('setup failed');
    actor = {
      kind: 'user',
      userId: created.value.userId,
      username: 'root',
      role: 'admin',
      ip: null,
      requestId: 'tokens',
    };
  });
  afterAll(async () => {
    await t?.[Symbol.asyncDispose]();
  });

  const audited = async (action: string) =>
    (await t.db.select().from(auditAdminEvents).where(eq(auditAdminEvents.action, action))).length;

  it('creating or rotating an uncapped token answers reauth_required without a confirmation', async () => {
    expect(
      await services.tokens.create(actor, { name: 'uncapped', reauthenticated: false }),
    ).toMatchObject({ ok: false, error: { code: ErrorCode.ReauthRequired } });

    const token = await services.tokens.create(actor, { name: 'uncapped', reauthenticated: true });
    if (!token.ok) throw new Error(token.error.message);
    expect(
      await services.tokens.rotate(actor, token.value.id, { reauthenticated: false }),
    ).toMatchObject({ ok: false, error: { code: ErrorCode.ReauthRequired } });
    expect(await audited('token.rotate')).toBe(0);

    const rotated = await services.tokens.rotate(actor, token.value.id, { reauthenticated: true });
    expect(rotated.ok).toBe(true);
    expect(await audited('token.rotate')).toBe(1);
  });

  it('a token capped at write needs no confirmation', async () => {
    const token = await services.tokens.create(actor, {
      name: 'writer',
      maxRisk: 'write',
      reauthenticated: false,
    });
    if (!token.ok) throw new Error(token.error.message);
    expect(
      (await services.tokens.rotate(actor, token.value.id, { reauthenticated: false })).ok,
    ).toBe(true);
  });

  it('an expired token cannot be rotated into a fresh one', async () => {
    const token = await services.tokens.create(actor, {
      name: 'reader',
      maxRisk: 'read',
      reauthenticated: false,
    });
    if (!token.ok) throw new Error(token.error.message);
    await t.db
      .update(apiTokens)
      .set({ expiresAt: new Date(Date.now() - 86_400_000) })
      .where(eq(apiTokens.id, token.value.id as ApiTokenId));
    expect(
      await services.tokens.rotate(actor, token.value.id, { reauthenticated: true }),
    ).toMatchObject({ ok: false, error: { code: ErrorCode.NotFound } });
  });

  it('rotation keeps the expiry, even after the default lifetime was changed', async () => {
    const expiresAt = new Date(Date.now() + 3 * 86_400_000);
    const token = await services.tokens.create(actor, {
      name: 'short-lived',
      maxRisk: 'read',
      expiresAt,
      reauthenticated: false,
    });
    if (!token.ok) throw new Error(token.error.message);
    const rotated = await services.tokens.rotate(actor, token.value.id, {
      reauthenticated: false,
    });
    if (!rotated.ok) throw new Error(rotated.error.message);
    expect(rotated.value.expiresAt).toEqual(expiresAt);
    const [row] = await t.db.select().from(apiTokens).where(eq(apiTokens.id, rotated.value.id));
    expect(row!.expiresAt).toEqual(expiresAt);
    expect(row!.maxRisk).toBe('read');
  });

  it('audits create, rotate and revoke with the token name as label and its id as target', async () => {
    const created = await services.tokens.create(actor, {
      name: ' laptop ',
      maxRisk: 'read',
      reauthenticated: false,
    });
    if (!created.ok) throw new Error(created.error.message);
    const rotated = await services.tokens.rotate(actor, created.value.id, {
      reauthenticated: false,
    });
    if (!rotated.ok) throw new Error(rotated.error.message);
    expect((await services.tokens.revoke(actor, rotated.value.id)).ok).toBe(true);

    const events = await t.db
      .select()
      .from(auditAdminEvents)
      .where(eq(auditAdminEvents.targetType, 'token'));
    const byAction = (action: string, id: string) =>
      events.find((e) => e.action === action && e.targetId === id);
    expect(byAction('token.create', created.value.id)).toMatchObject({ targetLabel: 'laptop' });
    expect(byAction('token.rotate', rotated.value.id)).toMatchObject({ targetLabel: 'laptop' });
    expect(byAction('token.revoke', rotated.value.id)).toMatchObject({
      targetLabel: 'laptop',
      diff: { before: { name: 'laptop', owner: 'root' } },
    });
    // Revoking an unknown or already revoked token writes nothing.
    expect((await services.tokens.revoke(actor, rotated.value.id)).ok).toBe(false);
  });

  describe('service-account tokens', () => {
    let robot: UserId;
    let person: UserId;

    beforeAll(async () => {
      const created = await services.users.createUser(actor, {
        username: 'backup-robot',
        role: 'user',
        kind: 'service',
      });
      const human = await services.users.createUser(actor, {
        username: 'erin',
        role: 'user',
        kind: 'human',
      });
      if (!created.ok || !human.ok) throw new Error('setup failed');
      robot = created.value.user.id;
      person = human.value.user.id;
    });

    it('an administrator creates one after re-authenticating; it is audited and authenticates', async () => {
      expect(
        await services.tokens.createForServiceAccount(actor, robot, {
          name: 'nightly',
          maxRisk: 'read',
          reauthenticated: false,
        }),
      ).toMatchObject({ ok: false, error: { code: ErrorCode.ReauthRequired } });

      const created = await services.tokens.createForServiceAccount(actor, robot, {
        name: 'nightly',
        maxRisk: 'read',
        reauthenticated: true,
      });
      if (!created.ok) throw new Error(created.error.message);
      expect(created.value.expiresAt).toBeInstanceOf(Date);
      const authenticated = await services.authenticator.authenticate(created.value.plaintext, {
        ip: null,
      });
      expect(authenticated.ok && authenticated.principal.userId).toBe(robot);

      const listed = await services.tokens.list(actor, { userId: robot });
      expect(listed.ok && listed.value.map((x) => x.name)).toEqual(['nightly']);
      const [event] = await t.db
        .select()
        .from(auditAdminEvents)
        .where(eq(auditAdminEvents.targetId, created.value.id));
      expect(event).toMatchObject({ action: 'token.create', targetLabel: 'nightly' });
      expect(event!.diff).toMatchObject({ after: { owner: 'backup-robot', ownerKind: 'service' } });

      expect((await services.tokens.revoke(actor, created.value.id)).ok).toBe(true);
      expect(
        (await services.authenticator.authenticate(created.value.plaintext, { ip: null })).ok,
      ).toBe(false);
    });

    it('refuses people, unknown users and non-administrators', async () => {
      expect(
        await services.tokens.createForServiceAccount(actor, person, {
          name: 'x',
          reauthenticated: true,
        }),
      ).toMatchObject({ ok: false, error: { code: ErrorCode.ValidationFailed } });
      expect(
        await services.tokens.createForServiceAccount(
          actor,
          '01890000-0000-7000-8000-000000000000' as UserId,
          {
            name: 'x',
            reauthenticated: true,
          },
        ),
      ).toMatchObject({ ok: false, error: { code: ErrorCode.NotFound } });
      expect(
        await services.tokens.createForServiceAccount({ ...actor, role: 'user' }, robot, {
          name: 'x',
          reauthenticated: true,
        }),
      ).toMatchObject({ ok: false, error: { code: ErrorCode.Forbidden } });
    });

    it('a token without expiry only when the setting allows it, and never for people', async () => {
      const never = {
        name: 'forever',
        maxRisk: 'read' as const,
        expiresAt: null,
        reauthenticated: true,
      };
      expect(await services.tokens.createForServiceAccount(actor, robot, never)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.ValidationFailed },
      });

      expect(
        (
          await services.settings.set(actor, 'token.service_account_no_expiry', true, {
            reauthenticated: true,
          })
        ).ok,
      ).toBe(true);
      try {
        const created = await services.tokens.createForServiceAccount(actor, robot, never);
        if (!created.ok) throw new Error(created.error.message);
        expect(created.value.expiresAt).toBeNull();
        const listed = await services.tokens.list(actor, { userId: robot });
        expect(listed.ok && listed.value.find((x) => x.name === 'forever')?.expiresAt).toBeNull();
        // A rotation keeps "never".
        const rotated = await services.tokens.rotate(
          { ...actor, userId: robot, username: 'backup-robot', role: 'user' },
          created.value.id,
          { reauthenticated: false },
        );
        expect(rotated.ok && rotated.value.expiresAt).toBeNull();

        // A person's own token always expires, whatever the setting.
        expect(
          await services.tokens.create(actor, {
            name: 'mine',
            maxRisk: 'read',
            expiresAt: null,
            reauthenticated: true,
          }),
        ).toMatchObject({ ok: false, error: { code: ErrorCode.ValidationFailed } });
      } finally {
        await services.settings.set(actor, 'token.service_account_no_expiry', false);
      }
    });
  });
});
