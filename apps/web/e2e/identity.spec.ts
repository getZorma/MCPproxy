import { expect, test } from '@playwright/test';
import { createDb, createPool, users } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import { and, count, eq } from 'drizzle-orm';
import { signInAs, viaProxy } from './browser';
import { openSeed, seedServiceAccount, uniqueSuffix } from './seed';
import { E2E_ADMIN, PUBLIC_ORIGIN } from './support';

async function activeAdmins(): Promise<number> {
  const pool = createPool(testDatabaseUrl(process.env.ZORMA_E2E_DATABASE!), { connectionLimit: 1 });
  try {
    const [row] = await createDb(pool)
      .select({ n: count() })
      .from(users)
      .where(and(eq(users.role, 'admin'), eq(users.status, 'active')));
    return Number(row?.n ?? 0);
  } finally {
    await pool.end();
  }
}

test.describe('users and groups', () => {
  test.setTimeout(90_000);

  test('create a user and a group, add the user, meet the last-admin guard, delete the group', async ({
    page,
    context,
  }) => {
    const suffix = Date.now().toString(36);
    const username = `e2e-user-${suffix}`;
    const groupName = `e2e-group-${suffix}`;
    await signInAs(context, E2E_ADMIN.username, { reauthenticated: true });

    // --- New user: the invite link is shown once -------------------------------------------
    await page.goto('/users');
    await expect(page.getByRole('heading', { name: 'Users', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'New user' }).click();
    const newUser = page.getByRole('dialog', { name: 'New user' });
    await newUser.getByLabel('Username').fill(username);
    await newUser.getByLabel('Email (optional)').fill(`${username}@example.test`);
    await newUser.getByRole('button', { name: 'Create user' }).click();

    await expect(newUser.getByRole('heading', { name: 'User created' })).toBeVisible();
    await expect(newUser.getByText(/only time it is shown/)).toBeVisible();
    await newUser.getByRole('button', { name: 'Show invite link' }).click();
    const link = (await newUser.getByLabel('Your new invite link').textContent()) ?? '';
    expect(link).toMatch(new RegExp(`^${PUBLIC_ORIGIN}/invite/[\\w-]{20,}$`));
    await newUser.getByRole('button', { name: 'Done' }).click();
    await expect(newUser).toBeHidden();

    // The list shows the new user; the link is not on any page any more.
    await page.getByRole('searchbox', { name: 'Search' }).fill(username);
    await page.getByRole('button', { name: 'Apply' }).click();
    await page.getByRole('link', { name: username }).click();
    await expect(page.getByRole('heading', { name: username, level: 1 })).toBeVisible();
    expect(await page.content()).not.toContain('/invite/');
    // Without grants there is no MCP access, and the page says so.
    await expect(page.getByText('MCP access: none')).toBeVisible();
    await expect(page.getByText('Not in any group')).toBeVisible();

    // --- New group, add the user -----------------------------------------------------------
    await page.goto('/groups');
    await page.getByRole('button', { name: 'New group' }).click();
    const newGroup = page.getByRole('dialog', { name: 'New group' });
    await newGroup.getByLabel('Name').fill(groupName);
    await newGroup.getByRole('button', { name: 'Create group' }).click();
    await expect(page.getByRole('heading', { name: groupName, level: 1 })).toBeVisible();
    await expect(page.getByText('No members')).toBeVisible();

    await page.getByRole('button', { name: 'Add member' }).click();
    const addMember = page.getByRole('dialog', { name: 'Add member' });
    await addMember.getByRole('combobox').fill(username);
    // Select with the keyboard: the option list is still animating into place right after it
    // opens, which makes a pointer click on it unreliable.
    await expect(page.getByRole('option', { name: new RegExp(username) })).toBeVisible();
    await addMember.getByRole('combobox').press('ArrowDown');
    await addMember.getByRole('combobox').press('Enter');
    await expect(addMember.getByText(/no grants yet/)).toBeVisible();
    await addMember.getByRole('button', { name: 'Add member' }).click();
    await expect(addMember).toBeHidden();
    await expect(page.getByRole('link', { name: username })).toBeVisible();

    // --- The user's page shows the membership ----------------------------------------------
    await page.getByRole('link', { name: username }).click();
    await expect(page.getByRole('heading', { name: username, level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: groupName })).toBeVisible();

    // --- The only administrator cannot be disabled ------------------------------------------
    // The guard needs exactly one active administrator in the run's database; other specs must
    // not create more, or this would disable the account everyone else is signed in as.
    expect(await activeAdmins()).toBe(1);
    await page.goto('/users');
    await page.getByRole('link', { name: E2E_ADMIN.username }).click();
    await page.getByRole('button', { name: 'Disable' }).click();
    const disable = page.getByRole('alertdialog', { name: `Disable ${E2E_ADMIN.username}?` });
    await disable.getByRole('button', { name: 'Disable account' }).click();
    await expect(disable.getByRole('alert')).toContainText('last administrator');
    await disable.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Active', { exact: true }).first()).toBeVisible();
    expect(await activeAdmins()).toBe(1);

    // --- Delete the group ------------------------------------------------------------------
    await page.goto('/groups');
    await page.getByRole('link', { name: groupName }).click();
    await page.getByRole('button', { name: 'Delete group' }).click();
    const del = page.getByRole('alertdialog', { name: `Delete ${groupName}?` });
    const confirm = del.getByRole('button', { name: 'Delete group' });
    await expect(confirm).toBeDisabled();
    await del.getByLabel(/Type/).fill(groupName);
    await confirm.click();
    await expect(page).toHaveURL(/\/groups$/);
    await expect(page.getByRole('link', { name: groupName })).toHaveCount(0);
  });

  test('an administrator creates a token for a service account, shown once, and revokes it', async ({
    page,
    context,
  }) => {
    const seed = await openSeed();
    const name = `e2e-robot-${uniqueSuffix()}`;
    let robotId: string;
    try {
      robotId = await seedServiceAccount(seed, name);
    } finally {
      await seed.close();
    }
    // A fresh confirmation, so the dialog does not ask (the service requires one every time).
    await signInAs(context, E2E_ADMIN.username, { reauthenticated: true });
    await page.goto(`/users/${robotId}`);
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
    await expect(
      page.getByText('Create a token for the client that runs as this service account.'),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Create token' }).click();
    const dialog = page.getByRole('dialog', { name: `Create token for ${name}` });
    await dialog.getByLabel('Name').fill('nightly backup');
    // Tokens without expiry are off by default: no such choice.
    await expect(dialog.getByText('Never expires')).toHaveCount(0);
    await dialog.getByText('Read only').click();
    await dialog.getByRole('button', { name: 'Create token' }).click();

    const created = page.getByRole('dialog', { name: 'Token created' });
    await expect(created).toBeVisible();
    await created.getByRole('button', { name: 'Show token' }).click();
    const plaintext = ((await created.getByLabel('Your new token').textContent()) ?? '').trim();
    expect(plaintext).toMatch(/^zmcp_pat_[A-Za-z0-9_-]{24}_[A-Za-z0-9_-]{43}$/);
    await created.getByRole('button', { name: 'I have stored it' }).click();
    await expect(created).toBeHidden();

    // The token works as the service account (no grants yet: an unknown server is a 404, not 401).
    const response = await viaProxy(`${PUBLIC_ORIGIN}/mcp/no-such-server`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintext}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(404);

    // Listed without its secret, then revoked.
    const row = page.getByRole('row').filter({ hasText: 'nightly backup' });
    await expect(row).toContainText('up to read');
    expect(await page.content()).not.toContain(plaintext);
    await row.getByRole('button', { name: 'Revoke token nightly backup' }).click();
    await page
      .getByRole('alertdialog', { name: /Revoke/ })
      .getByRole('button', { name: 'Revoke token' })
      .click();
    await expect(row).toContainText('Revoked');
    const after = await viaProxy(`${PUBLIC_ORIGIN}/mcp/no-such-server`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintext}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(after.status).toBe(401);
  });
});
