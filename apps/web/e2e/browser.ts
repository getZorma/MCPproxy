// The one way the browser specs reach the server under test and sign in.
//
// Browsers talk https to the public origin through the TLS front (`tls-front.ts`), exactly as
// through a production reverse proxy: `Secure` cookies, redirects and the same-origin check on
// writes all work unmodified. Specs sign in either with a seeded session (fast) or through the
// real sign-in pages.
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import {
  expect,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test';
import { createDb, createPool } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import { openSession, type SeededUser } from './seed';
import { DIRECT, PUBLIC_HOST, PUBLIC_ORIGIN } from './support';
import { CLIENT_IP } from './tls-front';

export const SESSION_COOKIE = '__Host-zorma_session';

/**
 * A new browser context for the dashboard. Contexts from `browser.newContext()` do not inherit
 * the config's `use` options, so the public origin and the test certificate are set here.
 */
export function newDashboardContext(
  browser: Browser,
  options: BrowserContextOptions = {},
): Promise<BrowserContext> {
  return browser.newContext({ ...options, baseURL: PUBLIC_ORIGIN, ignoreHTTPSErrors: true });
}

/** Signs the context in with an existing session cookie value. */
export async function signInWithSession(
  context: BrowserContext,
  sessionToken: string,
): Promise<void> {
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: sessionToken,
      url: PUBLIC_ORIGIN,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
}

/**
 * Signs the context in as `username` with a seeded session (fast; the sign-in pages themselves
 * are covered by `auth.spec.ts` and `access.spec.ts`). `reauthenticated` makes the password +
 * code confirmation fresh, so actions that need it do not open the dialog.
 */
export async function signInAs(
  context: BrowserContext,
  username: string,
  options: { reauthenticated?: boolean } = {},
): Promise<void> {
  const pool = createPool(testDatabaseUrl(process.env.ZORMA_E2E_DATABASE!), { connectionLimit: 1 });
  try {
    await signInWithSession(context, await openSession(createDb(pool), { username }, options));
  } finally {
    await pool.end();
  }
}

/** Signs in through the real sign-in pages: password, then the next authenticator code. */
export async function signInWithPassword(
  page: Page,
  user: Pick<SeededUser, 'username' | 'password' | 'authenticator'>,
): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(user.username);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/login\/verify$/);
  // The form submits itself once six digits are in.
  await page
    .getByRole('textbox', { name: 'Authentication code' })
    .fill(await user.authenticator.next());
  await expect(page).not.toHaveURL(/\/login/);
}

/**
 * Collects what must not happen on a dashboard page: uncaught errors, console errors and
 * warnings, and Content Security Policy violations (reported with the offending element).
 * Call before the first navigation; check `problems` at the end.
 */
export async function watchPage(page: Page): Promise<{ problems: string[] }> {
  const problems: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const element = target
        ? `<${target.tagName.toLowerCase()} class="${target.getAttribute('class') ?? ''}">`
        : '';
      console.error(
        `CSP violation: ${event.violatedDirective} ${event.blockedURI || 'inline'} ${element} ${event.sample}`,
      );
    });
  });
  page.on('console', (message) => {
    if (message.type() !== 'error' && message.type() !== 'warning') return;
    // A 404 a spec asks for on purpose is logged by the browser as a failed resource.
    if (/status of 404/.test(message.text())) return;
    problems.push(`${page.url()} console.${message.type()}: ${message.text().slice(0, 300)}`);
  });
  page.on('pageerror', (error) => problems.push(`${page.url()} pageerror: ${error.message}`));
  return { problems };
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
  headers['x-forwarded-for'] = CLIENT_IP;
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
