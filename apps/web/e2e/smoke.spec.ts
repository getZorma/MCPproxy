import { expect, test } from '@playwright/test';
import { DIRECT, proxied, PUBLIC_ORIGIN } from './support';

test.describe('dashboard page', () => {
  test('renders under the CSP without console errors or violations', async ({ page }) => {
    const problems: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') {
        problems.push(`console.${message.type()}: ${message.text()}`);
      }
    });
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    page.on('requestfailed', (request) =>
      problems.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`),
    );
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        console.error(
          `CSP violation: ${event.violatedDirective} blocked ${event.blockedURI || 'inline'} ${event.sample}`,
        );
      });
    });

    const response = await page.goto('/login');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // Hydration must work under the policy: the theme button is interactive client code.
    const toggle = page.getByRole('button', { name: /Theme:/ });
    await expect(toggle).toHaveText('Theme: system');
    await toggle.click();
    await expect(toggle).toHaveText('Theme: light');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    expect(problems).toEqual([]);
  });

  test('sends the security headers and a fresh nonce per request', async ({ request }) => {
    const first = await request.get(`${DIRECT}/login`, { headers: proxied() });
    const second = await request.get(`${DIRECT}/login`, { headers: proxied() });
    expect(first.status()).toBe(200);

    const csp = first.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    const nonceOf = (value: string) => /'nonce-([^']+)'/.exec(value)?.[1];
    expect(nonceOf(csp)).toBeTruthy();
    expect(nonceOf(csp)).not.toBe(nonceOf(second.headers()['content-security-policy'] ?? ''));

    // Every script tag of the page carries the nonce of the policy.
    const html = await first.text();
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toContain(`nonce="${nonceOf(csp)}"`);

    expect(first.headers()['x-content-type-options']).toBe('nosniff');
    expect(first.headers()['referrer-policy']).toBe('no-referrer');
    expect(first.headers()['cache-control']).toBe('no-store');
    expect(first.headers()['x-powered-by']).toBeUndefined();
  });
});

test.describe('sessions', () => {
  test('a protected page without a session cookie redirects to /login', async ({ request }) => {
    const response = await request.get(`${DIRECT}/`, { headers: proxied(), maxRedirects: 0 });
    expect(response.status()).toBe(303);
    expect(response.headers()['location']).toBe(`${PUBLIC_ORIGIN}/login`);
    expect(response.headers()['cache-control']).toBe('no-store');
  });

  test('an invalid session cookie still ends on the login page', async ({ request }) => {
    const response = await request.get(`${DIRECT}/`, {
      headers: proxied({ Cookie: `__Host-zorma_session=${'x'.repeat(43)}` }),
      maxRedirects: 0,
    });
    expect(response.status()).toBe(307);
    expect(response.headers()['location']).toMatch(/\/login$/);
  });

  test('every dashboard response carries a server-generated request id', async ({ request }) => {
    const response = await request.get(`${DIRECT}/login`, {
      headers: proxied({ 'X-Request-Id': 'client-chosen' }),
    });
    expect(response.headers()['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

test.describe('health', () => {
  test('live answers without a database', async ({ request }) => {
    const response = await request.get(`${DIRECT}/api/health/live`);
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(response.headers()['cache-control']).toBe('no-store');
  });

  test('ready answers once the database is reachable', async ({ request }) => {
    const response = await request.get(`${DIRECT}/api/health/ready`);
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  test('is reachable by orchestrators that do not send the public Host', async ({ request }) => {
    const response = await request.get(`${DIRECT}/api/health/live`, {
      headers: { Host: 'localhost' },
    });
    expect(response.status()).toBe(200);
  });
});

test.describe('/mcp edge behaviour', () => {
  test('POST without a token is 401 with WWW-Authenticate', async ({ request }) => {
    const response = await request.post(`${DIRECT}/mcp/x`, {
      headers: proxied({ 'Content-Type': 'application/json' }),
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(response.status()).toBe(401);
    expect(response.headers()['www-authenticate']).toMatch(/^Bearer\b/);
  });

  test('GET without a token is 401 (GET is served for passthrough instances only)', async ({
    request,
  }) => {
    const response = await request.get(`${DIRECT}/mcp/x`, { headers: proxied() });
    expect(response.status()).toBe(401);
  });
});

test.describe('dashboard request filtering', () => {
  test('a POST without Origin is rejected', async ({ request }) => {
    const response = await request.post(`${DIRECT}/login`, { headers: proxied(), data: 'a=b' });
    expect(response.status()).toBe(403);
  });

  test('a POST with a foreign or opaque Origin is rejected', async ({ request }) => {
    for (const origin of ['https://evil.example.com', 'null', 'http://zorma.test:3108']) {
      const response = await request.post(`${DIRECT}/login`, {
        headers: proxied({ Origin: origin }),
        data: 'a=b',
      });
      expect(response.status(), origin).toBe(403);
    }
  });

  test('a POST with the public Origin passes the filter', async ({ request }) => {
    const response = await request.post(`${DIRECT}/login`, {
      headers: proxied({ Origin: PUBLIC_ORIGIN }),
      data: 'a=b',
    });
    expect([403, 421]).not.toContain(response.status());
  });

  test('a foreign Host is 421, for reads and writes', async ({ request }) => {
    for (const method of ['GET', 'POST'] as const) {
      const response = await request.fetch(`${DIRECT}/login`, {
        method,
        headers: { Host: 'evil.example.com', Origin: 'https://evil.example.com' },
      });
      expect(response.status(), method).toBe(421);
    }
  });

  test('a spoofed X-Forwarded-Host does not help', async ({ request }) => {
    const response = await request.get(`${DIRECT}/login`, {
      headers: { Host: 'evil.example.com', 'X-Forwarded-Host': 'zorma.test:3108' },
    });
    expect(response.status()).toBe(421);
  });

  test('a mismatching X-Forwarded-Host next to the right Host is 421', async ({ request }) => {
    const response = await request.get(`${DIRECT}/login`, {
      headers: proxied({ 'X-Forwarded-Host': 'evil.example.com' }),
    });
    expect(response.status()).toBe(421);
  });
});
