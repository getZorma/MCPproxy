import { createHash } from 'node:crypto';
import {
  apiTokens,
  auditAdminEvents,
  sessions as sessionsTable,
  userInvites,
  userRecoveryCodes,
  userTotp,
  type Database,
} from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type ApiTokenId, type RecoveryCodeId, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemActor } from '../actor.ts';
import { MemoryAuditSink } from '../audit.ts';
import { runAdminCommand } from '../cli/admin.ts';
import {
  FakeHasher,
  FakeSessionRevoker,
  actorFor,
  policyEpoch,
  resetIdentity,
  seedAdmin,
  seedCatalogue,
  seedUser,
} from '../testing.ts';
import { RECOVERY_INVITE_TTL_MS, createUserService } from './service.ts';

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const operator = systemActor('cli-test', 'operator (admin-recover)');

describe.skipIf(!hasTestDatabase())('administrator recovery (MySQL)', () => {
  let t: TestDatabase;
  let db: Database;
  let audit: MemoryAuditSink;
  let sessions: FakeSessionRevoker;
  let clock: Date;
  const make = () =>
    createUserService({ db, audit, hasher: new FakeHasher(), sessions, now: () => clock });

  beforeAll(async () => {
    t = await createTestDatabase();
    db = t.db;
    await seedCatalogue(db);
  });
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(async () => {
    await resetIdentity(db);
    audit = new MemoryAuditSink();
    sessions = new FakeSessionRevoker();
    clock = new Date();
  });

  async function addToken(userId: UserId, publicId: string) {
    const id = newId<ApiTokenId>();
    await db.insert(apiTokens).values({ id, userId, publicId, secretSha256: Buffer.alloc(32) });
    return id;
  }

  async function addRecoveryCode(userId: UserId) {
    await db
      .insert(userRecoveryCodes)
      .values({ id: newId<RecoveryCodeId>(), userId, codeHash: 'sha256:00' });
  }

  it('resets the authenticator, ends sessions, keeps tokens and issues a 30-minute link', async () => {
    const { user } = await seedAdmin(db, 'root');
    await addRecoveryCode(user.id);
    const tokenId = await addToken(user.id, 'r'.repeat(24));
    const epoch = await policyEpoch(db);

    const result = await make().recoverAdmin(operator, 'ROOT');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ userId: user.id, username: 'root', revokedTokens: 0 });
    expect(result.value.invite.expiresAt.getTime() - clock.getTime()).toBe(RECOVERY_INVITE_TTL_MS);

    expect(await db.select().from(userTotp).where(eq(userTotp.userId, user.id))).toEqual([]);
    expect(
      await db.select().from(userRecoveryCodes).where(eq(userRecoveryCodes.userId, user.id)),
    ).toEqual([]);
    expect(sessions.revoked).toEqual([user.id]);
    const [token] = await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId));
    expect(token!.revokedAt).toBeNull();
    expect(await policyEpoch(db)).toBeGreaterThan(epoch);

    const [invite] = await db.select().from(userInvites).where(eq(userInvites.userId, user.id));
    expect(invite!.tokenSha256.equals(sha256(result.value.invite.token))).toBe(true);
    expect(invite!.createdBy).toBeNull();

    expect(audit.adminEvents).toHaveLength(1);
    expect(audit.adminEvents[0]).toMatchObject({
      actor: { kind: 'system', username: 'operator (admin-recover)' },
      action: 'user.admin_recovery',
      targetType: 'user',
      targetId: user.id,
      targetLabel: 'root',
      diff: {
        before: { totpEnrolled: true },
        after: { totpEnrolled: false, sessionsRevoked: true, tokensRevoked: 0 },
      },
    });
    // The link is a credential: it never reaches the audit log.
    expect(JSON.stringify(audit.adminEvents)).not.toContain(result.value.invite.token);
  });

  it('revokes every active token with revokeTokens', async () => {
    const { user } = await seedAdmin(db, 'root');
    const active = await addToken(user.id, 'a'.repeat(24));
    await addToken(user.id, 'b'.repeat(24));
    const result = await make().recoverAdmin(operator, 'root', { revokeTokens: true });
    expect(result.ok && result.value.revokedTokens).toBe(2);
    const [token] = await db.select().from(apiTokens).where(eq(apiTokens.id, active));
    expect(token!.revokedAt).not.toBeNull();
  });

  it('lets the link set a new password once, within 30 minutes', async () => {
    await seedAdmin(db, 'root');
    const svc = make();
    const first = await svc.recoverAdmin(operator, 'root');
    const second = await svc.recoverAdmin(operator, 'root');
    if (!first.ok || !second.ok) throw new Error('recovery failed');

    // A new run replaces the previous link.
    expect((await svc.acceptInvite(first.value.invite.token, 'a long new password')).ok).toBe(
      false,
    );
    clock = new Date(clock.getTime() + RECOVERY_INVITE_TTL_MS - 1000);
    expect((await svc.acceptInvite(second.value.invite.token, 'a long new password')).ok).toBe(
      true,
    );
    expect((await svc.acceptInvite(second.value.invite.token, 'another password')).ok).toBe(false);

    const third = await svc.recoverAdmin(operator, 'root');
    if (!third.ok) throw new Error('recovery failed');
    clock = new Date(clock.getTime() + RECOVERY_INVITE_TTL_MS + 1000);
    expect((await svc.acceptInvite(third.value.invite.token, 'a long new password')).ok).toBe(
      false,
    );
  });

  it('refuses unknown users, non-admins, service and disabled accounts alike, writing nothing', async () => {
    await seedAdmin(db, 'root');
    await seedUser(db, { username: 'bob' });
    await seedUser(db, { username: 'robot', kind: 'service' });
    const disabled = await seedUser(db, { username: 'gone', role: 'admin', status: 'disabled' });
    const epoch = await policyEpoch(db);
    const svc = make();
    const messages = new Set<string>();
    for (const name of ['nobody', 'bob', 'robot', 'gone', '', 'x'.repeat(300)]) {
      const result = await svc.recoverAdmin(operator, name);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('not_found');
        messages.add(result.error.message);
      }
    }
    expect(messages.size).toBe(1);
    expect(audit.adminEvents).toEqual([]);
    expect(sessions.revoked).toEqual([]);
    expect(await db.select().from(userInvites)).toEqual([]);
    expect(await db.select().from(userTotp).where(eq(userTotp.userId, disabled.id))).toHaveLength(
      1,
    );
    expect(await policyEpoch(db)).toBe(epoch);
  });

  it('is only available to the operator (system actor)', async () => {
    const { user, actor } = await seedAdmin(db, 'root');
    const result = await make().recoverAdmin(actor, user.username);
    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const other = await seedUser(db, { username: 'bob' });
    expect((await make().recoverAdmin(actorFor(other), 'root')).ok).toBe(false);
    expect(await db.select().from(userInvites)).toEqual([]);
  });

  describe('admin-recover command', () => {
    function io() {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        io: {
          db,
          publicBaseUrl: 'https://mcp.example.com',
          out: (text: string) => out.push(text),
          err: (text: string) => err.push(text),
        },
      };
    }

    it('prints the link and instructions, and audits with the system actor', async () => {
      const { user } = await seedAdmin(db, 'root');
      await db.insert(sessionsTable).values({
        idSha256: Buffer.alloc(32, 1),
        userId: user.id,
        csrfSecret: Buffer.alloc(32),
        expiresAt: new Date(Date.now() + 60_000),
      });
      const run = io();
      expect(await runAdminCommand(['admin-recover', 'root'], run.io)).toBe(0);
      const text = run.out.join('\n');
      const link = /https:\/\/mcp\.example\.com\/invite\/([A-Za-z0-9_-]{43})/.exec(text);
      expect(link).not.toBeNull();
      expect(text).toMatch(/tokens stay valid/);
      expect(run.err).toEqual([]);
      expect(
        await db.select().from(sessionsTable).where(eq(sessionsTable.userId, user.id)),
      ).toEqual([]);
      const [event] = await db
        .select()
        .from(auditAdminEvents)
        .where(eq(auditAdminEvents.action, 'user.admin_recovery'));
      expect(event).toMatchObject({
        actorUserId: null,
        actorUsername: 'operator (admin-recover)',
        targetLabel: 'root',
      });
      expect(JSON.stringify(event)).not.toContain(link![1]);
    });

    it('refuses a non-admin with exit code 1 and bad arguments with 2', async () => {
      await seedUser(db, { username: 'bob' });
      const run = io();
      expect(await runAdminCommand(['admin-recover', 'bob'], run.io)).toBe(1);
      expect(run.out).toEqual([]);
      expect(run.err.join('\n')).toMatch(/Nothing was changed/);
      expect(await runAdminCommand(['admin-recover'], io().io)).toBe(2);
      expect(await runAdminCommand(['admin-recover', 'a', 'b'], io().io)).toBe(2);
      expect(await runAdminCommand(['admin-recover', 'bob', '--force'], io().io)).toBe(2);
      expect(await runAdminCommand(['something-else'], io().io)).toBe(2);
      expect(await db.select().from(userInvites)).toEqual([]);
    });
  });
});
