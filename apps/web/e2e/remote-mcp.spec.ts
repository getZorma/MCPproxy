import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  FAKE_MCP_TOKEN,
  startFakeRemoteMcp,
  type FakeRemoteMcp,
} from '@zorma/connector-remote-mcp/testing';
import { startFakeOAuthServer, type FakeOAuthServer } from '@zorma/core/testing';
import type { InstanceId } from '@zorma/shared';
import type { UserActor } from '../lib/server/services';
import { signInAs, viaProxy } from './browser';
import { openSeed, seedServiceAccount, uniqueSuffix, value, type Seed } from './seed';
import { DIRECT, E2E_ADMIN, PUBLIC_HOST, PUBLIC_ORIGIN } from './support';

/**
 * A remote MCP server behind the gateway (connector `remote-mcp`): the dashboard path that adds
 * one, and a real MCP session through `/mcp/<slug>` of the production build. The upstream is the
 * fake remote MCP server, started in this worker.
 */
test.describe('remote MCP servers: add in the dashboard', () => {
  let fake: FakeRemoteMcp;
  // Unique per attempt: slugs are never reused, and a retry runs against the same database.
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  const name = `Remote tools ${suffix}`;
  const slug = `remote-tools-${suffix}`;

  test.beforeAll(async () => {
    fake = await startFakeRemoteMcp();
  });
  test.afterAll(async () => {
    await fake?.close();
  });

  test('adds a server with an access token, and shows it as passed through', async ({
    page,
    context,
  }) => {
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    await signInAs(context, E2E_ADMIN.username);

    // Wizard: connector, then the purpose-built form.
    await page.goto('/servers/new');
    await page.getByRole('button', { name: /Remote MCP server/ }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await expect(page.getByLabel('Slug')).toHaveValue(slug);
    await page.getByLabel('MCP endpoint URL').fill(fake.url);
    await page.getByLabel('Token', { exact: true }).fill(FAKE_MCP_TOKEN);
    await page.getByRole('button', { name: 'Continue to connection test' }).click();

    // The system trust store does not know the fake server's CA: pin the certificate it shows.
    await expect(page.getByTestId('tls-failure-actions')).toBeVisible();
    await page.getByRole('button', { name: 'Pin this certificate' }).click();
    await expect(page.getByTestId('probe-summary')).not.toHaveText('The connection test failed.');
    await expect(page.getByRole('button', { name: 'Create server' })).toBeEnabled();
    await page.getByRole('button', { name: 'Create server' }).click();

    await expect(page).toHaveURL(new RegExp(`/servers/new/done\\?slug=${slug}$`));
    await expect(page.getByTestId('endpoint')).toHaveText(`${PUBLIC_ORIGIN}/mcp/${slug}`);

    // The connection test spoke to the upstream with the configured credential only.
    expect(fake.requests.length).toBeGreaterThan(0);
    for (const request of fake.requests) {
      expect(request.headers.authorization).toBe(`Bearer ${FAKE_MCP_TOKEN}`);
      expect(request.headers.cookie).toBeUndefined();
    }

    const tabs = page.getByRole('navigation', { name: 'Server sections' });

    // Tools: no catalogue and no switches, but the remote server can be asked what it offers.
    await page.goto(`/servers/${slug}/overview`);
    await expect(page.getByText('passed through').first()).toBeVisible();
    await tabs.getByRole('link', { name: 'Tools' }).click();
    await expect(
      page.getByText('There is no list of tools here and nothing to switch on or off.'),
    ).toBeVisible();
    await expect(page.getByRole('switch')).toHaveCount(0);
    await page.getByRole('button', { name: 'Check the remote server' }).click();
    await expect(page.getByTestId('remote-facts')).toContainText('fake-remote-mcp');

    // Settings and access render for this kind of server.
    await tabs.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByLabel('MCP endpoint URL')).toHaveValue(fake.url);
    await tabs.getByRole('link', { name: 'Access' }).click();
    await expect(page).toHaveURL(new RegExp(`/servers/${slug}/access`));

    // The stored token is never sent back to the browser.
    expect(await page.content()).not.toContain(FAKE_MCP_TOKEN);
    expect(problems).toEqual([]);
  });
});

test.describe('remote MCP servers: MCP over HTTP against the production build', () => {
  let fake: FakeRemoteMcp;
  let seed: Seed;
  let token: string;
  let instanceId: InstanceId;
  // Set per worker in beforeAll: every worker creates its own server, slugs are never reused.
  let slug = '';

  test.beforeAll(async () => {
    fake = await startFakeRemoteMcp();
    seed = await openSeed();
    const { services, admin } = seed;
    const suffix = uniqueSuffix();
    slug = `remote-e2e-${suffix}`;
    const username = `remote-${suffix}`;
    const userId = await seedServiceAccount(seed, username);
    const instance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'remote-mcp',
        slug,
        displayName: 'E2E remote server',
        config: { baseUrl: fake.url, auth: 'token' },
        secrets: { token: FAKE_MCP_TOKEN },
        tls: fake.tls('custom_ca'),
        reauthenticated: false,
      }),
    );
    instanceId = instance.id;
    // A passed-through server is all or nothing: only a whole-server grant opens it.
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId },
        scope: { kind: 'instance' },
        confirmSlug: slug,
        reauthenticated: true,
      }),
    );
    const actor: UserActor = { ...admin, userId, username, role: 'user' };
    token = value(
      await services.tokens.create(actor, { name: 'e2e', reauthenticated: true }),
    ).plaintext;
  });

  test.afterAll(async () => {
    await fake?.close();
    await seed?.close();
  });

  test('the official client lists and calls the remote tools; only the credential is swapped', async () => {
    const client = new Client({ name: 'playwright', version: '1.0.0' }, { logger: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_ORIGIN}/mcp/${slug}`), {
      fetch: viaProxy,
      authProvider: { token: async () => token },
    });
    await client.connect(transport);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toContain('echo');

      const result = await client.callTool({ name: 'echo', arguments: { text: 'through' } });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result.content)).toContain('through');
    } finally {
      await client.close();
    }

    // The upstream saw its own credential on every request and never the gateway token.
    expect(fake.received({ rpcMethod: 'tools/call' })).toHaveLength(1);
    for (const request of fake.requests) {
      expect(request.headers.authorization).toBe(`Bearer ${FAKE_MCP_TOKEN}`);
      expect(JSON.stringify(request.headers)).not.toContain(token);
    }

    // The call went through the server's real audit sink, unclassified.
    const audited = value(
      await seed.services.auditLog.listToolCalls(
        { kind: 'system', username: 'e2e', requestId: 'e2e' },
        { instanceId },
      ),
    );
    expect(audited.items.map((r) => [r.toolName, r.risk, r.decision, r.outcome])).toEqual([
      ['echo', null, 'allow', 'ok'],
    ]);
  });

  test('a token capped below destructive gets the same 404 as an unknown server', async ({
    request,
  }) => {
    const { services, admin } = seed;
    const suffix = uniqueSuffix();
    const username = `remote-capped-${suffix}`;
    const userId = await seedServiceAccount(seed, username);
    value(
      await services.grants.createGrant(admin, {
        instanceId,
        subject: { kind: 'user', userId },
        scope: { kind: 'instance' },
        confirmSlug: slug,
        reauthenticated: true,
      }),
    );
    const actor: UserActor = { ...admin, userId, username, role: 'user' };
    const capped = value(
      await services.tokens.create(actor, {
        name: 'read only',
        maxRisk: 'read',
        reauthenticated: true,
      }),
    ).plaintext;

    const call = (path: string) =>
      request.post(`${DIRECT}${path}`, {
        headers: {
          Host: PUBLIC_HOST,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${capped}`,
        },
        data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
    const before = fake.requests.length;
    const denied = await call(`/mcp/${slug}`);
    const unknown = await call(`/mcp/no-such-server-${suffix}`);
    expect(denied.status()).toBe(404);
    expect(unknown.status()).toBe(404);
    expect(await denied.text()).toBe(await unknown.text());
    expect(fake.requests.length).toBe(before);
  });
});

test.describe('remote MCP servers: OAuth 2 authorization in the dashboard', () => {
  let fake: FakeOAuthServer;
  let seed: Seed;
  let token: string;
  let slug = '';

  test.beforeAll(async () => {
    // The fake is the authorization server and the protected MCP endpoint in one.
    fake = await startFakeOAuthServer();
    seed = await openSeed();
    const { services, admin } = seed;
    const suffix = uniqueSuffix();
    slug = `remote-oauth-${suffix}`;
    const username = `remote-oauth-${suffix}`;
    const userId = await seedServiceAccount(seed, username);
    const instance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'remote-mcp',
        slug,
        displayName: 'E2E remote server with OAuth',
        config: { baseUrl: fake.mcpUrl, auth: 'oauth' },
        secrets: {},
        tls: fake.tls(),
        reauthenticated: false,
      }),
    );
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId },
        scope: { kind: 'instance' },
        confirmSlug: slug,
        reauthenticated: true,
      }),
    );
    const actor: UserActor = { ...admin, userId, username, role: 'user' };
    token = value(
      await services.tokens.create(actor, { name: 'e2e', reauthenticated: true }),
    ).plaintext;
  });

  test.afterAll(async () => {
    await fake?.stop();
    await seed?.close();
  });

  const callThroughGateway = (request: APIRequestContext) =>
    request.post(`${DIRECT}/mcp/${slug}`, {
      headers: {
        Host: PUBLIC_HOST,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });

  test('authorizes through the provider and back, then serves requests with the issued token', async ({
    page,
    context,
    request,
  }) => {
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));

    // Not authorized yet: the gateway says so without passing anything on.
    expect((await callThroughGateway(request)).status()).toBe(503);

    // The fake has no login page: approve the request the browser arrives with and send it back,
    // like the provider would after the user agreed.
    let callbackUrl = '';
    await page.route(`${fake.issuer}/authorize**`, async (route) => {
      const approved = fake.approve(route.request().url());
      const back = new URL(approved.redirectUri);
      back.searchParams.set('code', approved.code);
      back.searchParams.set('state', approved.state);
      if (approved.iss) back.searchParams.set('iss', approved.iss);
      callbackUrl = back.toString();
      await route.fulfill({ status: 302, headers: { location: callbackUrl } });
    });

    // Starting an authorization needs a fresh confirmation of password and code.
    await signInAs(context, E2E_ADMIN.username, { reauthenticated: true });
    await page.goto(`/servers/${slug}/settings`);
    await expect(page.getByText('Not authorized').first()).toBeVisible();
    await page.getByRole('button', { name: 'Authorize', exact: true }).click();

    // Provider → callback → back on the settings page with the outcome.
    await expect(page.getByTestId('oauth-notice')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/servers/${slug}/settings`));
    expect(new URL(callbackUrl).origin + new URL(callbackUrl).pathname).toBe(
      `${PUBLIC_ORIGIN}/oauth/upstream/callback`,
    );
    await expect(page.getByRole('button', { name: 'Authorize again' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();

    // The gateway now sends the token the provider issued, never its own.
    const answer = await callThroughGateway(request);
    expect(answer.status()).toBe(200);
    expect(fake.mcpTokens.length).toBeGreaterThan(0);
    for (const sent of fake.mcpTokens) {
      expect(fake.isAccessToken(sent)).toBe(true);
      expect(sent).not.toBe(token);
    }

    // The same redirect cannot be used twice.
    await page.goto(callbackUrl);
    await expect(page).toHaveURL(/oauth=failed|\/settings/);
    await page.goto(`/servers/${slug}/settings`);
    await expect(page.getByRole('button', { name: 'Authorize again' })).toBeVisible();

    // No token material in the page.
    const html = await page.content();
    for (const sent of fake.mcpTokens) expect(html).not.toContain(sent);
    expect(problems).toEqual([]);
  });
});
