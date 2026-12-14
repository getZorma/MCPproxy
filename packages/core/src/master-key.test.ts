import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretBox, masterKeyId, totpSecretAad } from '@zorma/auth';
import { instanceOauth, instances, userTotp, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type InstanceId, type UserId } from '@zorma/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { syncConnectorCatalogue } from './connectors/catalogue.ts';
import { instanceSecretAad } from './instances/internal.ts';
import {
  checkMasterKey,
  describeMasterKeyRefusal,
  prepareMasterKey,
  sealedKeyIds,
} from './master-key.ts';
import { createFakeConnector } from './testing.ts';
import { instanceOauthAad } from './upstream-oauth/store.ts';

describe.skipIf(!hasTestDatabase())('checkMasterKey (MySQL)', () => {
  let t: TestDatabase;
  const originalKey = randomBytes(32);
  const original = createSecretBox({ current: originalKey });
  const other = createSecretBox({ current: randomBytes(32) });
  const fake = createFakeConnector();

  beforeAll(async () => {
    t = await createTestDatabase();
    await syncConnectorCatalogue(t.db, [fake.connector]);
  });
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(async () => {
    await t.db.delete(instances);
    await t.db.delete(userTotp);
    await t.db.delete(users);
  });

  async function addTotp() {
    const userId = newId<UserId>();
    await t.db.insert(users).values({ id: userId, username: `u-${userId}`, role: 'admin' });
    const sealed = await original.seal(randomBytes(20), totpSecretAad(userId));
    await t.db
      .insert(userTotp)
      .values({ userId, secretCiphertext: sealed.ciphertext, secretKeyId: sealed.keyId });
  }

  /**
   * The only sealed value is an upstream OAuth authorization (the instance row is soft-deleted so
   * it carries no secret of its own; the check must find the token blob by itself).
   */
  async function addOauthOnlyInstance(box = original) {
    const id = newId<InstanceId>();
    await t.db.insert(instances).values({
      id,
      slug: `oauth-${id.slice(-8)}`,
      connectorTypeId: fake.connector.type,
      displayName: 'OAuth',
      config: {},
      deletedAt: new Date(),
    });
    const sealed = await box.seal(Buffer.from('{"accessToken":"x"}'), instanceOauthAad(id));
    await t.db.insert(instanceOauth).values({
      instanceId: id,
      status: 'authorized',
      metadata: {
        issuer: 'https://as.example.test',
        authorizationEndpoint: 'https://as.example.test/authorize',
        tokenEndpoint: 'https://as.example.test/token',
        tokenEndpointAuthMethod: 'none',
        resource: 'https://mcp.example.test/mcp',
        clientId: 'client',
        clientSource: 'configured',
      },
      secretsCiphertext: sealed.ciphertext,
      secretsKeyId: sealed.keyId,
    });
  }

  async function addInstance() {
    const id = newId<InstanceId>();
    const sealed = await original.seal(Buffer.from('{"apiToken":"x"}'), instanceSecretAad(id));
    await t.db.insert(instances).values({
      id,
      slug: `inst-${id.slice(-8)}`,
      connectorTypeId: fake.connector.type,
      displayName: 'Lab',
      config: {},
      secretsCiphertext: sealed.ciphertext,
      secretsKeyId: sealed.keyId,
    });
  }

  it('passes on an empty database, whatever the key', async () => {
    expect(await checkMasterKey(t.db, other)).toEqual({ ok: true });
  });

  it('passes with the key the secrets were sealed with', async () => {
    await addTotp();
    await addInstance();
    expect(await checkMasterKey(t.db, original)).toEqual({ ok: true });
  });

  it('reports a different key for TOTP seeds and for instance secrets', async () => {
    await addTotp();
    expect(await checkMasterKey(t.db, other)).toEqual({
      ok: false,
      storedKeyId: original.keyId,
      table: 'user_totp',
    });

    await t.db.delete(userTotp);
    await addInstance();
    expect(await checkMasterKey(t.db, other)).toEqual({
      ok: false,
      storedKeyId: original.keyId,
      table: 'instances',
    });
  });

  it('checks stored upstream OAuth tokens and counts them as sealed data', async () => {
    await addOauthOnlyInstance();
    expect(await sealedKeyIds(t.db)).toEqual([original.keyId]);
    expect(await checkMasterKey(t.db, original)).toEqual({ ok: true });
    expect(await checkMasterKey(t.db, other)).toEqual({
      ok: false,
      storedKeyId: original.keyId,
      table: 'instance_oauth',
    });
  });

  it('does not fail the start over one damaged value sealed with the right key', async () => {
    await addTotp();
    await t.db.update(userTotp).set({ secretCiphertext: randomBytes(48) });
    expect(await checkMasterKey(t.db, original)).toEqual({ ok: true });
  });

  describe('prepareMasterKey', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'zorma-mk-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    const quiet = { warn: () => {} };

    it('generates a key on a fresh install (nothing sealed)', async () => {
      const path = join(dir, 'keys', 'master.key');
      const warnings: string[] = [];
      const prepared = await prepareMasterKey(t.db, path, {
        allowGenerate: true,
        warn: (m) => warnings.push(m),
      });
      expect(prepared).toMatchObject({ ok: true, generated: true });
      const written = await readFile(path);
      expect(written).toHaveLength(32);
      expect(prepared.ok && prepared.secretBox.keyId).toBe(masterKeyId(written));
      expect(warnings.join('\n')).toMatch(/BACK THIS FILE UP/);

      // The next start reads the same file and generates nothing.
      const again = await prepareMasterKey(t.db, path, { allowGenerate: true, ...quiet });
      expect(again).toMatchObject({ ok: true, generated: false });
    });

    it('refuses a fresh install without a key where generating is not allowed (container)', async () => {
      const path = join(dir, 'master.key');
      const prepared = await prepareMasterKey(t.db, path, { allowGenerate: false, ...quiet });
      expect(prepared).toMatchObject({ ok: false, reason: 'missing_not_allowed', path });
      expect(await readdir(dir)).toEqual([]);
    });

    it.each([
      ['a TOTP seed', () => addTotp()],
      ['an instance secret', () => addInstance()],
    ])('refuses a missing key file when %s is stored, and writes nothing', async (_, add) => {
      await add();
      const path = join(dir, 'keys', 'master.key');
      const prepared = await prepareMasterKey(t.db, path, { allowGenerate: true, ...quiet });
      expect(prepared).toEqual({
        ok: false,
        reason: 'missing',
        path,
        expectedKeyIds: [original.keyId],
      });
      expect(await readdir(dir)).toEqual([]);
      const message = describeMasterKeyRefusal(prepared as Extract<typeof prepared, { ok: false }>);
      expect(message).toContain(original.keyId);
      expect(message).toContain(path);
      expect(message).toMatch(/No new key was generated/);
    });

    it('counts an unconfirmed TOTP enrollment as sealed data', async () => {
      await addTotp();
      await t.db.update(userTotp).set({ confirmedAt: null });
      expect(await sealedKeyIds(t.db)).toEqual([original.keyId]);
    });

    it('refuses a wrong key file with both key ids and leaves the file alone', async () => {
      await addTotp();
      await addInstance();
      const path = join(dir, 'master.key');
      const wrong = randomBytes(32);
      await writeFile(path, wrong, { mode: 0o600 });
      const prepared = await prepareMasterKey(t.db, path, { allowGenerate: true, ...quiet });
      expect(prepared).toMatchObject({
        ok: false,
        reason: 'wrong_key',
        expectedKeyIds: [original.keyId],
        loadedKeyId: masterKeyId(wrong),
      });
      expect((await readFile(path)).equals(wrong)).toBe(true);
      expect(
        describeMasterKeyRefusal(prepared as Extract<typeof prepared, { ok: false }>),
      ).toContain(original.keyId);
    });

    it('accepts the original key with stored data', async () => {
      await addTotp();
      await addInstance();
      const path = join(dir, 'master.key');
      await writeFile(path, originalKey, { mode: 0o600 });
      expect(await prepareMasterKey(t.db, path, { allowGenerate: false, ...quiet })).toMatchObject({
        ok: true,
        generated: false,
      });
    });
  });
});
