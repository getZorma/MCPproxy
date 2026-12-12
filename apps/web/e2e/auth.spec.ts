import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { createSecretBox, loadMasterKey } from '@zorma/auth';
import { createDb, createPool, users } from '@zorma/db';
import { parseConfig, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { createServices, type UserActor } from '../lib/server/services';
import { startHttpsApp, type HttpsApp } from './https-app';
import { Authenticator } from './support';

/**
 * First-run setup, mandatory authenticator enrollment, sign-in with a TOTP code, a rejected code
 * and a recovery code, driven in a real browser against the production build with an empty
 * database (see `https-app.ts`). One app and one account for the whole file; the tests build on
 * each other.
 */
test.describe.configure({ mode: 'serial', timeout: 120_000 });

const USERNAME = 'first-admin';
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'another long passphrase 2026';

let app: HttpsApp;
let page: Page;
/** The first admin's authenticator app; it hands out every code once. */
let authenticator: Authenticator;
let recoveryCodes: string[] = [];
const problems: string[] = [];

/** Collects console errors and CSP violations of a page into `problems`. */
async function watch(target: Page) {
  await target.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      console.error(
        `CSP ${event.violatedDirective} ${event.sourceFile}:${event.lineNumber} sample=${event.sample}`,
      );
    });
  });
  target.on('console', (message) => {
    // The 404 of a page that does not exist is the expected answer in a test.
    if (message.text().includes('status of 404')) return;
    if (message.type() === 'error' || message.type() === 'warning') {
      problems.push(`${target.url()} console.${message.type()}: ${message.text().slice(0, 160)}`);
    }
  });
  target.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  app = await startHttpsApp();
  const context = await browser.newContext({ baseURL: app.origin, ignoreHTTPSErrors: true });
  page = await context.newPage();
  await watch(page);
});

test.afterAll(async () => {
  await app?.stop();
});

async function signInPassword(password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('Username').fill(USERNAME);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/**
 * Signs in with a password up to the second-factor prompt. A recent failure locks the account
 * for a moment, so this retries; a slow answer is waited for, never submitted twice.
 */
async function reachSecondFactor(password = PASSWORD) {
  let submitted = false;
  await expect(async () => {
    // A previous step may have left the browser on the code prompt: always submit once.
    if (!submitted || !/\/login\/verify$/.test(page.url())) {
      submitted = true;
      await signInPassword(password);
    }
    await expect(page).toHaveURL(/\/login\/verify$/, { timeout: 5_000 });
  }).toPass({ intervals: [1_000, 2_000, 3_000], timeout: 45_000 });
}

/** Submits a second-factor code; a failed attempt locks the account briefly, so retry. */
async function submitTotp(expectedUrl: RegExp) {
  const code = await authenticator.next();
  await expect(async () => {
    if (!expectedUrl.test(page.url())) {
      await page.getByRole('textbox', { name: 'Authentication code' }).fill(code);
    }
    await expect(page).toHaveURL(expectedUrl, { timeout: 5_000 });
  }).toPass({ intervals: [1_000, 2_000, 3_000], timeout: 45_000 });
}

async function signOut() {
  await page.getByRole('button', { name: /first-admin/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
}

/** Tests share one browser; a signed-in one has to leave before the sign-in page is shown. */
async function ensureSignedOut() {
  await page.goto('/me/profile');
  if (/\/me\/profile$/.test(page.url())) await signOut();
}

test('the login page leads to first-run setup, and setup checks its input', async () => {
  await page.goto('/login');
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole('heading', { name: 'First-run setup' })).toBeVisible();

  const fill = async (code: string, password: string, repeat: string) => {
    await page.getByLabel('Setup code').fill(code);
    await page.getByLabel('Administrator username').fill(USERNAME);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByLabel('Repeat password').fill(repeat);
    await page.getByRole('button', { name: 'Create administrator' }).click();
  };

  await fill('AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-A', PASSWORD, PASSWORD);
  await expect(page.getByText('This setup code is not correct.')).toBeVisible();

  await fill(app.setupCode, PASSWORD, `${PASSWORD}x`);
  await expect(page.getByText('The passwords do not match.')).toBeVisible();

  await fill(app.setupCode, 'short', 'short');
  await expect(page.getByText('Use at least 12 characters.')).toBeVisible();
});

test('setup creates the administrator and enforces authenticator enrollment', async () => {
  await page.goto('/setup');
  await page.getByLabel('Setup code').fill(app.setupCode);
  await page.getByLabel('Administrator username').fill(USERNAME);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Repeat password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create administrator' }).click();

  await expect(page).toHaveURL(/\/login\/enroll$/);
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
  const first = ((await page.getByLabel('Setup key', { exact: true }).textContent()) ?? '').trim();
  expect(first).toMatch(/^[A-Z2-7]{32}$/);

  // A pending login cannot reach the dashboard.
  await page.goto('/me/profile');
  await expect(page).toHaveURL(/\/login\/enroll$/);
  const setupKey = async () =>
    ((await page.getByLabel('Setup key', { exact: true }).textContent()) ?? '').trim();
  // Visiting the page again shows the same, still unconfirmed secret (the QR code stays valid).
  expect(await setupKey()).toBe(first);
  // Only "Start over" replaces it.
  await page.getByRole('button', { name: 'Start over with a new key' }).click();
  await expect(page).toHaveURL(/\/login\/enroll$/);
  await expect.poll(setupKey).not.toBe(first);
  const again = await setupKey();
  expect(again).toMatch(/^[A-Z2-7]{32}$/);
  authenticator = new Authenticator(again);

  // A wrong code is refused, the right one shows the recovery codes once.
  await page.getByLabel('Authentication code').fill('000000');
  await page.getByRole('button', { name: 'Confirm and continue' }).click();
  await expect(page.getByText('That code is not correct.')).toBeVisible();

  const code = await authenticator.next();
  const codesList = page.getByRole('list', { name: 'Recovery codes' });
  await expect(async () => {
    if (!(await codesList.isVisible())) {
      await page.getByLabel('Authentication code').fill(code);
      await page.getByRole('button', { name: 'Confirm and continue' }).click();
    }
    await expect(codesList).toBeVisible({ timeout: 10_000 });
  }).toPass({ intervals: [1_000, 2_000], timeout: 45_000 });

  recoveryCodes = await page
    .getByRole('list', { name: 'Recovery codes' })
    .getByRole('listitem')
    .allTextContents();
  expect(recoveryCodes).toHaveLength(10);
  for (const code of recoveryCodes) expect(code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
  // The codes are shown on the page only, never in the address.
  expect(page.url()).not.toContain(recoveryCodes[0]!);

  await page.getByRole('button', { name: 'I saved them' }).click();
  await expect(page).toHaveURL(/\/servers$/); // administrators land on the server list
});

test('setup is gone once an administrator exists', async () => {
  const response = await page.goto('/setup');
  expect(response?.status()).toBe(404);
});

test('sign-in needs the second factor, and a wrong code is refused', async () => {
  await ensureSignedOut();

  await signInPassword('not the password');
  await expect(page.getByText('Username, password or code is not correct.')).toBeVisible();

  await reachSecondFactor();

  // Still signed out: the dashboard bounces back to the code prompt.
  await page.goto('/me/profile');
  await expect(page).toHaveURL(/\/login\/verify$/);

  await page.getByRole('textbox', { name: 'Authentication code' }).fill('123456');
  await expect(page.getByText('Username, password or code is not correct.')).toBeVisible();

  await submitTotp(/\/servers$/);

  await page.goto('/me/profile');
  await expect(page.getByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
  await expect(page.getByText(USERNAME, { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Administrator', { exact: true })).toBeVisible();
});

test('a recovery code signs in exactly once', async () => {
  const [first] = recoveryCodes;
  await ensureSignedOut();

  const signInWithRecoveryCode = async (code: string) => {
    await reachSecondFactor();
    await page.getByRole('button', { name: 'Use a recovery code instead' }).click();
    await page.getByLabel('Recovery code').fill(code);
    await page.getByRole('button', { name: 'Verify' }).click();
  };

  await signInWithRecoveryCode(first!);
  await expect(page).toHaveURL(/\/me\/security\?notice=recovery-used$/);
  await expect(page.getByText('You signed in with a recovery code')).toBeVisible();
  await expect(page.getByText('9 of 10 recovery codes left')).toBeVisible();

  await signOut();
  await signInWithRecoveryCode(first!);
  await expect(page.getByText('Username, password or code is not correct.')).toBeVisible();
  await expect(page).toHaveURL(/\/login\/verify$/);
});

test('the password can be changed, and the new one signs in', async () => {
  // Back in with another recovery code (the account may still be locked for a second).
  await reachSecondFactor();
  await page.getByRole('button', { name: 'Use a recovery code instead' }).click();
  await page.getByLabel('Recovery code').fill(recoveryCodes[1]!);
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(/\/me\/security/);

  await page.getByLabel('Current password').fill('not the password');
  await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
  await page.getByLabel('Repeat new password').fill(NEW_PASSWORD);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText('The current password is not correct.')).toBeVisible();

  // The wrong current password started the account's short throttle (1 s): retry until it passed.
  await expect(async () => {
    await page.getByLabel('Current password').fill(PASSWORD);
    await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel('Repeat new password').fill(NEW_PASSWORD);
    await page.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByText('Password changed')).toBeVisible({ timeout: 5_000 });
  }).toPass({ intervals: [1_000, 2_000, 3_000], timeout: 45_000 });

  await expect(page.getByText('This session')).toBeVisible();
  await signOut();

  // The old password no longer works; the new one reaches the second factor.
  await signInPassword(PASSWORD);
  await expect(page.getByText('Username, password or code is not correct.')).toBeVisible();
  await reachSecondFactor(NEW_PASSWORD);
});

test('an unknown invitation link says so', async () => {
  await page.goto('/invite/not-a-real-token');
  await expect(page.getByRole('heading', { name: 'Invitation not valid' })).toBeVisible();
});

test('an invited user sets a password, enrolls, and regenerates recovery codes', async ({
  browser,
}) => {
  // The invitation is created through the services, as the users page will do.
  const url = app.databaseUrl;
  const pool = createPool(url, { connectionLimit: 2 });
  let invitePath: string;
  try {
    const db = createDb(pool);
    const services = createServices({
      config: parseConfig({
        DATABASE_URL: url,
        PUBLIC_BASE_URL: app.origin,
        MASTER_KEY_FILE: process.env.ZORMA_E2E_MASTER_KEY_FILE!,
      }),
      db,
      pool,
      secretBox: createSecretBox({
        current: await loadMasterKey(process.env.ZORMA_E2E_MASTER_KEY_FILE!),
      }),
    });
    const [row] = await db.select({ id: users.id }).from(users).where(eq(users.username, USERNAME));
    const admin: UserActor = {
      kind: 'user',
      userId: row!.id as UserId,
      username: USERNAME,
      role: 'admin',
      ip: null,
      requestId: 'e2e-seed',
    };
    const created = await services.users.createUser(admin, {
      username: 'carol-e2e',
      role: 'user',
      kind: 'human',
    });
    if (!created.ok || !created.value.invite) throw new Error('could not create the invitation');
    invitePath = `/invite/${created.value.invite.token}`;
  } finally {
    await pool.end();
  }

  const context = await browser.newContext({ baseURL: app.origin, ignoreHTTPSErrors: true });
  const carol = await context.newPage();
  await watch(carol);
  const password = 'sunny harbor lantern 5150';

  await carol.goto(invitePath);
  await expect(carol.getByText('carol-e2e')).toBeVisible();
  await carol.getByLabel('Password', { exact: true }).fill(password);
  await carol.getByLabel('Repeat password').fill(`${password}!`);
  await carol.getByRole('button', { name: 'Set password and continue' }).click();
  await expect(carol.getByText('The passwords do not match.')).toBeVisible();
  // A rejected submission clears the password fields.
  await carol.getByLabel('Password', { exact: true }).fill(password);
  await carol.getByLabel('Repeat password').fill(password);
  await carol.getByRole('button', { name: 'Set password and continue' }).click();

  // Straight on to the authenticator step, signed in as far as the password goes.
  await expect(carol).toHaveURL(/\/login\/enroll$/);
  const carolSecret = (
    (await carol.getByLabel('Setup key', { exact: true }).textContent()) ?? ''
  ).trim();
  const carolApp = new Authenticator(carolSecret);
  await carol.getByLabel('Authentication code').fill(await carolApp.next());
  await carol.getByRole('button', { name: 'Confirm and continue' }).click();
  await expect(carol.getByRole('list', { name: 'Recovery codes' })).toBeVisible();
  const firstCodes = await carol
    .getByRole('list', { name: 'Recovery codes' })
    .getByRole('listitem')
    .allTextContents();
  expect(firstCodes).toHaveLength(10);
  await carol.getByRole('button', { name: 'I saved them' }).click();
  await expect(carol).toHaveURL(/\/me\/servers$/); // everyone but administrators

  // The link works once.
  await carol.goto(invitePath);
  await expect(carol.getByRole('heading', { name: 'Invitation not valid' })).toBeVisible();

  // Regenerating needs a fresh password + code, then shows new codes once.
  await carol.goto('/me/security');
  await expect(carol.getByText('10 of 10 recovery codes left')).toBeVisible();
  await carol.getByRole('button', { name: /Regenerate codes/ }).click();
  await carol.getByRole('button', { name: 'Generate new codes' }).click();
  const dialog = carol.getByRole('dialog', { name: /Confirm it/ });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Password').fill(password);
  await dialog.getByRole('textbox', { name: 'Authentication code' }).fill(await carolApp.next());
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(carol.getByRole('list', { name: 'Recovery codes' })).toBeVisible();
  const newCodes = await carol
    .getByRole('list', { name: 'Recovery codes' })
    .getByRole('listitem')
    .allTextContents();
  expect(newCodes).toHaveLength(10);
  expect(newCodes.filter((code) => firstCodes.includes(code))).toEqual([]);
  await carol.getByRole('button', { name: 'I saved them' }).click();
  await expect(carol.getByText('10 of 10 recovery codes left')).toBeVisible();

  // Sessions: this one is listed and cannot be signed out from its own list.
  await expect(carol.getByText('This session')).toBeVisible();
  await carol.getByRole('button', { name: /Sign out everywhere/ }).click();
  await carol.getByRole('button', { name: 'Sign out everywhere' }).last().click();
  await expect(carol).toHaveURL(/\/login$/);
  await context.close();
});

test('the operator recovers the only administrator with admin-recover and the issued link', async () => {
  // The first admin is the only administrator, still signed in up to the code prompt.
  const run = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL('../../../packages/core/src/cli/admin-main.ts', import.meta.url)),
      'admin-recover',
      USERNAME,
    ],
    {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DATABASE_URL: app.databaseUrl,
        PUBLIC_BASE_URL: app.origin,
        MASTER_KEY_FILE: process.env.ZORMA_E2E_MASTER_KEY_FILE!,
      },
    },
  );
  const link = new RegExp(`${app.origin.replace(/[.]/g, '\\.')}(/invite/[A-Za-z0-9_-]{43})`).exec(
    run.stdout,
  );
  expect(link, run.stdout).not.toBeNull();
  expect(run.stdout).toContain('valid until');

  // The pending login was ended with every other session.
  await page.goto('/me/profile');
  await expect(page).toHaveURL(/\/login$/);

  await page.goto(link![1]!);
  await expect(page.getByText(USERNAME)).toBeVisible();
  const recovered = 'recovered passphrase 8080';
  await page.getByLabel('Password', { exact: true }).fill(recovered);
  await page.getByLabel('Repeat password').fill(recovered);
  await page.getByRole('button', { name: 'Set password and continue' }).click();

  // A new authenticator, as at the first sign-in; the old one is gone.
  await expect(page).toHaveURL(/\/login\/enroll$/);
  const secret = ((await page.getByLabel('Setup key', { exact: true }).textContent()) ?? '').trim();
  expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  authenticator = new Authenticator(secret);
  await page.getByLabel('Authentication code').fill(await authenticator.next());
  await page.getByRole('button', { name: 'Confirm and continue' }).click();
  await expect(page.getByRole('list', { name: 'Recovery codes' })).toBeVisible();
  await page.getByRole('button', { name: 'I saved them' }).click();
  await expect(page).toHaveURL(/\/servers$/);

  // The link works once, and the event is in the admin audit log.
  await page.goto(link![1]!);
  await expect(page.getByRole('heading', { name: 'Invitation not valid' })).toBeVisible();
  await page.goto('/audit?tab=admin-events');
  await expect(page.getByText('user.admin_recovery').first()).toBeVisible();
});

test('no page logged a console error or a CSP violation', () => {
  expect(problems).toEqual([]);
});
