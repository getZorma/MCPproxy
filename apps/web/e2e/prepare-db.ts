// Runs before the server under test starts (see playwright.config.ts): creates and migrates the
// run's database and seeds the first admin, so the app is past first-run setup.
import { createFirstAdmin, issueSetupCode } from '@zorma/auth';
import { createDb, createPool } from '@zorma/db';
import { createMigratedDatabase } from '@zorma/db/testing';
import { E2E_ADMIN } from './support.ts';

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
  }
} finally {
  await pool.end();
}
process.stdout.write(`e2e database ${name} ready\n`);
