import { apiTokens, instances, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import type { ApiTokenId, InstanceId, UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbAuthenticator, createTokenUsageTracker } from './authenticator.ts';
import { DAY, MINUTE } from './clock.ts';
import { formatToken, parseToken } from './token-format.ts';
import {
  createInstance,
  createUser,
  policyEpoch,
  seedConnector,
  testClock,
} from './test-helpers.ts';
import {
  createToken,
  listTokens,
  resolveTokenExpiry,
  revokeAllTokensForUser,
  revokeToken,
  rotateToken,
} from './tokens.ts';

describe('resolveTokenExpiry', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const settings = { defaultLifetimeDays: 90, maxLifetimeDays: 365 };
  it('defaults to 90 days and caps at 365 days', () => {
    expect(resolveTokenExpiry(undefined, settings, now)).toEqual({
      ok: true,
      value: new Date(now.getTime() + 90 * DAY),
    });
    expect(resolveTokenExpiry(new Date(now.getTime() + 365 * DAY), settings, now).ok).toBe(true);
    expect(resolveTokenExpiry(new Date(now.getTime() + 366 * DAY), settings, now)).toEqual({
      ok: false,
      error: 'expiry_too_far',
    });
    expect(resolveTokenExpiry(now, settings, now)).toEqual({ ok: false, error: 'expiry_in_past' });
    expect(resolveTokenExpiry(new Date(NaN), settings, now).ok).toBe(false);
    expect(
      resolveTokenExpiry(undefined, { defaultLifetimeDays: 90, maxLifetimeDays: 30 }, now),
    ).toEqual({ ok: true, value: new Date(now.getTime() + 30 * DAY) });
  });
});

describe.skipIf(!hasTestDatabase())('tokens and authenticator (MySQL)', () => {
  let t: TestDatabase;
  const clock = testClock();
  let alice: UserId;
  let instA: InstanceId;
  let instB: InstanceId;

  beforeAll(async () => {
    t = await createTestDatabase();
    await seedConnector(t.db);
    alice = await createUser(t.db, { username: 'alice' });
    instA = await createInstance(t.db);
    instB = await createInstance(t.db);
  });

  afterAll(async () => {
    await t?.drop();
  });

  const auth = (usage = createTokenUsageTracker()) =>
    createDbAuthenticator(t.db, { now: clock.now, usage });

  it('creates a token, stores only the hash and authenticates it', async () => {
    const created = await createToken(
      t.db,
      alice,
      { name: ' laptop ', maxRisk: 'write', instanceIds: [instB, instA, instA] },
      { now: clock.now, reauthenticated: true },
    );
    if (!created.ok) throw new Error(created.error);
    const { plaintext, id } = created.value;
    const parsed = parseToken(plaintext)!;

    const [row] = await t.db.select().from(apiTokens).where(eq(apiTokens.id, id));
    expect(row!.publicId).toBe(parsed.publicId);
    expect(row!.secretSha256).toHaveLength(32);
    expect(JSON.stringify(row)).not.toContain(parsed.secret);
    expect(row!.expiresAt).toEqual(new Date(clock.current().getTime() + 90 * DAY));

    const result = await auth().authenticate(plaintext, { ip: '192.0.2.1' });
    expect(result).toEqual({
      ok: true,
      principal: {
        userId: alice,
        username: 'alice',
        role: 'user',
        tokenId: id,
        tokenMaxRisk: 'write',
        tokenInstanceIds: [instA, instB].sort(),
        policyEpoch: await policyEpoch(t.db),
      },
    });
  });

  it('validates creation input', async () => {
    const opts = { now: clock.now, reauthenticated: true };
    expect(await createToken(t.db, alice, { name: '  ' }, opts)).toEqual({
      ok: false,
      error: 'invalid_name',
    });
    expect(await createToken(t.db, alice, { name: 'x', instanceIds: [] }, opts)).toEqual({
      ok: false,
      error: 'empty_instance_list',
    });
    const deleted = await createInstance(t.db, { deleted: true });
    expect(await createToken(t.db, alice, { name: 'x', instanceIds: [deleted] }, opts)).toEqual({
      ok: false,
      error: 'unknown_instance',
    });
    expect(
      await createToken(
        t.db,
        alice,
        { name: 'x', expiresAt: new Date(clock.current().getTime() + 400 * DAY) },
        opts,
      ),
    ).toEqual({ ok: false, error: 'expiry_too_far' });
  });

  it('returns invalid_token for every failure', async () => {
    const bob = await createUser(t.db, { username: 'bob' });
    const ok = await createToken(
      t.db,
      bob,
      { name: 'a' },
      { now: clock.now, reauthenticated: true },
    );
    if (!ok.ok) throw new Error(ok.error);
    const { publicId, secret } = parseToken(ok.value.plaintext)!;
    const flipped = (secret[0] === 'A' ? 'B' : 'A') + secret.slice(1);
    const a = auth();
    const fail = { ok: false, error: 'invalid_token' };

    expect(await a.authenticate('', { ip: null })).toEqual(fail);
    expect(await a.authenticate('garbage', { ip: null })).toEqual(fail);
    expect(await a.authenticate(formatToken(publicId, flipped), { ip: null })).toEqual(fail);
    expect(await a.authenticate(formatToken('x'.repeat(24), secret), { ip: null })).toEqual(fail);
    expect((await a.authenticate(ok.value.plaintext, { ip: null })).ok).toBe(true);

    // Unlimited token (no allow-list, no cap).
    const p = await a.authenticate(ok.value.plaintext, { ip: null });
    expect(p.ok && p.principal.tokenInstanceIds).toBeNull();
    expect(p.ok && p.principal.tokenMaxRisk).toBeNull();

    // Disabled user
    await t.db.update(users).set({ status: 'disabled' }).where(eq(users.id, bob));
    expect(await a.authenticate(ok.value.plaintext, { ip: null })).toEqual(fail);
    await t.db.update(users).set({ status: 'active' }).where(eq(users.id, bob));
    expect((await a.authenticate(ok.value.plaintext, { ip: null })).ok).toBe(true);

    // Expired
    const expiring = await createToken(
      t.db,
      bob,
      { name: 'b', expiresAt: new Date(clock.current().getTime() + MINUTE) },
      { now: clock.now, reauthenticated: true },
    );
    if (!expiring.ok) throw new Error(expiring.error);
    expect((await a.authenticate(expiring.value.plaintext, { ip: null })).ok).toBe(true);
    const later = createDbAuthenticator(t.db, {
      now: () => new Date(clock.current().getTime() + MINUTE),
      usage: createTokenUsageTracker(),
    });
    expect(await later.authenticate(expiring.value.plaintext, { ip: null })).toEqual(fail);

    // Revoked
    const before = await policyEpoch(t.db);
    expect(await revokeToken(t.db, ok.value.id, { now: clock.now })).toBe(true);
    expect(await policyEpoch(t.db)).toBe(before + 1);
    expect(await a.authenticate(ok.value.plaintext, { ip: null })).toEqual(fail);
    expect(await revokeToken(t.db, ok.value.id, { now: clock.now })).toBe(false);
  });

  it('only lets the owner revoke with ownerId', async () => {
    const carol = await createUser(t.db);
    const created = await createToken(
      t.db,
      carol,
      { name: 'c' },
      { now: clock.now, reauthenticated: true },
    );
    if (!created.ok) throw new Error(created.error);
    expect(await revokeToken(t.db, created.value.id, { ownerId: alice })).toBe(false);
    expect(await revokeToken(t.db, created.value.id, { ownerId: carol })).toBe(true);
  });

  it('lists tokens with status and allow-list, hiding revoked ones by default', async () => {
    const dave = await createUser(t.db);
    const a = await createToken(
      t.db,
      dave,
      { name: 'a', instanceIds: [instA] },
      { now: clock.now, reauthenticated: true },
    );
    const b = await createToken(
      t.db,
      dave,
      { name: 'b' },
      { now: clock.now, reauthenticated: true },
    );
    if (!a.ok || !b.ok) throw new Error('create failed');
    await revokeToken(t.db, b.value.id);

    const active = await listTokens(t.db, dave, { now: clock.now });
    expect(active.map((x) => [x.name, x.status, x.instanceIds])).toEqual([
      ['a', 'active', [instA]],
    ]);
    expect(active[0]).not.toHaveProperty('secretSha256');
    const all = await listTokens(t.db, dave, { includeRevoked: true, now: clock.now });
    expect(all.map((x) => [x.name, x.status, x.instanceIds])).toEqual([
      ['a', 'active', [instA]],
      ['b', 'revoked', null],
    ]);
    const future = await listTokens(t.db, dave, {
      now: () => new Date(clock.current().getTime() + 91 * DAY),
    });
    expect(future[0]!.status).toBe('expired');
  });

  it('rotates a token, keeping its settings and revoking the old one', async () => {
    const erin = await createUser(t.db);
    const old = await createToken(
      t.db,
      erin,
      { name: 'ci', maxRisk: 'read', instanceIds: [instA] },
      { now: clock.now, reauthenticated: true },
    );
    if (!old.ok) throw new Error(old.error);
    const before = await policyEpoch(t.db);
    const rotated = await rotateToken(t.db, old.value.id, {
      ownerId: erin,
      now: clock.now,
      reauthenticated: true,
    });
    if (!rotated.ok) throw new Error(rotated.error);
    expect(rotated.value.plaintext).not.toBe(old.value.plaintext);
    expect(await policyEpoch(t.db)).toBe(before + 1);

    const a = auth();
    expect((await a.authenticate(old.value.plaintext, { ip: null })).ok).toBe(false);
    const r = await a.authenticate(rotated.value.plaintext, { ip: null });
    expect(r.ok && r.principal.tokenMaxRisk).toBe('read');
    expect(r.ok && r.principal.tokenInstanceIds).toEqual([instA]);
    const listed = await listTokens(t.db, erin);
    expect(listed.map((x) => x.name)).toEqual(['ci']);

    expect(
      await rotateToken(t.db, old.value.id, { now: clock.now, reauthenticated: true }),
    ).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(
      await rotateToken(t.db, rotated.value.id, {
        ownerId: alice,
        now: clock.now,
        reauthenticated: true,
      }),
    ).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('rotating a token that can use destructive tools needs a fresh re-authentication', async () => {
    const ivan = await createUser(t.db);
    const uncapped = await createToken(
      t.db,
      ivan,
      { name: 'all' },
      { now: clock.now, reauthenticated: true },
    );
    const destructive = await createToken(
      t.db,
      ivan,
      { name: 'd', maxRisk: 'destructive' },
      { now: clock.now, reauthenticated: true },
    );
    const capped = await createToken(
      t.db,
      ivan,
      { name: 'w', maxRisk: 'write' },
      { now: clock.now, reauthenticated: true },
    );
    if (!uncapped.ok || !destructive.ok || !capped.ok) throw new Error('setup');
    for (const token of [uncapped, destructive]) {
      expect(
        await rotateToken(t.db, token.value.id, {
          ownerId: ivan,
          now: clock.now,
          reauthenticated: false,
        }),
      ).toEqual({ ok: false, error: 'reauth_required' });
      // Nothing changed: the old token still works.
      expect((await auth().authenticate(token.value.plaintext, { ip: null })).ok).toBe(true);
    }
    expect(
      (
        await rotateToken(t.db, capped.value.id, {
          ownerId: ivan,
          now: clock.now,
          reauthenticated: false,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await rotateToken(t.db, uncapped.value.id, {
          ownerId: ivan,
          now: clock.now,
          reauthenticated: true,
        })
      ).ok,
    ).toBe(true);
    // Creating one needs it too.
    expect(
      await createToken(t.db, ivan, { name: 'x' }, { now: clock.now, reauthenticated: false }),
    ).toEqual({ ok: false, error: 'reauth_required' });
    expect(
      (
        await createToken(
          t.db,
          ivan,
          { name: 'r', maxRisk: 'read' },
          { now: clock.now, reauthenticated: false },
        )
      ).ok,
    ).toBe(true);
  });

  it('keeps the original expiry when rotating, whatever the lifetime settings say', async () => {
    const kim = await createUser(t.db);
    const expiresAt = new Date(clock.current().getTime() + 10 * DAY);
    const old = await createToken(
      t.db,
      kim,
      { name: 'short', maxRisk: 'read', expiresAt },
      { now: clock.now, reauthenticated: true },
    );
    if (!old.ok) throw new Error(old.error);
    // Days later, under settings whose default lifetime would be much longer.
    const later = () => new Date(clock.current().getTime() + 5 * DAY);
    const rotated = await rotateToken(t.db, old.value.id, {
      ownerId: kim,
      now: later,
      reauthenticated: false,
    });
    if (!rotated.ok) throw new Error(rotated.error);
    expect(rotated.value.expiresAt).toEqual(expiresAt);
    const listed = await listTokens(t.db, kim, { now: later });
    expect(listed).toMatchObject([{ id: rotated.value.id, expiresAt, maxRisk: 'read' }]);

    // A second rotation keeps it too, and the token still expires on the original date.
    const again = await rotateToken(t.db, rotated.value.id, {
      ownerId: kim,
      now: later,
      reauthenticated: false,
    });
    expect(again.ok && again.value.expiresAt).toEqual(expiresAt);
    if (!again.ok) return;
    const afterExpiry = createDbAuthenticator(t.db, {
      now: () => new Date(expiresAt.getTime() + MINUTE),
      usage: createTokenUsageTracker(),
    });
    expect((await afterExpiry.authenticate(again.value.plaintext, { ip: null })).ok).toBe(false);
  });

  it('refuses to rotate an expired token instead of reviving it', async () => {
    const judy = await createUser(t.db);
    const old = await createToken(
      t.db,
      judy,
      { name: 'old', maxRisk: 'read', expiresAt: new Date(clock.current().getTime() + DAY) },
      { now: clock.now, reauthenticated: true },
    );
    if (!old.ok) throw new Error(old.error);
    const later = () => new Date(clock.current().getTime() + 400 * DAY);
    expect(
      await rotateToken(t.db, old.value.id, { ownerId: judy, now: later, reauthenticated: true }),
    ).toEqual({ ok: false, error: 'not_found' });
    expect(await listTokens(t.db, judy, { now: later })).toMatchObject([{ status: 'expired' }]);
  });

  it('refuses to rotate a token whose allow-listed instances are all deleted', async () => {
    const frank = await createUser(t.db);
    const doomed = await createInstance(t.db);
    const tok = await createToken(
      t.db,
      frank,
      { name: 'x', instanceIds: [doomed] },
      { now: clock.now, reauthenticated: true },
    );
    if (!tok.ok) throw new Error(tok.error);
    await t.db
      .update(instances)
      .set({ deletedAt: clock.current(), secretsCiphertext: null, secretsKeyId: null })
      .where(eq(instances.id, doomed));
    expect(
      await rotateToken(t.db, tok.value.id, { now: clock.now, reauthenticated: true }),
    ).toEqual({
      ok: false,
      error: 'no_instances_left',
    });
  });

  it('revokes all tokens of a user', async () => {
    const gina = await createUser(t.db);
    await createToken(t.db, gina, { name: 'a' }, { now: clock.now, reauthenticated: true });
    await createToken(t.db, gina, { name: 'b' }, { now: clock.now, reauthenticated: true });
    expect(await revokeAllTokensForUser(t.db, gina, { now: clock.now })).toBe(2);
    expect(await listTokens(t.db, gina)).toEqual([]);
    expect(await revokeAllTokensForUser(t.db, gina)).toBe(0);
  });

  it('records last use in memory and flushes at most once per token per minute', async () => {
    const hank = await createUser(t.db);
    const tok = await createToken(
      t.db,
      hank,
      { name: 'a' },
      { now: clock.now, reauthenticated: true },
    );
    if (!tok.ok) throw new Error(tok.error);
    const usage = createTokenUsageTracker();
    const a = auth(usage);
    const id = tok.value.id as ApiTokenId;
    const lastUsed = async () =>
      (await t.db.select().from(apiTokens).where(eq(apiTokens.id, id)))[0]!;

    await a.authenticate(tok.value.plaintext, { ip: '198.51.100.7' });
    expect((await lastUsed()).lastUsedAt).toBeNull();
    expect(usage.pendingCount).toBe(1);
    expect(await usage.flush(t.db, { now: clock.now })).toBe(1);
    expect(await lastUsed()).toMatchObject({
      lastUsedAt: clock.current(),
      lastUsedIp: '198.51.100.7',
    });

    clock.advance(10_000);
    await a.authenticate(tok.value.plaintext, { ip: '198.51.100.8' });
    expect(await usage.flush(t.db, { now: clock.now })).toBe(0);
    expect(usage.pendingCount).toBe(1);
    clock.advance(MINUTE);
    expect(await usage.flush(t.db, { now: clock.now })).toBe(1);
    expect((await lastUsed()).lastUsedIp).toBe('198.51.100.8');
    expect(usage.pendingCount).toBe(0);
  });
});
