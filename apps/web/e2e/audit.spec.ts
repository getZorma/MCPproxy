import { readFile } from 'node:fs/promises';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  startFakePve,
  type FakePve,
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
} from '@zorma/connector-proxmox/testing';
import { auditToolCalls } from '@zorma/db';
import type { InstanceId } from '@zorma/shared';
import {
  openSeedContext,
  seedAdminEvents,
  seedToolCalls,
  signInSession,
  type SeedContext,
  type SeededAudit,
} from './audit-seed';
import { DIRECT, E2E_ADMIN, PUBLIC_HOST, PUBLIC_ORIGIN, proxied } from './support';

const COOKIE = '__Host-zorma_session';

/**
 * Signs the browser in. The app is configured with an https public origin, so its session cookie
 * is `Secure` and mutating requests must carry the https `Origin`, while the server under test
 * speaks plain http. The browser therefore addresses the https origin, and this route plays the
 * TLS-terminating reverse proxy: it forwards each request to the listener with the public Host,
 * a client address and the session cookie. Requests carry `Origin` as the browser sent it.
 */
async function signIn(context: BrowserContext, token: string): Promise<void> {
  await context.route(`${PUBLIC_ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // Background prefetches can still be in flight when a test ends; their failure is harmless.
    const response = await route
      .fetch({
        url: `${DIRECT}${url.pathname}${url.search}`,
        headers: {
          ...request.headers(),
          host: PUBLIC_HOST,
          'x-forwarded-for': '203.0.113.7',
          cookie: `${COOKIE}=${token}`,
        },
        maxRedirects: 0,
      })
      .catch(() => null);
    if (response) await route.fulfill({ response }).catch(() => undefined);
  });
}

test.use({ baseURL: PUBLIC_ORIGIN });

const callButtons = (page: Page) => page.getByRole('button', { name: /^Details of call/ });

test.describe('audit log, activity and settings', () => {
  // Per beforeAll run (hooks can run more than once in a worker; names must stay unique).
  let tag: string;
  let ctx: SeedContext;
  let seeded: SeededAudit;
  let adminToken: string;
  let aliceToken: string;

  test.beforeAll(async () => {
    tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    ctx = await openSeedContext();
    seeded = await seedToolCalls(ctx, tag);
    await seedAdminEvents(ctx, tag);
    adminToken = await signInSession(ctx, ctx.admin.userId);
    aliceToken = await signInSession(ctx, seeded.alice.id);
  });

  test.afterAll(async () => {
    await ctx?.close();
  });

  test('filters by user and decision, pages older and newer, expands a row', async ({
    page,
    context,
  }) => {
    await signIn(context, adminToken);
    await page.goto('/audit');
    await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();

    // User filter: alice has 60 calls, the page shows 50.
    await page.getByRole('searchbox', { name: /^User/ }).fill(seeded.alice.name);
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page).toHaveURL(new RegExp(`user=${seeded.alice.name}`));
    await expect(callButtons(page)).toHaveCount(50);
    await expect(page.getByRole('link', { name: 'Newer' })).toHaveCount(0);

    // Older: the remaining 10; Newer goes back to the first page.
    await page.getByRole('link', { name: 'Older' }).click();
    await expect(page).toHaveURL(/cursor=/);
    await expect(callButtons(page)).toHaveCount(10);
    await expect(page.getByText('Older', { exact: true })).toHaveAttribute('aria-disabled', 'true');
    await page.getByRole('link', { name: 'Newer' }).click();
    await expect(page).not.toHaveURL(/cursor=/);
    await expect(callButtons(page)).toHaveCount(50);

    // Decision filter: only denials (every third call), each with its reason.
    await page.getByLabel('Decision').selectOption('deny');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page).toHaveURL(/decision=deny/);
    await expect(callButtons(page)).toHaveCount(seeded.alice.denied);
    await expect(page.getByRole('table').getByText('Allowed', { exact: true })).toHaveCount(0);
    await expect(page.getByText('No matching grant').first()).toBeVisible();

    // Expanding a row shows the redacted arguments and the correlation details.
    const first = callButtons(page).first();
    await first.click();
    await expect(first).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByText('Arguments (secrets redacted)')).toBeVisible();
    await expect(page.getByText('"token": "[redacted]"')).toBeVisible();
    await expect(page.getByText(`req-${tag}-a0`)).toBeVisible();
    await first.click();
    await expect(page.getByText('Arguments (secrets redacted)')).toHaveCount(0);
  });

  test('renders hostile values as text', async ({ page, context }) => {
    await signIn(context, adminToken);
    await page.goto(`/audit?user=${encodeURIComponent(seeded.evil.name)}`);
    await expect(callButtons(page)).toHaveCount(seeded.evil.rows);
    await expect(page.getByText(seeded.evil.name).first()).toBeVisible();
    await callButtons(page).first().click();
    await expect(page.getByText('<img src=x onerror=alert(1)>')).toBeVisible();
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
  });

  test('exports the filtered rows as CSV with formulas neutralised', async ({ page, context }) => {
    await signIn(context, adminToken);
    await page.goto(`/audit?user=${encodeURIComponent(seeded.evil.name)}`);
    await expect(callButtons(page)).toHaveCount(seeded.evil.rows);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('link', { name: 'Export CSV' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^audit-tool-calls-\d{8}T\d{6}Z\.csv$/);
    const csv = await readFile((await download.path())!, 'utf8');
    const lines = csv.trimEnd().split('\r\n');
    expect(lines[0]).toMatch(/^id,ts,request_id,user_id,username,/);
    expect(lines).toHaveLength(1 + seeded.evil.rows);
    for (const line of lines.slice(1)) {
      // A cell that starts with = + - @ is prefixed with an apostrophe.
      expect(line).toContain(`,'${seeded.evil.name},`);
      expect(line).toContain(`'${seeded.evil.toolName}`);
    }
    expect(csv).not.toContain(seeded.alice.name);

    // The export itself is an admin event.
    await page.goto('/audit?tab=admin-events&action=audit.export');
    await expect(page.getByRole('button', { name: /^Details of event/ }).first()).toBeVisible();
  });

  test('refuses the export without an admin session', async ({ request }) => {
    const anonymous = await request.get(`${DIRECT}/audit/export`, {
      headers: proxied(),
      maxRedirects: 0,
    });
    expect(anonymous.status()).toBe(303);
    const user = await request.get(`${DIRECT}/audit/export`, {
      headers: proxied({ Cookie: `${COOKIE}=${aliceToken}` }),
      maxRedirects: 0,
    });
    expect(user.status()).toBe(404);
    expect(user.headers()['content-type']).not.toContain('csv');
  });

  test('a change of the audit retention shows up as an admin event', async ({ page, context }) => {
    await signIn(context, adminToken);
    await page.goto('/settings');
    const field = page.getByLabel('Audit log retention');
    const before = Number(await field.inputValue());
    const after = before - 1;

    // Validation message per field, nothing saved.
    await field.fill('0');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect(page.getByText('Enter a whole number from 30 to 3650.')).toBeVisible();

    await field.fill(String(after));
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved 1 setting' })).toBeVisible();

    await page.goto(`/audit?tab=admin-events&user=${E2E_ADMIN.username}&action=settings.update`);
    const row = page.getByRole('row').filter({ hasText: 'audit.retention_days' }).first();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: /^Details of event/ }).click();
    await expect(page.getByRole('cell', { name: String(before), exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: String(after), exact: true })).toBeVisible();

    // The deployment and proxy panels render without secrets.
    await page.goto('/settings');
    await expect(page.getByRole('heading', { name: 'Proxy diagnostics' })).toBeVisible();
    await expect(page.getByText('Up to date')).toBeVisible();
    expect(await page.content()).not.toContain('mysql://');
  });

  test('lowering the audit retention asks for re-authentication first', async ({
    page,
    context,
  }) => {
    await signIn(context, await signInSession(ctx, ctx.admin.userId, { reauthenticated: false }));
    await page.goto('/settings');
    const field = page.getByLabel('Audit log retention');
    await field.fill(String(Number(await field.inputValue()) - 1));
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect(page.getByRole('dialog')).toContainText(
      /fresh confirmation|Confirm your identity/,
    );
    await expect(page.getByLabel(/password/i)).toBeVisible();
  });

  test('a user sees their own calls, denials without a reason, and no admin pages', async ({
    page,
    context,
  }) => {
    await signIn(context, aliceToken);
    await page.goto('/me/activity');
    await expect(page.getByRole('heading', { name: 'My activity' })).toBeVisible();
    await expect(page.getByRole('row')).toHaveCount(1 + 50);
    await expect(page.getByRole('table').getByText('Denied').first()).toBeVisible();
    await expect(page.getByText('No matching grant')).toHaveCount(0);
    await expect(page.getByText(`req-${tag}`)).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'My activity' })).toBeVisible();

    expect((await page.goto('/audit'))?.status()).toBe(404);
    expect((await page.goto('/settings'))?.status()).toBe(404);
  });

  test.describe('server activity', () => {
    let fake: FakePve;
    let slug: string;
    let instanceId: InstanceId;

    test.beforeAll(async () => {
      fake = await startFakePve();
      slug = `act-${tag}-${Math.random().toString(36).slice(2, 5)}`;
      const created = await ctx.services.instances.createInstance(ctx.admin, {
        connectorType: 'proxmox',
        slug,
        displayName: 'Activity cluster',
        config: { baseUrl: fake.url },
        secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
        tls: fake.tls('custom_ca'),
        reauthenticated: false,
      });
      if (!created.ok) throw new Error(JSON.stringify(created.error));
      instanceId = created.value.id;
      const base: Omit<
        typeof auditToolCalls.$inferInsert,
        'requestId' | 'decision' | 'outcome' | 'denyReason'
      > = {
        ts: new Date(),
        userId: null,
        username: 'caller',
        tokenId: null,
        sourceIp: null,
        clientName: null,
        instanceId,
        instanceSlug: slug,
        toolName: 'pve_guest_list',
        risk: 'read',
        matchedGrantIds: [],
        argsRedacted: null,
        argsSha256: null,
        upstreamStatus: null,
        durationMs: 5,
        resultBytes: null,
      };
      await ctx.db.insert(auditToolCalls).values([
        ...Array.from({ length: 3 }, (_, i) => ({
          ...base,
          requestId: `act-${tag}-ok${i}`,
          decision: 'allow' as const,
          denyReason: null,
          outcome: 'ok' as const,
        })),
        {
          ...base,
          requestId: `act-${tag}-d`,
          decision: 'deny' as const,
          denyReason: 'no_grant',
          outcome: 'not_executed' as const,
        },
        {
          ...base,
          requestId: `act-${tag}-e`,
          decision: 'allow' as const,
          denyReason: null,
          outcome: 'upstream_error' as const,
        },
      ]);
    });

    test.afterAll(async () => {
      await fake?.close();
    });

    test('shows recent calls, 24 hour counts and a link to the filtered audit log', async ({
      page,
      context,
    }) => {
      await signIn(context, adminToken);
      await page.goto(`/servers/${slug}/activity`);
      await expect(page.getByText(/^Allowed/).first()).toBeVisible();
      await expect(page.locator('dd', { hasText: /^3\s*calls that ran/ })).toBeVisible();
      await expect(page.locator('dd', { hasText: /^1\s*blocked by policy/ })).toBeVisible();
      await expect(page.locator('dd', { hasText: /^1\s*allowed, but failed/ })).toBeVisible();
      await expect(callButtons(page)).toHaveCount(5);

      await page.getByRole('link', { name: 'Open in audit log' }).click();
      await expect(page).toHaveURL(new RegExp(`/audit\\?server=${slug}`));
      await expect(callButtons(page)).toHaveCount(5);
    });
  });
});
