import { randomBytes } from 'node:crypto';
import { createSecretBox, totpSecretAad } from '@zorma/auth';
import { instances, userTotp, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type InstanceId, type UserId } from '@zorma/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { syncConnectorCatalogue } from './connectors/catalogue.ts';
import { instanceSecretAad } from './instances/internal.ts';
import { checkMasterKey } from './master-key.ts';
import { createFakeConnector } from './testing.ts';

describe.skipIf(!hasTestDatabase())('checkMasterKey (MySQL)', () => {
  let t: TestDatabase;
  const original = createSecretBox({ current: randomBytes(32) });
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

  it('does not fail the start over one damaged value sealed with the right key', async () => {
    await addTotp();
    await t.db.update(userTotp).set({ secretCiphertext: randomBytes(48) });
    expect(await checkMasterKey(t.db, original)).toEqual({ ok: true });
  });
});
