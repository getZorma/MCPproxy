/**
 * The dashboard's token service decides itself when minting a token needs a fresh
 * re-authentication, for creation and rotation alike, and never revives an expired token.
 */
import { randomBytes } from 'node:crypto';
import { createSecretBox } from '@zorma/auth';
import { apiTokens, auditAdminEvents } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ErrorCode, parseConfig, type ApiTokenId } from '@zorma/shared';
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
});
