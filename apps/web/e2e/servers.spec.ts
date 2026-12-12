import { expect, test } from '@playwright/test';
import {
  startFakePve,
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { signInAs } from './browser';
import { E2E_ADMIN, PUBLIC_ORIGIN } from './support';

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
    await signInAs(context, E2E_ADMIN.username);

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
    // React Aria hides the input itself; users click the switch, the label around it.
    await page.locator('label', { has: deleteGuest }).click();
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
