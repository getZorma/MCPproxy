import { expect, test, type Page } from '@playwright/test';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { newDashboardContext, signInWithSession, watchPage } from './browser';
import {
  openSeed,
  openSession,
  seedHuman,
  uniqueSuffix,
  value,
  type Seed,
  type SeededUser,
} from './seed';
import { PUBLIC_ORIGIN } from './support';

/**
 * Every dashboard page, as an administrator and as a plain user, in light and dark: it answers
 * 200, has exactly one `<h1>`, and logs no error and no Content Security Policy violation
 * (no eval, no style sheets without the nonce, among others). The sidebar entries and the server tabs are followed
 * as links, so a navigation entry without a page fails here.
 */
test.describe('every page renders cleanly', () => {
  test.describe.configure({ timeout: 120_000 });

  let fake: FakePve;
  let seed: Seed;
  let user: SeededUser;
  let slug: string;
  let groupId: string;

  test.beforeAll(async () => {
    fake = await startFakePve();
    seed = await openSeed();
    const { services, admin } = seed;
    const suffix = uniqueSuffix();
    user = await seedHuman(seed, `pages-user-${suffix}`);
    const group = value(await services.groups.createGroup(admin, { name: `pages-${suffix}` }));
    groupId = group.id;
    value(await services.groups.addMember(admin, group.id, user.id));
    slug = `pages-${suffix}`;
    const instance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'proxmox',
        slug,
        displayName: 'Pages cluster',
        config: { baseUrl: fake.url },
        secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
        tls: fake.tls('custom_ca'),
        reauthenticated: false,
      }),
    );
    for (const subject of [
      { kind: 'user' as const, userId: admin.userId },
      { kind: 'group' as const, groupId: group.id },
    ]) {
      value(
        await services.grants.createGrant(admin, {
          instanceId: instance.id,
          subject,
          scope: { kind: 'risk', maxRisk: 'read' },
          reauthenticated: false,
        }),
      );
    }
  });

  test.afterAll(async () => {
    await fake?.close();
    await seed?.close();
  });

  /** Visits `path` and checks status, the single page heading and (via `watchPage`) the log. */
  async function visit(page: Page, path: string): Promise<void> {
    const response = await page.goto(path);
    expect(response?.status(), `${path} status`).toBe(200);
    await expect(page.getByRole('heading', { level: 1 }), `${path} heading`).toHaveCount(1);
    // Client components are hydrated (and any client-side violation is reported) once the
    // network is idle; a page that keeps polling would fail here, none should.
    await page.waitForLoadState('networkidle');
  }

  async function linksIn(page: Page, navigation: string): Promise<string[]> {
    const nav = page.getByRole('navigation', { name: navigation });
    const hrefs = await nav
      .getByRole('link')
      .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
    expect(hrefs.length, `links in ${navigation}`).toBeGreaterThan(0);
    return hrefs;
  }

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`administrator, ${colorScheme}`, async ({ browser }) => {
      const context = await newDashboardContext(browser, { colorScheme });
      await signInWithSession(context, await openSession(seed.db, seed.admin.userId));
      const page = await context.newPage();
      const { problems } = await watchPage(page);

      await visit(page, '/servers');
      const nav = await linksIn(page, 'Main');
      for (const href of nav) await visit(page, href);

      await visit(page, `/servers/${slug}/overview`);
      for (const href of await linksIn(page, 'Server sections')) await visit(page, href);
      await visit(page, `/servers/${slug}/access?new=1&self=1`);
      await expect(page.getByRole('dialog', { name: 'Add grant' })).toBeVisible();

      // The creation wizard: connector choice, then the form; and its result page.
      await visit(page, '/servers/new');
      await page.getByRole('button', { name: /Proxmox VE/ }).click();
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(page.getByLabel('Base URL')).toBeVisible();
      await visit(page, `/servers/new/done?slug=${slug}`);

      await visit(page, `/users/${user.id}`);
      await visit(page, `/groups/${groupId}`);
      await visit(page, '/audit?tab=admin-events');
      await visit(page, `/me/connect?server=${slug}`);

      expect(problems).toEqual([]);
      await context.close();
    });

    test(`user, ${colorScheme}`, async ({ browser }) => {
      const context = await newDashboardContext(browser, { colorScheme });
      await signInWithSession(context, await openSession(seed.db, user.id));
      const page = await context.newPage();
      const { problems } = await watchPage(page);

      await visit(page, '/me/servers');
      const nav = await linksIn(page, 'Main');
      expect(nav.filter((href) => !href.startsWith('/me/'))).toEqual([]);
      for (const href of nav) await visit(page, href);
      await visit(page, `/me/connect?server=${slug}`);

      // Administration pages do not exist for users.
      for (const path of ['/servers', `/servers/${slug}/overview`, '/users', '/audit']) {
        expect((await page.goto(path))?.status(), path).toBe(404);
      }

      expect(problems).toEqual([]);
      await context.close();
    });
  }

  test('signed out: the sign-in page', async ({ page }) => {
    const { problems } = await watchPage(page);
    const response = await page.goto(`${PUBLIC_ORIGIN}/login`);
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    expect(problems).toEqual([]);
  });
});
