import { expect, test } from '@playwright/test';
import { SESSION_COOKIE, signInWithSession } from './browser';
import { openSeed, openSession, seedPerson, uniqueSuffix, type Seed } from './seed';
import { DIRECT, proxied } from './support';

/**
 * The server under test has no update address and no updater service (neither ZORMA_RELEASE_URL
 * nor UPDATER_TOKEN is set), which is also what a development installation looks like.
 */
test.describe('updates', () => {
  let ctx: Seed;
  let adminToken: string;
  let userToken: string;

  test.beforeAll(async () => {
    ctx = await openSeed();
    adminToken = await openSession(ctx.db, ctx.admin.userId, { reauthenticated: true });
    const userId = await seedPerson(ctx, `updates-${uniqueSuffix()}`);
    userToken = await openSession(ctx.db, userId, { reauthenticated: true });
  });

  test.afterAll(async () => {
    await ctx?.close();
  });

  test('the settings page explains what is missing instead of offering an update', async ({
    page,
    context,
  }) => {
    await signInWithSession(context, adminToken);
    await page.goto('/settings');
    const section = page.getByRole('region', { name: 'Updates' });
    await expect(section).toBeVisible();
    await expect(section.getByText('Installed')).toBeVisible();
    await expect(section.getByText('has no update address')).toBeVisible();
    await expect(section.getByText('Updating from the dashboard is not possible')).toBeVisible();
    await expect(section.getByText('./setup.sh --updater')).toBeVisible();
    await expect(section.getByRole('button', { name: /^Update to/ })).toHaveCount(0);
    await expect(section.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
  });

  test('checking again works and changes nothing', async ({ page, context }) => {
    await signInWithSession(context, adminToken);
    await page.goto('/settings');
    const section = page.getByRole('region', { name: 'Updates' });
    await section.getByRole('button', { name: 'Check for updates' }).click();
    await expect(section.getByText('has no update address')).toBeVisible();
    await expect(section.getByRole('alert')).toHaveCount(0);
  });

  test('the status route answers admins only', async ({ request }) => {
    const anonymous = await request.get(`${DIRECT}/api/admin/update`, {
      headers: proxied(),
      maxRedirects: 0,
    });
    // Without a session cookie the dashboard edge sends the browser to the sign-in page.
    expect(anonymous.status()).toBe(303);

    const user = await request.get(`${DIRECT}/api/admin/update`, {
      headers: proxied({ Cookie: `${SESSION_COOKIE}=${userToken}` }),
      maxRedirects: 0,
    });
    expect(user.status()).toBe(404);

    const admin = await request.get(`${DIRECT}/api/admin/update`, {
      headers: proxied({ Cookie: `${SESSION_COOKIE}=${adminToken}` }),
      maxRedirects: 0,
    });
    expect(admin.status()).toBe(200);
    expect(admin.headers()['cache-control']).toBe('no-store');
    const body = await admin.json();
    expect(body).toMatchObject({ available: false, updater: { configured: false } });
    // Neither the token nor the updater's address ever leave the server.
    expect(JSON.stringify(body)).not.toMatch(/UPDATER_TOKEN|updater:8090|authorization/i);
  });
});
