import { createHash } from 'node:crypto';
import { createFirstAdmin, issueSetupCode } from '@zorma/auth';
import {
  apiTokens,
  grants,
  groupMembers,
  userInvites,
  userTotp,
  users,
  type Database,
} from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import {
  newId,
  USERNAME_RULE_TEXT,
  type ApiTokenId,
  type GrantId,
  type InstanceId,
  type UserId,
} from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemActor } from '../actor.ts';
import { MemoryAuditSink, type AuditSink } from '../audit.ts';
import {
  FailingAuditSink,
  FakeHasher,
  FakeSessionRevoker,
  SlowAuditSink,
  actorFor,
  addMember,
  confirmTotp,
  policyEpoch,
  resetIdentity,
  seedAdmin,
  seedCatalogue,
  seedGroup,
  seedInstance,
  seedUser,
} from '../testing.ts';
import { INVITE_TTL_MS, createUserService } from './service.ts';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

describe.skipIf(!hasTestDatabase())('user service (MySQL)', () => {
  let t: TestDatabase;
  let db: Database;
  let audit: MemoryAuditSink;
  let sessions: FakeSessionRevoker;
  let clock: Date;

  const make = (sink: AuditSink = audit) =>
    createUserService({ db, audit: sink, hasher: new FakeHasher(), sessions, now: () => clock });
  let svc: ReturnType<typeof make>;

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
    svc = make();
  });

  describe('authorization', () => {
    it('refuses non-admin and system actors on every operation', async () => {
      const bob = await seedUser(db, { username: 'bob' });
      const target = await seedUser(db, { username: 'carol' });
      const callers = [actorFor(bob), systemActor('r1')];
      for (const actor of callers) {
        const results = [
          await svc.createUser(actor, { username: 'dave', role: 'user', kind: 'human' }),
          await svc.listUsers(actor),
          await svc.getUser(actor, target.id),
          await svc.updateEmail(actor, target.id, 'x@example.com'),
          await svc.setStatus(actor, target.id, 'disabled'),
          await svc.setRole(actor, target.id, 'admin', true),
          await svc.deleteUser(actor, target.id, true),
          await svc.resetPassword(actor, target.id),
        ];
        for (const r of results) {
          expect(r).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        }
      }
      const [row] = await db.select().from(users).where(eq(users.id, target.id));
      expect(row).toMatchObject({ role: 'user', status: 'active', email: null });
      expect(audit.adminEvents).toHaveLength(0);
    });
  });

  describe('createUser', () => {
    it('creates a human user with a one-time invite that is stored hashed', async () => {
      const { actor } = await seedAdmin(db);
      const before = await policyEpoch(db);
      const res = await svc.createUser(actor, {
        username: 'alice',
        email: 'alice@example.com',
        role: 'user',
        kind: 'human',
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const { user, invite } = res.value;
      expect(user).toMatchObject({
        username: 'alice',
        email: 'alice@example.com',
        role: 'user',
        kind: 'human',
        status: 'active',
        passwordSet: false,
        totpEnrolled: false,
        tokenCount: 0,
        groupNames: [],
      });
      expect(invite).not.toBeNull();
      expect(invite!.expiresAt.getTime()).toBe(clock.getTime() + INVITE_TTL_MS);

      const rows = await db.select().from(userInvites).where(eq(userInvites.userId, user.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.tokenSha256.equals(sha256(invite!.token))).toBe(true);
      expect(rows[0]!.usedAt).toBeNull();
      expect(JSON.stringify(rows)).not.toContain(invite!.token);

      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({
        action: 'user.create',
        targetType: 'user',
        targetId: user.id,
        targetLabel: 'alice',
        diff: { before: null, after: { username: 'alice', role: 'user', kind: 'human' } },
      });
      expect(JSON.stringify(audit.adminEvents)).not.toContain(invite!.token);
      // A new account has no rights yet.
      expect(await policyEpoch(db)).toBe(before);
    });

    it('creates service accounts without an invite', async () => {
      const { actor } = await seedAdmin(db);
      const res = await svc.createUser(actor, {
        username: 'ci-bot',
        role: 'user',
        kind: 'service',
      });
      expect(res).toMatchObject({ ok: true, value: { invite: null, user: { kind: 'service' } } });
      expect(await db.select().from(userInvites)).toHaveLength(0);
    });

    it('rejects service administrators, duplicates and invalid input', async () => {
      const { actor } = await seedAdmin(db);
      await svc.createUser(actor, { username: 'alice', role: 'user', kind: 'human' });
      expect(
        await svc.createUser(actor, { username: 'bot1', role: 'admin', kind: 'service' }),
      ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      // Usernames are case-insensitive.
      expect(
        await svc.createUser(actor, { username: 'ALICE', role: 'user', kind: 'human' }),
      ).toMatchObject({ ok: false, error: { code: 'conflict' } });
      expect(
        await svc.createUser(actor, { username: 'a b', role: 'user', kind: 'human' }),
      ).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', message: USERNAME_RULE_TEXT },
      });
      expect(
        await svc.createUser(actor, {
          username: 'carol',
          email: 'not-an-email',
          role: 'user',
          kind: 'human',
        }),
      ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      expect(await db.select().from(users)).toHaveLength(2); // admin + alice
    });

    it('rolls back when the audit store fails', async () => {
      const { actor } = await seedAdmin(db);
      const failing = make(new FailingAuditSink());
      await expect(
        failing.createUser(actor, { username: 'ghost', role: 'user', kind: 'human' }),
      ).rejects.toThrow('audit store unavailable');
      expect(await db.select().from(users).where(eq(users.username, 'ghost'))).toHaveLength(0);
      expect(await db.select().from(userInvites)).toHaveLength(0);
    });
  });

  describe('acceptInvite', () => {
    async function invited(username = 'alice') {
      const { actor } = await seedAdmin(db);
      const res = await svc.createUser(actor, { username, role: 'user', kind: 'human' });
      if (!res.ok || !res.value.invite) throw new Error('setup failed');
      audit.adminEvents.length = 0;
      return { actor, user: res.value.user, invite: res.value.invite };
    }

    it('sets the password, marks the invite used and ends old sessions', async () => {
      const { user, invite } = await invited();
      const res = await svc.acceptInvite(invite.token, 'correct horse battery', {
        requestId: 'req-x',
        ip: '10.0.0.1',
      });
      expect(res).toEqual({ ok: true, value: { userId: user.id, username: 'alice' } });

      const [row] = await db.select().from(users).where(eq(users.id, user.id));
      expect(row!.passwordHash).toBe('fake$correct horse battery');
      const [inv] = await db.select().from(userInvites).where(eq(userInvites.userId, user.id));
      expect(inv!.usedAt).not.toBeNull();
      expect(sessions.revoked).toEqual([user.id]);
      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({
        action: 'user.invite_accepted',
        actor: { kind: 'user', userId: user.id, requestId: 'req-x', ip: '10.0.0.1' },
      });
      expect(JSON.stringify(audit.adminEvents)).not.toContain('correct horse');

      const dto = await svc.getUser((await seedAdmin(db, 'other-admin')).actor, user.id);
      expect(dto).toMatchObject({ ok: true, value: { passwordSet: true } });
    });

    it('can be used only once', async () => {
      const { invite } = await invited();
      expect((await svc.acceptInvite(invite.token, 'first password')).ok).toBe(true);
      expect(await svc.acceptInvite(invite.token, 'second password')).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    });

    it('refuses unknown, expired and disabled-user invites with the same error', async () => {
      const { actor, user, invite } = await invited();
      const unknown = await svc.acceptInvite('nope', 'long enough password');
      clock = new Date(clock.getTime() + INVITE_TTL_MS + 1);
      const expired = await svc.acceptInvite(invite.token, 'long enough password');
      clock = new Date(clock.getTime() - INVITE_TTL_MS - 1);
      await svc.setStatus(actor, user.id, 'disabled');
      const disabled = await svc.acceptInvite(invite.token, 'long enough password');
      for (const r of [unknown, expired, disabled]) {
        expect(r).toEqual(unknown);
        expect(r).toMatchObject({ ok: false, error: { code: 'not_found' } });
      }
      const [row] = await db.select().from(users).where(eq(users.id, user.id));
      expect(row!.passwordHash).toBeNull();
    });

    it('enforces the password policy without consuming the invite', async () => {
      const { invite } = await invited();
      expect(await svc.acceptInvite(invite.token, 'short')).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', message: 'Password is too short' },
      });
      // The policy sees the invited user's name.
      expect(await svc.acceptInvite(invite.token, 'hello I am Alice, ok')).toMatchObject({
        ok: false,
        error: {
          code: 'validation_failed',
          message: 'The password must not contain the username',
        },
      });
      expect((await svc.acceptInvite(invite.token, 'long enough password')).ok).toBe(true);
    });

    it('lets only one of two concurrent attempts win', async () => {
      const { invite } = await invited();
      const results = await Promise.all([
        svc.acceptInvite(invite.token, 'password one!'),
        svc.acceptInvite(invite.token, 'password two!'),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
    });
  });

  describe('list and get', () => {
    it('returns DTOs with groups, live token count, TOTP state and last login', async () => {
      const { actor } = await seedAdmin(db);
      const alice = await seedUser(db, { username: 'alice' });
      const g1 = await seedGroup(db, 'ops');
      const g2 = await seedGroup(db, 'dev');
      await addMember(db, g1, alice.id);
      await addMember(db, g2, alice.id);
      const base = { userId: alice.id, secretSha256: Buffer.alloc(32) };
      await db.insert(apiTokens).values([
        { ...base, id: newId<ApiTokenId>(), publicId: 'a'.repeat(24) },
        { ...base, id: newId<ApiTokenId>(), publicId: 'b'.repeat(24), revokedAt: new Date() },
        {
          ...base,
          id: newId<ApiTokenId>(),
          publicId: 'c'.repeat(24),
          expiresAt: new Date(Date.now() - 1000),
        },
        {
          ...base,
          id: newId<ApiTokenId>(),
          publicId: 'd'.repeat(24),
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      ]);
      await db.insert(userTotp).values({
        userId: alice.id,
        secretCiphertext: Buffer.from('x'),
        secretKeyId: 'k',
        confirmedAt: new Date(),
      });
      const login = new Date('2026-01-02T03:04:05.000Z');
      await db.update(users).set({ lastLoginAt: login }).where(eq(users.id, alice.id));

      const res = await svc.getUser(actor, alice.id);
      expect(res).toMatchObject({
        ok: true,
        value: {
          username: 'alice',
          groupNames: ['dev', 'ops'],
          tokenCount: 2,
          totpEnrolled: true,
          passwordSet: true,
          lastLoginAt: login,
        },
      });
      expect(JSON.stringify(res)).not.toContain('fake$');
      expect(Object.keys((res as { value: object }).value)).not.toContain('passwordHash');

      const list = await svc.listUsers(actor);
      expect(list.ok && list.value.map((u) => u.username)).toEqual(['alice', 'root']);
    });

    it('reports unfinished TOTP enrolment as not enrolled and unknown ids as not found', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      await db.insert(userTotp).values({
        userId: bob.id,
        secretCiphertext: Buffer.from('x'),
        secretKeyId: 'k',
      });
      expect(await svc.getUser(actor, bob.id)).toMatchObject({
        ok: true,
        value: { totpEnrolled: false },
      });
      expect(await svc.getUser(actor, newId<UserId>())).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
      expect(await svc.getUser(actor, 'not-a-uuid')).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    });
  });

  describe('updateEmail', () => {
    it('changes and clears the email and records the diff', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const before = await policyEpoch(db);
      expect(await svc.updateEmail(actor, bob.id, ' bob@example.com ')).toMatchObject({
        ok: true,
        value: { email: 'bob@example.com' },
      });
      expect(await svc.updateEmail(actor, bob.id, null)).toMatchObject({
        ok: true,
        value: { email: null },
      });
      expect(audit.adminEvents.map((e) => e.action)).toEqual([
        'user.update_email',
        'user.update_email',
      ]);
      expect(audit.adminEvents[0]!.diff).toEqual({
        before: { email: null },
        after: { email: 'bob@example.com' },
      });
      expect(await svc.updateEmail(actor, bob.id, 'nope')).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
      expect(await policyEpoch(db)).toBe(before);
    });
  });

  describe('setStatus', () => {
    it('disables (revoking sessions and bumping the epoch) and re-enables', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const e0 = await policyEpoch(db);

      const res = await svc.setStatus(actor, bob.id, 'disabled');
      expect(res).toMatchObject({ ok: true, value: { status: 'disabled' } });
      expect(sessions.revoked).toEqual([bob.id]);
      expect(await policyEpoch(db)).toBe(e0 + 1);

      await svc.setStatus(actor, bob.id, 'active');
      expect(sessions.revoked).toEqual([bob.id]); // enabling revokes nothing
      expect(await policyEpoch(db)).toBe(e0 + 2);

      expect(audit.adminEvents.map((e) => e.action)).toEqual(['user.disable', 'user.enable']);
      expect(audit.adminEvents[0]!.diff).toEqual({
        before: { status: 'active' },
        after: { status: 'disabled' },
      });
    });

    it('is a no-op without audit or epoch change when nothing changes', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const e0 = await policyEpoch(db);
      expect((await svc.setStatus(actor, bob.id, 'active')).ok).toBe(true);
      expect(await policyEpoch(db)).toBe(e0);
      expect(audit.adminEvents).toHaveLength(0);
    });

    it('rolls back status, session revocation and epoch when the audit store fails', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const e0 = await policyEpoch(db);
      await expect(
        make(new FailingAuditSink()).setStatus(actor, bob.id, 'disabled'),
      ).rejects.toThrow();
      const [row] = await db.select().from(users).where(eq(users.id, bob.id));
      expect(row!.status).toBe('active');
      expect(await policyEpoch(db)).toBe(e0);
    });
  });

  describe('setRole', () => {
    it('requires re-authentication', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const e0 = await policyEpoch(db);
      expect(await svc.setRole(actor, bob.id, 'admin', false)).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
      const [row] = await db.select().from(users).where(eq(users.id, bob.id));
      expect(row!.role).toBe('user');
      expect(await policyEpoch(db)).toBe(e0);
    });

    it('promotes and demotes, bumping the epoch and ending the demoted admin sessions', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const e0 = await policyEpoch(db);
      expect(await svc.setRole(actor, bob.id, 'admin', true)).toMatchObject({
        ok: true,
        value: { role: 'admin' },
      });
      expect(sessions.revoked).toEqual([]);
      expect(await svc.setRole(actor, bob.id, 'user', true)).toMatchObject({
        ok: true,
        value: { role: 'user' },
      });
      expect(sessions.revoked).toEqual([bob.id]);
      expect(await policyEpoch(db)).toBe(e0 + 2);
      expect(audit.adminEvents.map((e) => e.action)).toEqual(['user.set_role', 'user.set_role']);
      expect(audit.adminEvents[0]!.diff).toEqual({
        before: { role: 'user' },
        after: { role: 'admin' },
      });
    });

    it('does not make a service account an administrator', async () => {
      const { actor } = await seedAdmin(db);
      const bot = await seedUser(db, { username: 'bot', kind: 'service' });
      expect(await svc.setRole(actor, bot.id, 'admin', true)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    });
  });

  describe('last-admin guard', () => {
    it('refuses to demote, disable or delete the only active admin', async () => {
      const { user, actor } = await seedAdmin(db);
      const e0 = await policyEpoch(db);
      const expected = {
        ok: false,
        error: { code: 'conflict', details: { reason: 'last_admin' } },
      };
      expect(await svc.setRole(actor, user.id, 'user', true)).toMatchObject(expected);
      expect(await svc.setStatus(actor, user.id, 'disabled', true)).toMatchObject(expected);
      expect(await svc.deleteUser(actor, user.id, true)).toMatchObject(expected);
      const [row] = await db.select().from(users).where(eq(users.id, user.id));
      expect(row).toMatchObject({ role: 'admin', status: 'active' });
      expect(await policyEpoch(db)).toBe(e0);
      expect(audit.adminEvents).toHaveLength(0);
    });

    it('does not count disabled admins', async () => {
      const { user, actor } = await seedAdmin(db);
      await seedUser(db, { username: 'old-admin', role: 'admin', status: 'disabled' });
      expect(await svc.setRole(actor, user.id, 'user', true)).toMatchObject({ ok: false });
    });

    it('allows the same operations while another active admin remains', async () => {
      const { user, actor } = await seedAdmin(db);
      const second = await seedUser(db, { username: 'second', role: 'admin' });
      expect((await svc.setRole(actor, second.id, 'user', true)).ok).toBe(true);
      expect((await svc.setRole(actor, second.id, 'admin', true)).ok).toBe(true);
      expect((await svc.setStatus(actor, second.id, 'disabled', true)).ok).toBe(true);
      expect((await svc.setStatus(actor, second.id, 'active', true)).ok).toBe(true);
      expect((await svc.deleteUser(actor, second.id, true)).ok).toBe(true);
      // Now only one remains again.
      expect(await svc.setStatus(actor, user.id, 'disabled', true)).toMatchObject({ ok: false });
    });

    it('allows deleting or demoting a disabled admin', async () => {
      const { actor } = await seedAdmin(db);
      const old = await seedUser(db, { username: 'old', role: 'admin', status: 'disabled' });
      expect((await svc.setRole(actor, old.id, 'user', true)).ok).toBe(true);
      const old2 = await seedUser(db, { username: 'old2', role: 'admin', status: 'disabled' });
      expect((await svc.deleteUser(actor, old2.id, true)).ok).toBe(true);
    });

    it('does not count admins who cannot sign in (no password, no confirmed TOTP)', async () => {
      const { user, actor } = await seedAdmin(db);
      // Invited (no password yet), never finished TOTP enrolment, and enrolment not confirmed.
      await seedUser(db, { username: 'invited-admin', role: 'admin', password: false });
      await seedUser(db, { username: 'no-totp-admin', role: 'admin', totp: false });
      const pending = await seedUser(db, { username: 'pending-totp', role: 'admin', totp: false });
      await db.insert(userTotp).values({
        userId: pending.id,
        secretCiphertext: Buffer.from('x'),
        secretKeyId: 'k',
      });
      const expected = { ok: false, error: { details: { reason: 'last_admin' } } };
      expect(await svc.setRole(actor, user.id, 'user', true)).toMatchObject(expected);
      expect(await svc.setStatus(actor, user.id, 'disabled', true)).toMatchObject(expected);
      expect(await svc.deleteUser(actor, user.id, true)).toMatchObject(expected);

      // Once one of them can sign in, the guard lets go.
      await confirmTotp(
        db,
        (await seedUser(db, { username: 'real', role: 'admin', totp: false })).id,
      );
      expect((await svc.setRole(actor, user.id, 'user', true)).ok).toBe(true);
    });

    it('does not let the only admin remove themselves when they cannot sign in either', async () => {
      // The only admin has a session but no confirmed authenticator (e.g. right after a reset).
      const user = await seedUser(db, { username: 'lone', role: 'admin', totp: false });
      const actor = actorFor(user);
      const expected = {
        ok: false,
        error: {
          code: 'conflict',
          message: 'No other administrator can sign in, so this administrator cannot be removed',
          details: { reason: 'last_admin' },
        },
      };
      expect(await svc.setRole(actor, user.id, 'user', true)).toMatchObject(expected);
      expect(await svc.setStatus(actor, user.id, 'disabled', true)).toMatchObject(expected);
      expect(await svc.deleteUser(actor, user.id, true)).toMatchObject(expected);
      const [row] = await db.select().from(users).where(eq(users.id, user.id));
      expect(row).toMatchObject({ role: 'admin', status: 'active' });
      expect(audit.adminEvents).toHaveLength(0);
    });

    it('keeps the remaining admins when none of them can sign in', async () => {
      const actor = actorFor(await seedUser(db, { username: 'lone', role: 'admin', totp: false }));
      const invited = await seedUser(db, { username: 'invited', role: 'admin', password: false });
      const expected = { ok: false, error: { details: { reason: 'last_admin' } } };
      expect(await svc.setRole(actor, invited.id, 'user', true)).toMatchObject(expected);
      expect(await svc.setStatus(actor, invited.id, 'disabled', true)).toMatchObject(expected);
      expect(await svc.deleteUser(actor, invited.id, true)).toMatchObject(expected);
    });

    it('lets an admin who can sign in remove admins who cannot', async () => {
      const { actor } = await seedAdmin(db);
      const invited = await seedUser(db, { username: 'invited', role: 'admin', password: false });
      const noTotp = await seedUser(db, { username: 'no-totp', role: 'admin', totp: false });
      expect((await svc.setRole(actor, invited.id, 'user', true)).ok).toBe(true);
      expect((await svc.setStatus(actor, noTotp.id, 'disabled', true)).ok).toBe(true);
      expect((await svc.deleteUser(actor, noTotp.id, true)).ok).toBe(true);
    });

    it('lets the bootstrap admin work normally and protects it until a second admin can sign in', async () => {
      const setup = await issueSetupCode(db);
      if (!setup.ok) throw new Error(setup.error);
      const created = await createFirstAdmin(db, setup.value.code, 'founder', 'amber-falcon-rises');
      if (!created.ok) throw new Error(created.error.kind);
      const founder = { id: created.value.userId, username: 'founder', role: 'admin' as const };
      // The first sign-in forces TOTP enrolment.
      await confirmTotp(db, founder.id);
      const actor = actorFor(founder);

      const second = await svc.createUser(
        actor,
        { username: 'second', role: 'admin', kind: 'human' },
        true,
      );
      if (!second.ok) throw new Error(second.error.message);
      const secondId = second.value.user.id;
      // Managing the not-yet-usable admin is not blocked by the guard.
      expect((await svc.setStatus(actor, secondId, 'disabled', true)).ok).toBe(true);
      expect((await svc.setStatus(actor, secondId, 'active', true)).ok).toBe(true);
      const invite = await svc.resetPassword(actor, secondId, true);
      if (!invite.ok) throw new Error(invite.error.message);
      // But the founder cannot give up admin rights while the invited admin cannot sign in.
      expect(await svc.setRole(actor, founder.id, 'user', true)).toMatchObject({
        ok: false,
        error: { details: { reason: 'last_admin' } },
      });

      expect((await svc.acceptInvite(invite.value.token, 'a-long-password')).ok).toBe(true);
      expect(await svc.setRole(actor, founder.id, 'user', true)).toMatchObject({ ok: false });
      await confirmTotp(db, secondId);
      expect((await svc.setRole(actor, founder.id, 'user', true)).ok).toBe(true);
    });

    const operations = {
      demote: (s: ReturnType<typeof make>, a: ReturnType<typeof actorFor>, id: UserId) =>
        s.setRole(a, id, 'user', true),
      disable: (s: ReturnType<typeof make>, a: ReturnType<typeof actorFor>, id: UserId) =>
        s.setStatus(a, id, 'disabled', true),
      delete: (s: ReturnType<typeof make>, a: ReturnType<typeof actorFor>, id: UserId) =>
        s.deleteUser(a, id, true),
    };

    for (const [nameA, opA] of Object.entries(operations)) {
      for (const [nameB, opB] of Object.entries(operations)) {
        it(`keeps one admin when two admins concurrently ${nameA} each other and ${nameB}`, async () => {
          // Two admins; each transaction removes the other one. Without the lock both would pass
          // the guard and the system would be left without an administrator.
          const slow = new SlowAuditSink(250);
          const concurrent = make(slow);
          const a = await seedUser(db, { username: 'admin-a', role: 'admin' });
          const b = await seedUser(db, { username: 'admin-b', role: 'admin' });

          const [ra, rb] = await Promise.all([
            opA(concurrent, actorFor(a), b.id),
            opB(concurrent, actorFor(b), a.id),
          ]);

          expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
          const loser = ra.ok ? rb : ra;
          expect(loser).toMatchObject({ ok: false, error: { details: { reason: 'last_admin' } } });
          const rows = await db.select().from(users);
          expect(rows.filter((r) => r.role === 'admin' && r.status === 'active')).toHaveLength(1);
          expect(slow.adminEvents).toHaveLength(1);
        });
      }
    }
  });

  describe('re-authentication for administrator accounts', () => {
    it('is required to create an administrator', async () => {
      const { actor } = await seedAdmin(db);
      const input = { username: 'new-admin', role: 'admin', kind: 'human' } as const;
      expect(await svc.createUser(actor, input)).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
      expect(await db.select().from(users).where(eq(users.username, 'new-admin'))).toHaveLength(0);
      expect(await svc.createUser(actor, input, true)).toMatchObject({
        ok: true,
        value: { user: { role: 'admin' } },
      });
      // Ordinary users still need none.
      expect(
        (await svc.createUser(actor, { username: 'plain', role: 'user', kind: 'human' })).ok,
      ).toBe(true);
    });

    it('is required to disable or re-enable an administrator', async () => {
      const { actor } = await seedAdmin(db);
      const other = await seedUser(db, { username: 'other-admin', role: 'admin' });
      expect(await svc.setStatus(actor, other.id, 'disabled')).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
      const [row] = await db.select().from(users).where(eq(users.id, other.id));
      expect(row?.status).toBe('active');
      expect(sessions.revoked).toHaveLength(0);
      expect((await svc.setStatus(actor, other.id, 'disabled', true)).ok).toBe(true);
      expect(await svc.setStatus(actor, other.id, 'active')).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
      expect((await svc.setStatus(actor, other.id, 'active', true)).ok).toBe(true);
      // Ordinary users still need none.
      const bob = await seedUser(db, { username: 'bob' });
      expect((await svc.setStatus(actor, bob.id, 'disabled')).ok).toBe(true);
    });

    it("is required to reset an administrator's password", async () => {
      const { actor } = await seedAdmin(db);
      const other = await seedUser(db, { username: 'other-admin', role: 'admin' });
      expect(await svc.resetPassword(actor, other.id)).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
      expect(
        await db.select().from(userInvites).where(eq(userInvites.userId, other.id)),
      ).toHaveLength(0);
      expect((await svc.resetPassword(actor, other.id, true)).ok).toBe(true);
      const bob = await seedUser(db, { username: 'bob' });
      expect((await svc.resetPassword(actor, bob.id)).ok).toBe(true);
    });
  });

  describe('deleteUser', () => {
    it('requires re-authentication', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      expect(await svc.deleteUser(actor, bob.id, false)).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
      expect(await db.select().from(users).where(eq(users.id, bob.id))).toHaveLength(1);
    });

    it('deletes the grants explicitly, then the user, and keeps the audit trail', async () => {
      const { actor, user: admin } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const carol = await seedUser(db, { username: 'carol' });
      const group = await seedGroup(db, 'ops');
      await addMember(db, group, bob.id);
      const i1 = await seedInstance(db, 'pve-one');
      const i2 = await seedInstance(db, 'pve-two');
      const grant = (instanceId: InstanceId, userId: UserId, createdBy: UserId | null = null) => ({
        id: newId<GrantId>(),
        instanceId,
        userId,
        createdBy,
      });
      await db
        .insert(grants)
        .values([
          grant(i1, bob.id),
          { ...grant(i2, bob.id), maxRisk: 'read' as const },
          { ...grant(i1, carol.id, bob.id), maxRisk: 'write' as const },
        ]);
      const e0 = await policyEpoch(db);

      const res = await svc.deleteUser(actor, bob.id, true);
      expect(res).toEqual({ ok: true, value: { deletedGrants: 2 } });
      expect(await db.select().from(users).where(eq(users.id, bob.id))).toHaveLength(0);
      expect(
        await db.select().from(groupMembers).where(eq(groupMembers.userId, bob.id)),
      ).toHaveLength(0);
      const left = await db.select().from(grants);
      expect(left).toHaveLength(1);
      expect(left[0]).toMatchObject({ userId: carol.id, createdBy: null });
      expect(await policyEpoch(db)).toBe(e0 + 1);

      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({
        action: 'user.delete',
        targetId: bob.id,
        targetLabel: 'bob',
        actor: { userId: admin.id },
        diff: { before: { username: 'bob', deletedGrants: 2 }, after: null },
      });
      expect(await svc.deleteUser(actor, bob.id, true)).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    });
  });

  describe('resetPassword', () => {
    it('issues a new invite that replaces the old one', async () => {
      const { actor } = await seedAdmin(db);
      const created = await svc.createUser(actor, {
        username: 'alice',
        role: 'user',
        kind: 'human',
      });
      if (!created.ok) throw new Error('setup failed');
      const first = created.value.invite!;
      const res = await svc.resetPassword(actor, created.value.user.id);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.token).not.toBe(first.token);
      expect(await svc.acceptInvite(first.token, 'long enough password')).toMatchObject({
        ok: false,
      });
      expect((await svc.acceptInvite(res.value.token, 'long enough password')).ok).toBe(true);
      expect(audit.adminEvents.map((e) => e.action)).toContain('user.password_reset');
      expect(JSON.stringify(audit.adminEvents)).not.toContain(res.value.token);
    });

    it('refuses service and disabled accounts', async () => {
      const { actor } = await seedAdmin(db);
      const bot = await seedUser(db, { username: 'bot', kind: 'service' });
      const off = await seedUser(db, { username: 'off', status: 'disabled' });
      expect(await svc.resetPassword(actor, bot.id)).toMatchObject({ ok: false });
      expect(await svc.resetPassword(actor, off.id)).toMatchObject({ ok: false });
    });
  });
});
