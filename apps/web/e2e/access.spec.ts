import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test, type Page } from '@playwright/test';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { newDashboardContext, signInWithPassword, signInWithSession, viaProxy } from './browser';
import {
  openSeed,
  openSession,
  seededAdmin,
  seedHuman,
  uniqueSuffix,
  value,
  type Seed,
  type SeededUser,
} from './seed';
import { PUBLIC_ORIGIN } from './support';

const DESTRUCTIVE_TOOL = 'pve_guest_delete';

/**
 * The permission editor and personal access end to end, in a real browser against the production
 * build: an admin grants a group read access and a user one destructive tool (re-authentication
 * and the typed slug), the user sees exactly those tools, creates a token (shown once) and an MCP
 * call with it lists exactly them, and removing the grants makes the server unreachable.
 */
test.describe('access: grants, my servers, tokens', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(120_000);

  let fake: FakePve;
  let seed: Seed;
  let admin: SeededUser;
  let member: SeededUser;
  let slug: string;
  let groupName: string;
  let expectedTools: string[];

  test.beforeAll(async () => {
    fake = await startFakePve();
    seed = await openSeed();
    const { services } = seed;
    const unique = uniqueSuffix();
    // The seeded admin, not a second one: the last-admin guard spec needs to be the only admin.
    admin = await seededAdmin(seed);
    member = await seedHuman(seed, `access-user-${unique}`);

    groupName = `ops-${unique}`;
    const group = value(await services.groups.createGroup(seed.admin, { name: groupName }));
    value(await services.groups.addMember(seed.admin, group.id, member.id));

    slug = `access-${unique}`;
    value(
      await services.instances.createInstance(seed.admin, {
        connectorType: 'proxmox',
        slug,
        displayName: 'Access cluster',
        config: { baseUrl: fake.url },
        secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
        tls: fake.tls('custom_ca'),
        reauthenticated: false,
      }),
    );

    const tools = services.connectors.get('proxmox')!.tools;
    expectedTools = [
      ...tools.filter((t) => t.risk === 'read').map((t) => t.name),
      DESTRUCTIVE_TOOL,
    ].sort();
  });

  test.afterAll(async () => {
    await fake?.close();
    await seed?.close();
  });

  /** Fills the re-authentication dialog with the user's password and the next unused code. */
  async function reauthenticate(page: Page, user: SeededUser) {
    const dialog = page.getByRole('dialog', { name: /Confirm it/ });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Password').fill(user.password);
    await dialog
      .getByRole('textbox', { name: 'Authentication code' })
      .fill(await user.authenticator.next());
    await dialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(dialog).toBeHidden();
  }

  /** Opens "Add grant" and picks the subject in the combobox. */
  async function openDrawerFor(page: Page, subject: string) {
    await page.getByRole('button', { name: 'Add grant' }).first().click();
    const drawer = page.getByRole('dialog', { name: 'Add grant' });
    await expect(drawer).toBeVisible();
    await drawer.getByRole('combobox', { name: 'User or group' }).fill(subject);
    await page.getByRole('option', { name: new RegExp(subject) }).click();
    return drawer;
  }

  const mcpUrl = () => new URL(`${PUBLIC_ORIGIN}/mcp/${slug}`);

  async function listTools(token: string): Promise<string[]> {
    const client = new Client({ name: 'playwright', version: '1.0.0' }, { logger: {} });
    await client.connect(
      new StreamableHTTPClientTransport(mcpUrl(), {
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

  let token = '';

  test('the access tab sits in the server layout and the wizard links open the drawer', async ({
    browser,
  }) => {
    const context = await newDashboardContext(browser);
    await signInWithSession(context, admin.sessionToken);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    // "Grant access" on the wizard's done page: the drawer opens with no subject chosen.
    await page.goto(`${PUBLIC_ORIGIN}/servers/${slug}/access?new=1`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Access cluster');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    const tabs = page.getByRole('navigation', { name: 'Server sections' });
    await expect(tabs.getByRole('link', { name: 'Access' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByRole('heading', { level: 2, name: 'Access' })).toBeVisible();
    let drawer = page.getByRole('dialog', { name: 'Add grant' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('combobox', { name: 'User or group' })).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(`${PUBLIC_ORIGIN}/servers/${slug}/access`);

    // "Grant to myself": the drawer opens with the signed-in admin as the subject.
    await page.goto(`${PUBLIC_ORIGIN}/servers/${slug}/access?new=1&self=1`);
    drawer = page.getByRole('dialog', { name: 'Add grant' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('combobox', { name: 'User or group' })).toHaveValue(
      admin.username,
    );
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    expect(errors).toEqual([]);
    await context.close();
  });

  test('admin grants the group read access and the user one destructive tool', async ({
    browser,
  }) => {
    const context = await newDashboardContext(browser);
    await signInWithSession(context, admin.sessionToken);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(`${PUBLIC_ORIGIN}/servers/${slug}/access`);
    await expect(page.getByText('Nobody can use this server yet')).toBeVisible();

    // Read-level grant for the group: no re-authentication, live preview in the drawer.
    let drawer = await openDrawerFor(page, groupName);
    await expect(drawer.getByRole('status')).toContainText('→ affects 1 user');
    await drawer.getByRole('button', { name: 'Add grant' }).click();
    await expect(drawer).toBeHidden();
    const groupRow = page.getByRole('row', { name: new RegExp(groupName) });
    await expect(groupRow).toContainText('Up to read');
    await expect(groupRow).toContainText(`${expectedTools.length - 1} of`);
    await expect(page.getByText('Nobody can use this server yet')).toBeHidden();

    // One destructive tool for the user: typed slug, then re-authentication.
    drawer = await openDrawerFor(page, member.username);
    await drawer.getByText('Custom tools', { exact: true }).click();
    await drawer.getByRole('searchbox', { name: 'Filter tools' }).fill(DESTRUCTIVE_TOOL);
    await drawer.locator('label', { hasText: DESTRUCTIVE_TOOL }).click();
    const save = drawer.getByRole('button', { name: 'Add grant' });
    await expect(save).toBeDisabled();
    await drawer.getByRole('textbox', { name: /Type .* to confirm/ }).fill(slug);
    await expect(save).toBeEnabled();
    await save.click();
    await reauthenticate(page, admin);
    await expect(drawer).toBeHidden();
    const userRow = page.getByRole('row', { name: new RegExp(member.username) });
    await expect(userRow).toContainText(`Tool ${DESTRUCTIVE_TOOL}`);
    await expect(userRow).toContainText('Destructive');

    expect(errors).toEqual([]);
    await context.close();
  });

  test('the user signs in and sees exactly the granted tools', async ({ browser }) => {
    const context = await newDashboardContext(browser);
    const page = await context.newPage();

    // The real sign-in pages: password, then a code; users land on their own server list.
    await signInWithPassword(page, member);
    await expect(page).toHaveURL(`${PUBLIC_ORIGIN}/me/servers`);
    await expect(page.getByRole('heading', { name: 'Access cluster' })).toBeVisible();
    await expect(page.getByText(`${PUBLIC_ORIGIN}/mcp/${slug}`)).toBeVisible();
    await expect(page.getByText(/Access from: .*Direct grant.*Group/)).toBeVisible();
    const names = await page.locator('table tbody code').allTextContents();
    expect([...names].sort()).toEqual(expectedTools);
    // The summary counts tools per risk: one destructive tool is not "destructive access".
    await expect(
      page.getByText(`Your MCP access: ${expectedTools.length - 1} read · 0 write · 1 destructive`),
    ).toBeVisible();
    await context.close();
  });

  test('the user creates a token, sees it once and uses it', async ({ browser }) => {
    const context = await newDashboardContext(browser);
    await signInWithSession(context, member.sessionToken);
    const page = await context.newPage();

    await page.goto(`${PUBLIC_ORIGIN}/me/tokens`);
    await expect(page.getByText('No tokens yet')).toBeVisible();
    await page.getByRole('button', { name: 'Create token' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create token' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill('e2e client');
    await dialog.getByRole('button', { name: 'Create token' }).click();
    await reauthenticate(page, member);

    const shown = page.getByRole('dialog', { name: 'Token created' });
    await expect(shown.getByText('This is the only time it is shown')).toBeVisible();
    await shown.getByRole('button', { name: 'Show token' }).click();
    token = (await shown.getByLabel('Your new token').textContent()) ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_.-]{20,}$/);
    await shown.getByRole('button', { name: 'I have stored it' }).click();
    await expect(shown).toBeHidden();

    // The list shows the token, never its secret.
    const row = page.getByRole('row', { name: /e2e client/ });
    await expect(row).toContainText('Never used');
    await expect(row).toContainText('in 90 days');
    expect(await page.content()).not.toContain(token);
    await context.close();

    // An MCP call with it lists exactly the granted tools.
    expect(await listTools(token)).toEqual(expectedTools);
  });

  test('the connect page puts a fresh token into the snippet, once', async ({ browser }) => {
    const context = await newDashboardContext(browser);
    await signInWithSession(context, member.sessionToken);
    const page = await context.newPage();

    await page.goto(`${PUBLIC_ORIGIN}/me/connect?server=${slug}`);
    const snippet = page.locator('pre code').first();
    await expect(snippet).toContainText('<YOUR_TOKEN>');
    await page.getByRole('button', { name: 'Create a token for this server' }).click();
    await page.getByRole('button', { name: 'Create token' }).click();

    await expect(page.getByText('Your new token is in the configuration below')).toBeVisible();
    const fresh = /Bearer (\S+?)"/.exec((await snippet.textContent()) ?? '')?.[1] ?? '';
    expect(fresh).not.toBe('<YOUR_TOKEN>');
    expect(fresh).not.toBe(token);
    expect(await listTools(fresh)).toEqual(expectedTools);

    await page.getByRole('button', { name: 'I have copied it' }).click();
    await expect(snippet).toContainText('<YOUR_TOKEN>');
    await expect(snippet).not.toContainText(fresh);
    await context.close();
  });

  test('removing the grants takes the server away', async ({ browser }) => {
    const context = await newDashboardContext(browser);
    await signInWithSession(context, admin.sessionToken);
    const page = await context.newPage();

    await page.goto(`${PUBLIC_ORIGIN}/servers/${slug}/access`);
    for (const subject of [member.username, groupName]) {
      await page.getByRole('button', { name: new RegExp(`Remove grant: ${subject}`) }).click();
      const confirm = page.getByRole('alertdialog');
      await expect(confirm).toContainText(subject);
      await confirm.getByRole('button', { name: 'Remove grant' }).click();
      await expect(confirm).toBeHidden();
      await expect(page.getByRole('row', { name: new RegExp(subject) })).toBeHidden();
    }
    await expect(page.getByText('Nobody can use this server yet')).toBeVisible();
    await context.close();

    const response = await viaProxy(mcpUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(404);
  });

  test('raising reach needs a fresh confirmation; lowering it does not', async ({ browser }) => {
    const context = await newDashboardContext(browser);
    // A new session of the admin: no recent password + code confirmation.
    await signInWithSession(context, await openSession(seed.db, admin.id));
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${PUBLIC_ORIGIN}/servers/${slug}/tools`);

    const cap = page.getByLabel('Highest allowed risk');
    const saved = page.getByRole('status').filter({ hasText: 'Saved' });
    const tool = page.getByRole('switch', { name: /Delete guest/ });
    const flip = () => page.locator('label', { has: tool }).click();
    const dialog = page.getByRole('dialog', { name: /Confirm it/ });

    // The emergency path is free: lowering the cap and switching a tool off.
    await cap.selectOption('read');
    await expect(saved).toBeVisible();
    await flip();
    await expect(tool).not.toBeChecked();
    await expect(dialog).toBeHidden();

    // Switching the destructive tool back on asks; cancelling changes nothing.
    await flip();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Confirmation cancelled. Nothing was changed.')).toBeVisible();
    await expect(tool).not.toBeChecked();

    // Raising the cap asks too; after the confirmation the same change goes through.
    await cap.selectOption('destructive');
    await reauthenticate(page, admin);
    await expect(saved).toBeVisible();
    await expect(cap).toHaveValue('destructive');
    // The confirmation counts for five minutes: the tool comes back without asking again.
    await flip();
    await expect(tool).toBeChecked();
    await expect(dialog).toBeHidden();

    await page.reload();
    await expect(page.getByLabel('Highest allowed risk')).toHaveValue('destructive');
    await expect(page.getByRole('switch', { name: /Delete guest/ })).toBeChecked();
    expect(errors).toEqual([]);
    await context.close();
  });
});
