import type { BrowserContext } from '@playwright/test';
import { createSession, markSessionReauthenticated } from '@zorma/auth';
import { createDb, createPool, users } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import { eq } from 'drizzle-orm';
import { DIRECT, proxied, PUBLIC_HOST, PUBLIC_ORIGIN } from './support';

/**
 * Opens a signed-in dashboard session for an existing user of the run's database, without going
 * through the sign-in pages (password and TOTP are covered elsewhere).
 *
 * The app is configured with an https public origin, so it sets a `Secure` `__Host-` cookie and
 * only accepts writes whose `Origin` is that https origin. The browser here talks plain http to
 * the listener, where it would neither send that cookie nor an https `Origin`. So the context
 * adds the session cookie to every request, and writes (Server Actions) are sent on by the test
 * process with the public `Origin` and Host a TLS-terminating proxy would have produced.
 * (Chromium ignores `Cookie` and `Origin` overrides made in a route handler.)
 */
export async function signInAs(
  context: BrowserContext,
  username: string,
  options: { reauthenticated?: boolean } = {},
): Promise<void> {
  const pool = createPool(testDatabaseUrl(process.env.ZORMA_E2E_DATABASE!), { connectionLimit: 1 });
  let token: string;
  try {
    const db = createDb(pool);
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, username));
    if (!user) throw new Error(`e2e user ${username} does not exist`);
    const issued = await createSession(db, { userId: user.id, mfaAt: new Date() });
    token = issued.token;
    if (options.reauthenticated) await markSessionReauthenticated(db, token);
  } finally {
    await pool.end();
  }

  const cookie = `__Host-zorma_session=${token}`;
  await context.setExtraHTTPHeaders({ cookie });
  await context.route(`http://${PUBLIC_HOST}/**`, async (route) => {
    const request = route.request();
    if (['GET', 'HEAD'].includes(request.method())) return route.continue();
    const url = new URL(request.url());
    const response = await route.fetch({
      url: `${DIRECT}${url.pathname}${url.search}`,
      headers: {
        ...(await request.allHeaders()),
        ...proxied({ Origin: PUBLIC_ORIGIN, Cookie: cookie }),
      },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
  });
}
