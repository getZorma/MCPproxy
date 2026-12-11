import { readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from './migrate.ts';
import { isSchemaCurrent, LATEST_MIGRATION } from './migrations-manifest.ts';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './testing.ts';

describe('migrations manifest', () => {
  it('names the newest migration folder', () => {
    const folders = readdirSync(MIGRATIONS_FOLDER, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(LATEST_MIGRATION).toBe(folders.at(-1));
  });
});

describe.skipIf(!hasTestDatabase())('isSchemaCurrent (MySQL)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  it('is true after all migrations ran and false when the newest one is missing', async () => {
    expect(await isSchemaCurrent(t.db)).toBe(true);
    await t.pool.query('UPDATE __drizzle_migrations SET name = ? WHERE name = ?', [
      'renamed',
      LATEST_MIGRATION,
    ]);
    expect(await isSchemaCurrent(t.db)).toBe(false);
    await t.pool.query('DROP TABLE __drizzle_migrations');
    expect(await isSchemaCurrent(t.db)).toBe(false);
  });
});
