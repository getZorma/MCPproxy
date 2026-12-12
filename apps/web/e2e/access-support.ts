// Seeding and browser helpers for the dashboard specs: users with a password and an enrolled
// authenticator, ready-made sessions, and a browser context that reaches the production build
// under its public https origin.
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import type { BrowserContext } from '@playwright/test';
import { createSecretBox, createSession, loadMasterKey, type IssuedSession } from '@zorma/auth';
import { syncConnectorCatalogue } from '@zorma/core';
import { createDb, createPool, users, userTotp } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import { parseConfig, type Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { createServices, type Services, type UserActor } from '../lib/server/services';
import { Authenticator, DIRECT, E2E_ADMIN, PUBLIC_HOST, PUBLIC_ORIGIN } from './support';

/** Unwraps a service `Result` or fails the test with the error. */
export function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

export interface Seeded {
  services: Services;
  db: ReturnType<typeof createDb>;
  pool: ReturnType<typeof createPool>;
  admin: UserActor;
  close: () => Promise<void>;
}

/** The services of the run's database (the one the server under test uses), plus the seeded admin. */
export async function openSeed(): Promise<Seeded> {
  const url = testDatabaseUrl(process.env.ZORMA_E2E_DATABASE!);
  const pool = createPool(url, { connectionLimit: 2 });
  const db = createDb(pool);
  const services = createServices({
    config: parseConfig({
      DATABASE_URL: url,
      PUBLIC_BASE_URL: PUBLIC_ORIGIN,
      MASTER_KEY_FILE: process.env.ZORMA_E2E_MASTER_KEY_FILE!,
    }),
    db,
    pool,
    secretBox: createSecretBox({
      current: await loadMasterKey(process.env.ZORMA_E2E_MASTER_KEY_FILE!),
    }),
  });
  await syncConnectorCatalogue(db, services.connectors.list());
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, E2E_ADMIN.username));
  const admin: UserActor = {
    kind: 'user',
    userId: row!.id as UserId,
    username: E2E_ADMIN.username,
    role: 'admin',
    ip: null,
    requestId: 'e2e-seed',
  };
  return { services, db, pool, admin, close: () => pool.end() };
}

export interface SignedInUser {
  id: UserId;
  username: string;
  password: string;
  authenticator: Authenticator;
  /** Cookie value of a full session (password and second factor done). */
  sessionToken: string;
}

/** Signs a user in through the login service, enrolling an authenticator on the way. */
export async function signIn(
  services: Services,
  user: { id: UserId; username: string; password: string },
): Promise<SignedInUser> {
  const login = await services.login();
  const begun = await login.beginLogin(user.username, user.password, null);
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
  const issued: IssuedSession = done.session;
  return { ...user, authenticator, sessionToken: issued.token };
}

/** A human account whose password is set (as if the invite was accepted), signed in. */
export async function seedHuman(
  { services, admin }: Pick<Seeded, 'services' | 'admin'>,
  username: string,
  role: 'user' | 'admin' = 'user',
): Promise<SignedInUser> {
  const password = `correct horse ${username} 4711`;
  // Seeding stands in for an admin who has just confirmed password and code: creating another
  // admin needs re-authentication since the security fixes.
  const created = value(
    await services.users.createUser(admin, { username, role, kind: 'human' }, true),
  );
  value(await services.users.acceptInvite(created.invite!.token, password));
  return signIn(services, { id: created.user.id, username, password });
}

/**
 * The admin `prepare-db.ts` seeded (the only administrator), with a ready-made full session and
 * their authenticator, so a spec can confirm re-authentication dialogs with real codes.
 */
export async function signInSeededAdmin({ db, admin }: Seeded): Promise<SignedInUser> {
  const [totp] = await db
    .select({ lastUsedStep: userTotp.lastUsedStep })
    .from(userTotp)
    .where(eq(userTotp.userId, admin.userId));
  const issued = await createSession(db, { userId: admin.userId, mfaAt: new Date() });
  return {
    id: admin.userId,
    username: E2E_ADMIN.username,
    password: E2E_ADMIN.password,
    authenticator: new Authenticator(E2E_ADMIN.totpSecret, totp?.lastUsedStep ?? null),
    sessionToken: issued.token,
  };
}

/**
 * A browser context that is signed in as `user` and reaches the production build under its
 * public https origin. The server listens on plain http, so requests to the public origin are
 * answered by forwarding them to the listener with the public `Host`, as the reverse proxy
 * would; that keeps `Secure` cookies and the same-origin check (`Origin` = public origin) real.
 */
export async function signedInContext(
  context: BrowserContext,
  user: Pick<SignedInUser, 'sessionToken'>,
): Promise<void> {
  await context.addCookies([
    {
      name: '__Host-zorma_session',
      value: user.sessionToken,
      url: PUBLIC_ORIGIN,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await context.route(`${PUBLIC_ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const response = await route.fetch({
      url: `${DIRECT}${url.pathname}${url.search}`,
      headers: {
        ...(await request.allHeaders()),
        host: PUBLIC_HOST,
        'x-forwarded-for': '203.0.113.7',
      },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
  });
}

/**
 * `fetch` that sends to the listening socket with the public `Host`, as the reverse proxy would
 * (`fetch` itself derives `Host` from the URL). For the MCP client and raw HTTP calls.
 */
export const viaProxy: typeof fetch = async (input, init) => {
  const req = new Request(input, init);
  const body = req.method === 'GET' ? undefined : Buffer.from(await req.arrayBuffer());
  const target = new URL(req.url);
  const headers: Record<string, string> = Object.fromEntries(req.headers);
  headers.host = PUBLIC_HOST;
  headers['x-forwarded-for'] = '203.0.113.7';
  if (body) headers['content-length'] = String(body.length);
  return new Promise<Response>((resolve, reject) => {
    const outgoing = httpRequest(
      `${DIRECT}${target.pathname}${target.search}`,
      // A connection per request: a kept-alive socket the server has already closed answers
      // "socket hang up" on reuse.
      { method: req.method, headers, signal: req.signal, agent: false },
      (res) => {
        const responseHeaders = new Headers();
        for (const [name, headerValue] of Object.entries(res.headers)) {
          if (headerValue !== undefined) responseHeaders.set(name, String(headerValue));
        }
        const status = res.statusCode ?? 502;
        const noBody = status === 202 || status === 204 || req.method === 'HEAD';
        resolve(
          new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            headers: responseHeaders,
          }),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end(body);
  });
};
