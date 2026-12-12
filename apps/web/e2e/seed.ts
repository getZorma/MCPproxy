// Seeding for the browser specs: the run's database (the one the server under test uses) with
// the same services the app uses, users with a password and an enrolled authenticator, and
// ready-made sessions.
import {
  createSecretBox,
  createSession,
  loadMasterKey,
  markSessionReauthenticated,
} from '@zorma/auth';
import { syncConnectorCatalogue } from '@zorma/core';
import { createDb, createPool, users, userTotp, type Database } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import { parseConfig, type Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { createServices, type Services, type UserActor } from '../lib/server/services';
import { Authenticator, E2E_ADMIN, PUBLIC_ORIGIN } from './support';

/** Unwraps a service `Result` or fails the test with the error. */
export function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

/** A name nobody else in this run uses: hooks can run more than once per worker, in parallel. */
export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 3)
    .toString(36)
    .padStart(3, '0')}`;
}

function runDatabaseUrl(): string {
  const name = process.env.ZORMA_E2E_DATABASE;
  if (!name) throw new Error('ZORMA_E2E_DATABASE is not set (run through playwright.config.ts)');
  return testDatabaseUrl(name);
}

function masterKeyFile(): string {
  const file = process.env.ZORMA_E2E_MASTER_KEY_FILE;
  if (!file) throw new Error('ZORMA_E2E_MASTER_KEY_FILE is not set');
  return file;
}

export interface Seed {
  services: Services;
  db: Database;
  /** The seeded administrator as an actor for service calls. */
  admin: UserActor;
  close(): Promise<void>;
}

/** Opens the run's database with the services the dashboard uses. Close it in `afterAll`. */
export async function openSeed(): Promise<Seed> {
  const url = runDatabaseUrl();
  const pool = createPool(url, { connectionLimit: 2 });
  const db = createDb(pool);
  const services = createServices({
    config: parseConfig({
      DATABASE_URL: url,
      PUBLIC_BASE_URL: PUBLIC_ORIGIN,
      MASTER_KEY_FILE: masterKeyFile(),
    }),
    db,
    pool,
    secretBox: createSecretBox({ current: await loadMasterKey(masterKeyFile()) }),
  });
  await syncConnectorCatalogue(db, services.connectors.list());
  const admin: UserActor = {
    kind: 'user',
    userId: await userIdOf(db, E2E_ADMIN.username),
    username: E2E_ADMIN.username,
    role: 'admin',
    ip: null,
    requestId: 'e2e-seed',
  };
  return { services, db, admin, close: () => pool.end() };
}

async function userIdOf(db: Database, username: string): Promise<UserId> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.username, username));
  if (!row) throw new Error(`e2e user ${username} does not exist`);
  return row.id as UserId;
}

/**
 * A full dashboard session (password and second factor done) for a user; returns the cookie
 * value. `reauthenticated` also marks the password + code confirmation as fresh.
 */
export async function openSession(
  db: Database,
  user: UserId | { username: string },
  options: { reauthenticated?: boolean } = {},
): Promise<string> {
  const userId = typeof user === 'string' ? user : await userIdOf(db, user.username);
  const issued = await createSession(db, { userId, mfaAt: new Date(), ip: '203.0.113.7' });
  if (options.reauthenticated) await markSessionReauthenticated(db, issued.token);
  return issued.token;
}

export interface SeededUser {
  id: UserId;
  username: string;
  password: string;
  authenticator: Authenticator;
  /** Cookie value of a full session. */
  sessionToken: string;
}

/**
 * A human account whose invite was accepted and whose authenticator is enrolled (through the
 * login service, as the enrollment page would), with a session.
 */
export async function seedHuman(
  { services, admin }: Pick<Seed, 'services' | 'admin'>,
  username: string,
  role: 'user' | 'admin' = 'user',
): Promise<SeededUser> {
  // Never containing the username: accepting the invite applies the full password policy.
  const password = 'correct horse battery staple 4711';
  // Seeding stands in for an admin who has just confirmed password and code (creating another
  // admin needs re-authentication). Note the last-admin guard spec needs the seeded admin to be
  // the only administrator, so specs should not create admins.
  const created = value(
    await services.users.createUser(admin, { username, role, kind: 'human' }, true),
  );
  value(await services.users.acceptInvite(created.invite!.token, password));

  const login = await services.login();
  const begun = await login.beginLogin(username, password, null);
  if (begun.status !== 'totp_enrollment_required') {
    throw new Error(`unexpected login state: ${begun.status}`);
  }
  const enrollment = await login.startTotpEnrollment(begun.pendingToken);
  if (!enrollment) throw new Error('could not start enrollment');
  const authenticator = new Authenticator(enrollment.secret);
  const done = await login.completeTotpEnrollment(
    begun.pendingToken,
    await authenticator.next(),
    null,
  );
  if (done.status !== 'success') throw new Error(`enrollment failed: ${done.status}`);
  return {
    id: created.user.id,
    username,
    password,
    authenticator,
    sessionToken: done.session.token,
  };
}

/**
 * A person account without password or authenticator, for audit rows and seeded sessions
 * (`openSession`); use `seedHuman` when a spec signs in through the real pages.
 */
export async function seedPerson(
  { services, admin }: Pick<Seed, 'services' | 'admin'>,
  username: string,
): Promise<UserId> {
  const { user } = value(
    await services.users.createUser(admin, { username, role: 'user', kind: 'human' }),
  );
  return user.id;
}

/** A service account (no password, never a session) for tokens and audit rows. */
export async function seedServiceAccount(
  { services, admin }: Pick<Seed, 'services' | 'admin'>,
  username: string,
): Promise<UserId> {
  const { user } = value(
    await services.users.createUser(admin, { username, role: 'user', kind: 'service' }),
  );
  return user.id;
}

/**
 * The admin `prepare-db.ts` seeded (the only administrator), with a fresh session and their
 * authenticator, so a spec can confirm re-authentication with real codes.
 */
export async function seededAdmin({ db, admin }: Pick<Seed, 'db' | 'admin'>): Promise<SeededUser> {
  const [totp] = await db
    .select({ lastUsedStep: userTotp.lastUsedStep })
    .from(userTotp)
    .where(eq(userTotp.userId, admin.userId));
  return {
    id: admin.userId,
    username: E2E_ADMIN.username,
    password: E2E_ADMIN.password,
    authenticator: new Authenticator(E2E_ADMIN.totpSecret, totp?.lastUsedStep ?? null),
    sessionToken: await openSession(db, admin.userId),
  };
}
