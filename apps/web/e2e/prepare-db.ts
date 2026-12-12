// Runs before the server under test starts (see playwright.config.ts): creates and migrates the
// run's database and seeds the first admin, so the app is past first-run setup.
import { createFirstAdmin, createSecretBox, issueSetupCode, loadMasterKey } from '@zorma/auth';
import { createDb, createPool, userTotp } from '@zorma/db';
import { createMigratedDatabase } from '@zorma/db/testing';
import { base32Decode, E2E_ADMIN } from './support.ts';

const name = process.env.ZORMA_E2E_DATABASE;
if (!name) throw new Error('ZORMA_E2E_DATABASE is not set');

const url = await createMigratedDatabase(name);
const pool = createPool(url, { connectionLimit: 1 });
try {
  const db = createDb(pool);
  const issued = await issueSetupCode(db);
  if (issued.ok) {
    const created = await createFirstAdmin(
      db,
      issued.value.code,
      E2E_ADMIN.username,
      E2E_ADMIN.password,
    );
    if (!created.ok) throw new Error(`seeding the admin failed: ${JSON.stringify(created.error)}`);
    // A confirmed authenticator with the fixed test secret: specs can sign in or re-authenticate
    // as this admin with real codes, and the last-admin guard counts them as able to sign in.
    const masterKeyFile = process.env.MASTER_KEY_FILE;
    if (!masterKeyFile) throw new Error('MASTER_KEY_FILE is not set');
    const box = createSecretBox({
      current: await loadMasterKey(masterKeyFile, { createIfMissing: true }),
    });
    const sealed = await box.seal(
      base32Decode(E2E_ADMIN.totpSecret),
      `totp:${created.value.userId}`,
    );
    await db.insert(userTotp).values({
      userId: created.value.userId,
      secretCiphertext: sealed.ciphertext,
      secretKeyId: sealed.keyId,
      confirmedAt: new Date(),
    });
  }
} finally {
  await pool.end();
}
process.stdout.write(`e2e database ${name} ready\n`);
