import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test, type Browser, type Page } from '@playwright/test';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import type { UserId } from '@zorma/shared';
import type { UserActor } from '../lib/server/services';
import { newDashboardContext, signInWithSession, viaProxy } from './browser';
import {
  openSeed,
  openSession,
  seededAdmin,
  seedPerson,
  uniqueSuffix,
  value,
  type Seed,
  type SeededUser,
} from './seed';
import { PUBLIC_ORIGIN } from './support';

/**
 * User-owned MCP servers end to end, against the production build: the private-target guard and
 * the admin setting that lifts it (with re-authentication), a user who creates a server and uses
 * it with a token made in the dashboard, and everybody else (another user, an administrator,
 * a grant) getting nothing but 404. Then the switch and the per-user limit.
 *
 * The `user_instances.*` settings are global, so this file runs serially and puts them back at
 * the end. The upstream is the fake Proxmox VE on loopback, which is a private target.
 */
test.describe('user-owned servers', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(120_000);

  let fake: FakePve;
  let seed: Seed;
  let admin: SeededUser;
  let owner: { id: UserId; username: string; actor: UserActor; session: string };
  let other: { id: UserId; username: string; actor: UserActor; session: string };
  let slug = '';
  let instanceId = '';
  let ownerToken = '';

  const userActor = (id: UserId, username: string): UserActor => ({
    ...seed.admin,
    userId: id,
    username,
    role: 'user',
  });

  const createInput = (prefix: string) => ({
    connectorType: 'proxmox',
    slug: prefix,
    displayName: 'My lab',
    config: { baseUrl: fake.url },
    secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
    tls: fake.tls('custom_ca'),
    reauthenticated: false,
  });

  test.beforeAll(async () => {
    fake = await startFakePve();
    seed = await openSeed();
    admin = await seededAdmin(seed);
    const unique = uniqueSuffix();
    for (const role of ['owner', 'other'] as const) {
      const username = `own-${role}-${unique}`;
      const id = await seedPerson(seed, username);
      const person = {
        id,
        username,
        actor: userActor(id, username),
        session: await openSession(seed.db, id),
      };
      if (role === 'owner') owner = person;
      else other = person;
    }
  });

  test.afterAll(async () => {
    // Back to the defaults, whatever happened above.
    if (seed) {
      for (const [key, v] of [
        ['user_instances.enabled', true],
        ['user_instances.max_per_user', 10],
        ['user_instances.allow_private_targets', false],
      ] as const) {
        await seed.services.settings.set(seed.admin, key, v, { reauthenticated: true });
      }
    }
    await fake?.close();
    await seed?.close();
  });

  async function pageAs(browser: Browser, session: string): Promise<Page> {
    const context = await newDashboardContext(browser);
    await signInWithSession(context, session);
    return context.newPage();
  }

  /** Status of a dashboard page load (after redirects). */
  async function statusOf(page: Page, path: string): Promise<number> {
    const response = await page.goto(`${PUBLIC_ORIGIN}${path}`);
    return response?.status() ?? 0;
  }

  async function mcpPost(token: string, body: unknown, path = `/mcp/${slug}`) {
    return viaProxy(new URL(`${PUBLIC_ORIGIN}${path}`), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    });
  }

  async function listTools(token: string): Promise<string[]> {
    const client = new Client({ name: 'playwright', version: '1.0.0' }, { logger: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_ORIGIN}/mcp/${slug}`), {
        fetch: viaProxy,
        authProvider: { token: async () => token },
      }),
    );
    try {
      return (await client.listTools()).tools.map((t) => t.name).sort();
    } finally {
      await client.close();
    }
  }

  test('a private upstream address is refused while the setting is off', async () => {
    const refused = await seed.services.userInstances.create(owner.actor, createInput('lab'));
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe('validation_failed');
      expect(JSON.stringify(refused.error)).toContain('baseUrl');
    }
  });

  test('the admin allows private targets in Settings, after confirming again', async ({
    browser,
  }) => {
    const page = await pageAs(browser, admin.sessionToken);
    await page.goto(`${PUBLIC_ORIGIN}/settings`);
    const section = page.getByRole('region', { name: 'User-owned servers' });
    await expect(section.getByRole('checkbox', { name: /Let users create/ })).toBeChecked();
    await section.getByText('Allow private network targets for user-owned servers').click();
    await expect(section.getByRole('status')).toContainText('internal network');
    await section.getByRole('button', { name: 'Save user server settings' }).click();

    const dialog = page.getByRole('dialog', { name: /Confirm it/ });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Password').fill(admin.password);
    await dialog
      .getByRole('textbox', { name: 'Authentication code' })
      .fill(await admin.authenticator.next());
    await dialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(dialog).toBeHidden();
    await expect(section.getByText('Saved 1 setting.')).toBeVisible();
    await page.context().close();

    // The seed's own settings cache may still hold the old value for a few seconds.
    await expect
      .poll(
        async () => (await seed.services.settings.getAll())['user_instances.allow_private_targets'],
      )
      .toBe(true);
  });

  test('the owner creates a server, sees it, and uses it with a token from the dashboard', async ({
    browser,
  }) => {
    const created = value(
      await seed.services.userInstances.create(owner.actor, createInput('lab')),
    );
    slug = created.slug;
    instanceId = created.id;
    expect(slug).toMatch(/^lab-[a-z0-9]{8}$/);

    const page = await pageAs(browser, owner.session);
    // Own servers are offered next to granted ones, marked as the user's.
    await page.goto(`${PUBLIC_ORIGIN}/me/connect`);
    const choice = page.getByRole('radio', { name: /My lab/ });
    await expect(choice).toBeChecked();
    await expect(page.getByText('Yours', { exact: true })).toBeVisible();
    await expect(page.locator('pre code').first()).toContainText(`/mcp/${slug}`);

    await page.goto(`${PUBLIC_ORIGIN}/me/tokens`);
    await page.getByRole('button', { name: 'Create token' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create token' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill('own server client');
    await dialog.getByText('Only for selected servers').click();
    await dialog.getByText('My lab (yours)').click();
    await expect(dialog.getByRole('checkbox', { name: /My lab \(yours\)/ })).toBeChecked();
    await dialog.getByText('Read only', { exact: true }).click();
    await expect(dialog.getByRole('radio', { name: /Read only/ })).toBeChecked();
    await dialog.getByRole('button', { name: 'Create token' }).click();

    const shown = page.getByRole('dialog', { name: 'Token created' });
    await shown.getByRole('button', { name: 'Show token' }).click();
    ownerToken = (await shown.getByLabel('Your new token').textContent()) ?? '';
    expect(ownerToken).toMatch(/^[A-Za-z0-9_.-]{20,}$/);
    await shown.getByRole('button', { name: 'I have stored it' }).click();
    await expect(page.getByRole('row', { name: /own server client/ })).toContainText('My lab');
    await page.context().close();

    // No grant involved: the owner reaches every read tool; the token's risk limit still applies.
    const readTools = seed.services.connectors
      .get('proxmox')!
      .tools.filter((t) => t.risk === 'read')
      .map((t) => t.name)
      .sort();
    expect(await listTools(ownerToken)).toEqual(readTools);

    const client = new Client({ name: 'playwright', version: '1.0.0' }, { logger: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_ORIGIN}/mcp/${slug}`), {
        fetch: viaProxy,
        authProvider: { token: async () => ownerToken },
      }),
    );
    try {
      const result = await client.callTool({ name: 'pve_guest_list', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result.content)).toContain('web01');
    } finally {
      await client.close();
    }
  });

  test('a grant on it is refused, and other users get 404 from its endpoint', async () => {
    const grant = await seed.services.grants.createGrant(seed.admin, {
      instanceId: instanceId as never,
      subject: { kind: 'user', userId: other.id },
      scope: { kind: 'risk', maxRisk: 'read' },
      reauthenticated: true,
    });
    expect(grant.ok).toBe(false);

    // Nor can another user pin a token to it.
    const pinned = await seed.services.tokens.create(other.actor, {
      name: 'pinned',
      instanceIds: [instanceId as never],
      maxRisk: 'read',
      reauthenticated: true,
    });
    expect(pinned.ok).toBe(false);

    const otherToken = value(
      await seed.services.tokens.create(other.actor, { name: 'other', reauthenticated: true }),
    ).plaintext;
    const adminToken = value(
      await seed.services.tokens.create(seed.admin, { name: 'admin', reauthenticated: true }),
    ).plaintext;
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    for (const token of [otherToken, adminToken]) {
      expect((await mcpPost(token, list)).status).toBe(404);
    }
    // Same answer as for a slug that does not exist.
    expect((await mcpPost(otherToken, list, `/mcp/${slug}x`)).status).toBe(404);
    // The owner still gets through.
    expect((await mcpPost(ownerToken, list)).status).toBe(200);
  });

  test('another user gets 404 on its dashboard pages', async ({ browser }) => {
    const page = await pageAs(browser, other.session);
    for (const path of [
      `/me/servers/${slug}`,
      `/me/servers/${slug}/overview`,
      `/me/servers/${slug}/tools`,
      `/me/servers/${slug}/activity`,
      `/me/servers/${slug}/settings`,
    ]) {
      expect(await statusOf(page, path), path).toBe(404);
    }
    await page.goto(`${PUBLIC_ORIGIN}/me/servers`);
    expect(await page.content()).not.toContain(slug);
    await page.goto(`${PUBLIC_ORIGIN}/me/connect`);
    expect(await page.content()).not.toContain(slug);
    await page.context().close();

    // The owner, for comparison, gets the page.
    const own = await pageAs(browser, owner.session);
    expect(await statusOf(own, `/me/servers/${slug}`)).toBe(200);
    await own.context().close();
  });

  test('the admin cannot see or open it anywhere in the administration', async ({ browser }) => {
    const page = await pageAs(browser, admin.sessionToken);
    for (const path of [
      `/servers/${slug}`,
      `/servers/${slug}/overview`,
      `/servers/${slug}/tools`,
      `/servers/${slug}/access`,
      `/servers/${slug}/activity`,
      `/servers/${slug}/settings`,
      `/me/servers/${slug}`,
      `/me/servers/${slug}/settings`,
    ]) {
      expect(await statusOf(page, path), path).toBe(404);
    }

    for (const path of [
      '/servers',
      `/users/${owner.id}`,
      '/audit?tab=tool-calls',
      '/audit',
      '/groups',
    ]) {
      await page.goto(`${PUBLIC_ORIGIN}${path}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(await page.content(), path).not.toContain(slug);
    }

    // Filtering the audit log by its slug finds nothing, like an unknown name.
    await page.goto(`${PUBLIC_ORIGIN}/audit?tab=tool-calls&server=${slug}`);
    await expect(page.getByText(`No server with the name “${slug}”.`)).toBeVisible();

    // The owner's token is listed on the user page, its server only counted.
    await page.goto(`${PUBLIC_ORIGIN}/users/${owner.id}`);
    await expect(page.getByRole('row', { name: /own server client/ })).toContainText(
      'servers: 1 other',
    );
    await page.context().close();
  });

  test('switching creation off and the per-user limit stop new servers only', async ({
    browser,
  }) => {
    value(await seed.services.settings.set(seed.admin, 'user_instances.enabled', false));
    const off = await seed.services.userInstances.create(owner.actor, createInput('second'));
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.error.code).toBe('forbidden');
    // The existing server keeps serving.
    expect(await listTools(ownerToken)).toContain('pve_guest_list');

    const page = await pageAs(browser, owner.session);
    // The server caches settings for a few seconds.
    await expect(async () => {
      await page.goto(`${PUBLIC_ORIGIN}/me/servers`);
      await expect(page.getByText('Creating your own servers is switched off')).toBeVisible({
        timeout: 1000,
      });
    }).toPass();

    value(await seed.services.settings.set(seed.admin, 'user_instances.enabled', true));
    value(await seed.services.settings.set(seed.admin, 'user_instances.max_per_user', 1));
    const full = await seed.services.userInstances.create(owner.actor, createInput('second'));
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.error.code).toBe('conflict');
    expect(value(await seed.services.userInstances.limits(owner.actor))).toMatchObject({
      enabled: true,
      maxPerUser: 1,
      used: 1,
    });

    await expect(async () => {
      await page.goto(`${PUBLIC_ORIGIN}/me/servers`);
      await expect(page.getByText('You have reached your server limit')).toBeVisible({
        timeout: 1000,
      });
    }).toPass();
    await page.context().close();

    // Another user is not affected by the owner's quota.
    const second = value(
      await seed.services.userInstances.create(other.actor, createInput('others')),
    );
    expect(second.slug).not.toBe(slug);
  });
});
