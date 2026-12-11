import { dropTestDatabase } from '@zorma/db/testing';

/** Drops the run's database (see playwright.config.ts). */
export default async function globalTeardown(): Promise<void> {
  const name = process.env.ZORMA_E2E_DATABASE;
  if (name) await dropTestDatabase(name);
}
