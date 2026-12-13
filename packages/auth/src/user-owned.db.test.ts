import { bumpPolicyEpoch, instances, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import type { ApiTokenId, InstanceId, Risk, UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbAuthenticator, createTokenUsageTracker } from './authenticator.ts';
import { DAY } from './clock.ts';
import { createDbPolicyEngine, explainAccess } from './policy-engine.ts';
import type { Principal } from './principal.ts';
import {
  addGrant,
  createGroup,
  createInstance,
  createUser,
  policyEpoch,
  seedConnector,
  setToolOverride,
  testClock,
} from './test-helpers.ts';
import { createToken, listTokens, rotateToken } from './tokens.ts';

const TOOLS: { name: string; risk: Risk }[] = [
  { name: 'guest_list', risk: 'read' },
  { name: 'guest_start', risk: 'write' },
  { name: 'guest_delete', risk: 'destructive' },
];
const READ = TOOLS[0]!;
const WRITE = TOOLS[1]!;
const DESTRUCTIVE = TOOLS[2]!;

// User-owned instances: only the owner has any rights, without grants, under every cap.
describe.skipIf(!hasTestDatabase())('user-owned instances: policy and tokens (MySQL)', () => {
  let t: TestDatabase;
  const clock = testClock();

  beforeAll(async () => {
    t = await createTestDatabase();
    await seedConnector(t.db, TOOLS);
  });
  afterAll(async () => {
    await t?.drop();
  });

  async function principal(userId: UserId, overrides: Partial<Principal> = {}): Promise<Principal> {
    return {
      userId,
      username: 'u',
      role: 'user',
      tokenId: '0190b2c4-0000-7000-8000-000000000000' as ApiTokenId,
      tokenMaxRisk: null,
      tokenInstanceIds: null,
      policyEpoch: await policyEpoch(t.db),
      ...overrides,
    };
  }
  const engine = () => createDbPolicyEngine(t.db, { now: clock.now });
  const bump = () => t.db.transaction((tx) => bumpPolicyEpoch(tx as unknown as typeof t.db));

  describe('policy engine', () => {
    it('gives the owner every tool without a grant', async () => {
      const owner = await createUser(t.db);
      const inst = await createInstance(t.db, { ownerUserId: owner });
      const policy = await engine().forInstance(await principal(owner), inst);
      expect(policy).not.toBeNull();
      for (const tool of TOOLS) {
        expect(policy!.decide(tool)).toEqual({ allowed: true, matchedGrantIds: [] });
      }
    });

    it('gives nobody else a policy: other users, administrators, group members, grant holders', async () => {
      const owner = await createUser(t.db);
      const other = await createUser(t.db);
      const admin = await createUser(t.db, { role: 'admin' });
      const inst = await createInstance(t.db, { ownerUserId: owner });
      // Grant rows written past the service, of every kind, for everybody.
      const group = await createGroup(t.db, `g-${inst}`, [other, admin]);
      for (const userId of [other, admin]) {
        await addGrant(t.db, { instanceId: inst, userId });
        await addGrant(t.db, { instanceId: inst, userId, maxRisk: 'destructive' });
        await addGrant(t.db, { instanceId: inst, userId, toolName: READ.name });
      }
      await addGrant(t.db, { instanceId: inst, groupId: group });
      await addGrant(t.db, { instanceId: inst, groupId: group, maxRisk: 'destructive' });
      await addGrant(t.db, { instanceId: inst, groupId: group, toolName: READ.name });
      await bump();

      const e = engine();
      expect(await e.forInstance(await principal(other), inst)).toBeNull();
      expect(await e.forInstance(await principal(admin, { role: 'admin' }), inst)).toBeNull();
      expect(
        await e.forInstance(await principal(other, { tokenInstanceIds: [inst] }), inst),
      ).toBeNull();
      // The same answer as for an instance that does not exist.
      expect(
        await e.forInstance(
          await principal(other),
          '0190b2c4-0000-7000-8000-00000000dead' as InstanceId,
        ),
      ).toBeNull();
      // The owner is unaffected by those rows and reports no grant ids.
      const policy = await e.forInstance(await principal(owner), inst);
      expect(policy!.decide(DESTRUCTIVE)).toEqual({ allowed: true, matchedGrantIds: [] });
    });

    it('applies every cap to the owner', async () => {
      const owner = await createUser(t.db);
      const inst = await createInstance(t.db, { ownerUserId: owner, maxRisk: 'write' });
      const other = await createInstance(t.db, { ownerUserId: owner });
      await setToolOverride(t.db, inst, READ.name, false);
      const e = engine();

      const full = await e.forInstance(await principal(owner), inst);
      expect(full!.decide(READ)).toMatchObject({ allowed: false, denyReason: 'tool_disabled' });
      expect(full!.decide(WRITE)).toMatchObject({ allowed: true });
      expect(full!.decide(DESTRUCTIVE)).toMatchObject({
        allowed: false,
        denyReason: 'instance_max_risk',
      });

      const readOnly = await e.forInstance(await principal(owner, { tokenMaxRisk: 'read' }), inst);
      expect(readOnly!.decide(WRITE)).toMatchObject({
        allowed: false,
        denyReason: 'token_max_risk',
      });

      // Token allow-list: only the listed own instance is reachable.
      const limited = await principal(owner, { tokenInstanceIds: [other] });
      expect(await e.forInstance(limited, inst)).toBeNull();
      expect(await e.forInstance(limited, other)).not.toBeNull();
    });

    it('hides a disabled or deleted instance from its owner too', async () => {
      const owner = await createUser(t.db);
      const disabled = await createInstance(t.db, { ownerUserId: owner, enabled: false });
      const deleted = await createInstance(t.db, { ownerUserId: owner, deleted: true });
      const e = engine();
      expect(await e.forInstance(await principal(owner), disabled)).toBeNull();
      expect(await e.forInstance(await principal(owner), deleted)).toBeNull();

      // Enabling takes effect with the next epoch.
      await t.db.transaction(async (tx) => {
        await tx.update(instances).set({ enabled: true }).where(eq(instances.id, disabled));
        await bumpPolicyEpoch(tx as unknown as typeof t.db);
      });
      expect(await e.forInstance(await principal(owner), disabled)).not.toBeNull();
    });

    it('does not let the admin role or ownership of one instance leak to another', async () => {
      const alice = await createUser(t.db);
      const bob = await createUser(t.db, { role: 'admin' });
      const alices = await createInstance(t.db, { ownerUserId: alice });
      const bobs = await createInstance(t.db, { ownerUserId: bob });
      const e = engine();
      expect(await e.forInstance(await principal(alice), alices)).not.toBeNull();
      expect(await e.forInstance(await principal(alice), bobs)).toBeNull();
      expect(await e.forInstance(await principal(bob, { role: 'admin' }), bobs)).not.toBeNull();
      expect(await e.forInstance(await principal(bob, { role: 'admin' }), alices)).toBeNull();
    });
  });

  describe('explainAccess', () => {
    it('lists own instances only on request and never for another user', async () => {
      const owner = await createUser(t.db);
      const other = await createUser(t.db);
      const own = await createInstance(t.db, { ownerUserId: owner, maxRisk: 'write' });
      await createInstance(t.db, { ownerUserId: owner, deleted: true });
      const granted = await createInstance(t.db);
      const grant = await addGrant(t.db, { instanceId: granted, userId: owner, maxRisk: 'read' });
      await setToolOverride(t.db, own, READ.name, false);
      // A stray grant on the owned instance, for the other user.
      await addGrant(t.db, { instanceId: own, userId: other });

      // The default (what an administrator sees of this user): grants only.
      const forAdmins = await explainAccess(t.db, owner);
      expect(forAdmins.map((i) => i.instanceId)).toEqual([granted]);
      expect(forAdmins[0]).toMatchObject({ owned: false });
      expect(forAdmins[0]!.grants.map((g) => g.id)).toEqual([grant]);

      const forOwner = await explainAccess(t.db, owner, { includeOwned: true });
      expect(forOwner.map((i) => i.instanceId).sort()).toEqual([granted, own].sort());
      const explained = forOwner.find((i) => i.instanceId === own)!;
      expect(explained).toMatchObject({ owned: true, grants: [], maxRisk: 'write' });
      expect(explained.tools).toEqual([
        {
          name: 'guest_delete',
          title: 'guest_delete',
          risk: 'destructive',
          enabled: true,
          allowed: false,
          denyReason: 'instance_max_risk',
          grantIds: [],
        },
        {
          name: 'guest_list',
          title: 'guest_list',
          risk: 'read',
          enabled: false,
          allowed: false,
          denyReason: 'tool_disabled',
          grantIds: [],
        },
        {
          name: 'guest_start',
          title: 'guest_start',
          risk: 'write',
          enabled: true,
          allowed: true,
          grantIds: [],
        },
      ]);

      // The other user: the stray grant gives nothing and shows nothing, with or without the flag.
      expect(await explainAccess(t.db, other)).toEqual([]);
      expect(await explainAccess(t.db, other, { includeOwned: true })).toEqual([]);
    });
  });

  describe('token allow-lists', () => {
    const mint = { reauthenticated: true, now: clock.now };

    it('accepts the user’s own instances and admin-managed ones, and refuses foreign ones', async () => {
      const alice = await createUser(t.db);
      const bob = await createUser(t.db);
      const admin = await createUser(t.db, { role: 'admin' });
      const alices = await createInstance(t.db, { ownerUserId: alice });
      const bobs = await createInstance(t.db, { ownerUserId: bob });
      const managed = await createInstance(t.db);
      const deletedOwn = await createInstance(t.db, { ownerUserId: alice, deleted: true });

      const ok = await createToken(
        t.db,
        alice,
        { name: 'own and managed', instanceIds: [alices, managed] },
        mint,
      );
      expect(ok.ok).toBe(true);

      for (const [userId, instanceIds] of [
        [alice, [bobs]],
        [alice, [alices, bobs]],
        [alice, [deletedOwn]],
        [admin, [alices]],
        [admin, [managed, bobs]],
      ] as const) {
        const refused = await createToken(t.db, userId, { name: 'foreign', instanceIds }, mint);
        expect(refused).toEqual({ ok: false, error: 'unknown_instance' });
      }
      // Exactly the answer for an id that does not exist.
      const unknown = await createToken(
        t.db,
        alice,
        { name: 'x', instanceIds: ['0190b2c4-0000-7000-8000-00000000dead' as InstanceId] },
        mint,
      );
      expect(unknown).toEqual({ ok: false, error: 'unknown_instance' });
    });

    it('authenticates with the allow-list and reaches only the owner’s instance through it', async () => {
      const alice = await createUser(t.db);
      const alices = await createInstance(t.db, { ownerUserId: alice });
      const second = await createInstance(t.db, { ownerUserId: alice });
      const created = await createToken(
        t.db,
        alice,
        { name: 'one server', instanceIds: [alices], maxRisk: 'read' },
        mint,
      );
      if (!created.ok) throw new Error(created.error);
      const auth = createDbAuthenticator(t.db, {
        now: clock.now,
        usage: createTokenUsageTracker(),
      });
      const result = await auth.authenticate(created.value.plaintext, { ip: null });
      if (!result.ok) throw new Error('token rejected');
      expect(result.principal.tokenInstanceIds).toEqual([alices]);

      const e = engine();
      const policy = await e.forInstance(result.principal, alices);
      expect(policy!.allows(READ)).toBe(true);
      expect(policy!.decide(WRITE)).toMatchObject({ allowed: false, denyReason: 'token_max_risk' });
      expect(await e.forInstance(result.principal, second)).toBeNull();
    });

    it('makes the instance unreachable when the owner is disabled or deleted', async () => {
      const alice = await createUser(t.db);
      const alices = await createInstance(t.db, { ownerUserId: alice });
      const created = await createToken(t.db, alice, { name: 'mine', maxRisk: 'read' }, mint);
      if (!created.ok) throw new Error(created.error);
      const auth = createDbAuthenticator(t.db, {
        now: clock.now,
        usage: createTokenUsageTracker(),
      });
      expect((await auth.authenticate(created.value.plaintext, { ip: null })).ok).toBe(true);

      await t.db.update(users).set({ status: 'disabled' }).where(eq(users.id, alice));
      expect(await auth.authenticate(created.value.plaintext, { ip: null })).toEqual({
        ok: false,
        error: 'invalid_token',
      });

      await t.db.delete(users).where(eq(users.id, alice));
      expect((await auth.authenticate(created.value.plaintext, { ip: null })).ok).toBe(false);
      expect(await t.db.select().from(instances).where(eq(instances.id, alices))).toEqual([]);
    });

    it('keeps own instances through rotation', async () => {
      const alice = await createUser(t.db);
      const alices = await createInstance(t.db, { ownerUserId: alice });
      const managed = await createInstance(t.db);
      const created = await createToken(
        t.db,
        alice,
        { name: 'rotating', instanceIds: [alices, managed], maxRisk: 'write' },
        mint,
      );
      if (!created.ok) throw new Error(created.error);
      const rotated = await rotateToken(t.db, created.value.id, {
        ownerId: alice,
        reauthenticated: false,
        now: clock.now,
      });
      if (!rotated.ok) throw new Error(rotated.error);
      const [token] = await listTokens(t.db, alice, { now: clock.now });
      expect(token!.id).toBe(rotated.value.id);
      expect(token!.instanceIds).toEqual([alices, managed].sort());
    });

    it('does not name a user’s own instances when somebody else lists the tokens', async () => {
      const alice = await createUser(t.db);
      const alices = await createInstance(t.db, { ownerUserId: alice });
      const second = await createInstance(t.db, { ownerUserId: alice });
      const managed = await createInstance(t.db);
      const expiresAt = new Date(clock.current().getTime() + DAY);
      for (const [name, instanceIds] of [
        ['mixed', [alices, managed]],
        ['own only', [alices, second]],
        ['managed only', [managed]],
        ['everything', null],
      ] as const) {
        const created = await createToken(
          t.db,
          alice,
          { name, instanceIds, expiresAt, maxRisk: 'read' },
          mint,
        );
        expect(created.ok).toBe(true);
      }
      const byName = (list: Awaited<ReturnType<typeof listTokens>>) =>
        Object.fromEntries(
          list.map((token) => [
            token.name,
            { instanceIds: token.instanceIds, hidden: token.hiddenInstanceCount },
          ]),
        );

      // The owner sees everything.
      expect(byName(await listTokens(t.db, alice, { now: clock.now }))).toEqual({
        mixed: { instanceIds: [alices, managed].sort(), hidden: undefined },
        'own only': { instanceIds: [alices, second].sort(), hidden: undefined },
        'managed only': { instanceIds: [managed], hidden: undefined },
        everything: { instanceIds: null, hidden: undefined },
      });
      // An administrator sees how many entries are private, not which.
      const forAdmin = await listTokens(t.db, alice, { now: clock.now, hideOwnedInstances: true });
      expect(byName(forAdmin)).toEqual({
        mixed: { instanceIds: [managed], hidden: 1 },
        // Still limited: an empty list, never `null` ("every instance").
        'own only': { instanceIds: [], hidden: 2 },
        'managed only': { instanceIds: [managed], hidden: undefined },
        everything: { instanceIds: null, hidden: undefined },
      });
      const text = JSON.stringify(forAdmin);
      expect(text).not.toContain(alices);
      expect(text).not.toContain(second);
    });
  });
});
