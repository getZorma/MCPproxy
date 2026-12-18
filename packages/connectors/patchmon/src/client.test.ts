import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPath, normalizeBaseUrl, type PatchMonClient, SCOPE_PROBE_ID } from './client.ts';
import { PatchMonError } from './errors.ts';
import { createFakeClient, FAKE_TOKEN_KEY, HOST_IDS, startFakePatchMon } from './testing.ts';
import type { FakePatchMon } from './testing.ts';

describe('normalizeBaseUrl', () => {
  it.each([
    ['https://patchmon.example.com', 'https://patchmon.example.com'],
    ['https://patchmon.example.com/', 'https://patchmon.example.com'],
    ['  https://patchmon.example.com:8443/api/v1/ ', 'https://patchmon.example.com:8443'],
    ['https://patchmon.example.com/api', 'https://patchmon.example.com'],
    ['https://patchmon.example.com/api/v1/api', 'https://patchmon.example.com'],
    ['https://example.com/patchmon/', 'https://example.com/patchmon'],
  ])('%s → %s', (input, expected) => expect(normalizeBaseUrl(input)).toBe(expected));

  it.each([
    'http://patchmon.example.com',
    'https://u:p@patchmon.example.com',
    'https://x.example.com/?a=1',
    'https://x.example.com/#f',
    'ftp://x',
    'not a url',
  ])('refuses %s', (input) => expect(() => normalizeBaseUrl(input)).toThrow());
});

describe('buildPath', () => {
  it('builds list, host and sub-resource paths', () => {
    expect(buildPath({})).toBe('/api/v1/api/hosts');
    expect(buildPath({ hostId: HOST_IDS.web.toUpperCase() })).toBe(
      `/api/v1/api/hosts/${HOST_IDS.web}`,
    );
    expect(buildPath({ hostId: HOST_IDS.web, sub: 'packages' })).toBe(
      `/api/v1/api/hosts/${HOST_IDS.web}/packages`,
    );
    expect(buildPath({ hostId: SCOPE_PROBE_ID })).toBe('/api/v1/api/hosts/zorma-scope-check');
  });

  it('refuses anything that could change the path structure', () => {
    for (const hostId of ['', '../x', `${HOST_IDS.web}/../x`, 'web-01', `${HOST_IDS.web}?a=1`]) {
      expect(() => buildPath({ hostId }), hostId).toThrow(TypeError);
    }
    expect(() => buildPath({ sub: 'stats' })).toThrow(TypeError);
    expect(() => buildPath({ hostId: HOST_IDS.web, sub: 'x/y' as 'stats' })).toThrow(TypeError);
  });
});

describe('PatchMonClient', () => {
  let fake: FakePatchMon;
  let client: PatchMonClient;
  beforeEach(async () => {
    fake = await startFakePatchMon();
    client = createFakeClient(fake);
  });
  afterEach(async () => {
    await client.close();
    await fake.close();
  });

  it('authenticates with Basic auth and reads the host list', async () => {
    const r = await client.get<{ hosts: unknown[] }>({});
    expect(r.hosts).toHaveLength(4);
    expect(fake.requests.at(-1)).toMatchObject({ method: 'GET', path: '/api/v1/api/hosts' });
  });

  it('maps a wrong secret to unauthenticated without leaking it', async () => {
    const secret = 'wrong-secret-value-0001';
    const bad = createFakeClient(fake, { tokenSecret: secret });
    try {
      const err = await bad.get({}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PatchMonError);
      expect((err as PatchMonError).code).toBe('unauthenticated');
      expect((err as PatchMonError).message).toContain('Invalid API secret');
      expect((err as PatchMonError).message).not.toContain(secret);
    } finally {
      await bad.close();
    }
  });

  it('maps a missing scope and an IP refusal to permission_denied', async () => {
    fake.scopes = {};
    const scope = (await client.get({}).catch((e: unknown) => e)) as PatchMonError;
    expect(scope.code).toBe('permission_denied');
    expect(scope.details).toEqual({ reason: 'scope' });
    fake.scopes = { host: ['get'] };
    fake.refuseIp = true;
    const ip = (await client.get({}).catch((e: unknown) => e)) as PatchMonError;
    expect(ip.code).toBe('permission_denied');
    expect(ip.message).toContain('IP allowlist');
  });

  it('explains a base URL that answers with HTML', async () => {
    const wrong = createFakeClient(fake, { baseUrl: `${fake.url}/ui` });
    try {
      const err = (await wrong.get({}).catch((e: unknown) => e)) as PatchMonError;
      expect(err.code).toBe('upstream_error');
      expect(err.message).toContain('base URL');
    } finally {
      await wrong.close();
    }
  });

  it('maps 404, 429 and 500', async () => {
    const missing = (await client
      .get({ hostId: '00000000-0000-4000-8000-000000000000', sub: 'info' })
      .catch((e: unknown) => e)) as PatchMonError;
    expect(missing.code).toBe('not_found');
    expect(missing.message).toBe('Host not found');
    fake.injectError({ status: 429, body: { error: 'Too many requests' } });
    const busy = (await client.get({}).catch((e: unknown) => e)) as PatchMonError;
    expect([busy.code, busy.retryable]).toEqual(['unavailable', true]);
    fake.injectError({ status: 500, body: { error: 'Failed to fetch hosts' } });
    const broken = (await client.get({}).catch((e: unknown) => e)) as PatchMonError;
    expect(broken.code).toBe('upstream_error');
    expect(broken.message).toContain('Failed to fetch hosts');
  });

  it('only deletes a single host', async () => {
    await expect(client.call('DELETE', {})).rejects.toThrow();
    await expect(client.call('DELETE', { hostId: HOST_IDS.web, sub: 'stats' })).rejects.toThrow();
    expect(fake.writes).toEqual([]);
  });

  it('refuses malformed credentials up front', () => {
    expect(() => createFakeClient(fake, { tokenKey: 'a:b-c-d-e-f' })).toThrow(PatchMonError);
    expect(() => createFakeClient(fake, { tokenSecret: 'x' })).toThrow(PatchMonError);
    expect(client.toJSON()).toMatchObject({ tokenKey: FAKE_TOKEN_KEY });
  });
});
