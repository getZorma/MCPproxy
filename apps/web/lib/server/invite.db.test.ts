/** Accepting an invite applies the full password policy, including the username rule. */
import { randomBytes } from 'node:crypto';
import { createSecretBox } from '@zorma/auth';
import { users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ErrorCode, parseConfig } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServices, type Services, type UserActor } from './services';

describe.skipIf(!hasTestDatabase())('accepting an invite (MySQL)', () => {
  let t: TestDatabase;
  let services: Services;
  let admin: UserActor;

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
    admin = {
      kind: 'user',
      userId: created.value.userId,
      username: 'root',
      role: 'admin',
      ip: null,
      requestId: 'invite',
    };
  });
  afterAll(async () => {
    await t?.[Symbol.asyncDispose]();
  });

  it('refuses a password that contains the username and keeps the invite usable', async () => {
    const created = await services.users.createUser(admin, {
      username: 'Margarete',
      role: 'user',
      kind: 'human',
    });
    if (!created.ok || !created.value.invite) throw new Error('could not invite');
    const token = created.value.invite.token;

    expect(await services.users.acceptInvite(token, 'margarete-loves-tulips')).toEqual({
      ok: false,
      error: {
        code: ErrorCode.ValidationFailed,
        message: 'The password must not contain the username.',
      },
    });
    const [row] = await t.db.select().from(users).where(eq(users.username, 'Margarete'));
    expect(row!.passwordHash).toBeNull();
    expect((await services.users.acceptInvite(token, 'violet tractor glides home')).ok).toBe(true);
  });
});
