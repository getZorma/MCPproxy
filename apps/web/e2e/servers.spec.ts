import { expect, test, type BrowserContext } from '@playwright/test';
import { createSession } from '@zorma/auth';
import {
  startFakePve,
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { createDb, createPool, users } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import type { UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { DIRECT, E2E_ADMIN, PUBLIC_HOST, PUBLIC_ORIGIN } from './support';

/**
 * Signs the browser in as the seeded admin. The app is configured with an https origin while the
 * test server speaks plain http, so the browser could neither keep the `Secure` session cookie nor
 * send the https `Origin` the app requires on writes: requests are forwarded from Node with both set.
 */
async function signInAsAdmin(context: BrowserContext): Promise<void> {
  const pool = createPool(testDatabaseUrl(process.env.ZORMA_E2E_DATABASE!), { connectionLimit: 1 });
  try {
    const db = createDb(pool);
    const [admin] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, E2E_ADMIN.username));
    const issued = await createSession(db, { userId: admin!.id as UserId, mfaAt: new Date() });
    await context.route(`${PUBLIC_ORIGIN.replace('https:', 'http:')}/**`, async (route) => {
      const request = route.request();
      const headers: Record<string, string> = {
        ...request.headers(),
        cookie: `__Host-zorma_session=${issued.token}`,
        host: PUBLIC_HOST,
        'x-forwarded-for': '203.0.113.7',
      };
      if (!['GET', 'HEAD'].includes(request.method())) headers.origin = PUBLIC_ORIGIN;
      // `continue()` ignores Cookie and Origin overrides in Chromium; a request from Node honours them.
      const target = new URL(request.url());
      const url = `${DIRECT}${target.pathname}${target.search}`;
      await route.fulfill({ response: await route.fetch({ url, headers, maxRedirects: 0 }) });
    });
  } finally {
    await pool.end();
  }
}

test.describe('MCP servers: create, restrict, disable', () => {
  let fake: FakePve;
  // Unique per attempt: slugs are never reused, and a retry runs against the same database.
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  const name = `Lab cluster ${suffix}`;
  const slug = `lab-cluster-${suffix}`;

  test.beforeAll(async () => {
    fake = await startFakePve();
  });
  test.afterAll(async () => {
    await fake?.close();
  });

  test('pins the presented certificate, creates a server, switches a tool off and disables it', async ({
    page,
    context,
  }) => {
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    await signInAsAdmin(context);

    // Wizard: connector, then the form.
    await page.goto('/servers/new');
    await page.getByRole('button', { name: /Proxmox VE/ }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await expect(page.getByLabel('Slug')).toHaveValue(slug);
    await page.getByLabel('Base URL').fill(fake.url);
    await page.getByLabel('API token ID').fill(FAKE_TOKEN_ID);
    await page.getByLabel('API token secret').fill(FAKE_TOKEN_SECRET);
    await page.getByRole('button', { name: 'Continue to connection test' }).click();

    // The system trust store does not know the fake server's CA: the test fails on the certificate.
    const tlsRow = page.getByRole('listitem').filter({ hasText: 'TLS certificate' });
    await expect(tlsRow).toContainText('Failed');
    const fingerprint = fake.fingerprintSha256.toUpperCase().match(/.{2}/g)!.join(':');
    await expect(page.getByTestId('tls-failure-actions')).toBeVisible();
    await expect(page.getByText(fingerprint).first()).toBeVisible();

    // Pin it and test again.
    await page.getByRole('button', { name: 'Pin this certificate' }).click();
    await expect(page.getByTestId('probe-summary')).toContainText('Connected to Proxmox VE');
    await expect(page.getByRole('listitem').filter({ hasText: 'TLS certificate' })).toContainText(
      'Passed',
    );
    await page.getByRole('button', { name: 'Create server' }).click();

    // Done page: the endpoint, nobody can use it yet, next steps.
    await expect(page).toHaveURL(new RegExp(`/servers/new/done\\?slug=${slug}$`));
    await expect(page.getByTestId('endpoint')).toHaveText(`${PUBLIC_ORIGIN}/mcp/${slug}`);
    await expect(page.getByText('Nobody can use it yet (0 grants)')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Grant access' })).toHaveAttribute(
      'href',
      `/servers/${slug}/access?new=1`,
    );
    await expect(page.getByRole('link', { name: 'Grant to myself' })).toHaveAttribute(
      'href',
      `/servers/${slug}/access?new=1&self=1`,
    );
    await expect(page.getByText('<YOUR_TOKEN>').first()).toBeVisible();

    // The list shows it.
    await page.goto('/servers');
    const row = page.getByRole('row').filter({ hasText: name });
    await expect(row).toContainText(`/mcp/${slug}`);
    await expect(row).toContainText('Enabled');

    const tabs = page.getByRole('navigation', { name: 'Server sections' });

    // Tools: switch a destructive tool off; the change survives a reload.
    await page.goto(`/servers/${slug}/overview`);
    await tabs.getByRole('link', { name: 'Tools' }).click();
    const deleteGuest = page.getByRole('switch', { name: /Delete guest/ });
    await expect(deleteGuest).toBeChecked();
    // The switch flips optimistically; wait for the Server Action to answer before reloading.
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && !!response.request().headers()['next-action'],
    );
    await deleteGuest.uncheck();
    await expect(deleteGuest).not.toBeChecked();
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(page.getByRole('switch', { name: /Delete guest/ })).not.toBeChecked();
    await expect(page.getByRole('switch', { name: /Stop guest/ })).toBeChecked();

    // Settings: the emergency stop.
    await tabs.getByRole('link', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Disable server' }).click();
    await expect(page.getByText('This server is disabled')).toBeVisible();
    await page.goto('/servers');
    await expect(page.getByRole('row').filter({ hasText: name })).toContainText('Disabled');

    expect(problems).toEqual([]);
  });
});
