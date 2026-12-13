import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPath, encodeMultipart, normalizeBaseUrl, PaperlessClient } from './client.ts';
import { PaperlessError } from './errors.ts';
import { createFakeClient, FAKE_API_TOKEN, startFakePaperless } from './testing.ts';
import type { FakePaperless } from './testing.ts';

describe('normalizeBaseUrl', () => {
  it.each([
    ['https://paperless.example.com', 'https://paperless.example.com'],
    ['https://paperless.example.com/', 'https://paperless.example.com'],
    ['  https://paperless.example.com:8443/api/ ', 'https://paperless.example.com:8443'],
    ['https://example.com/paperless/', 'https://example.com/paperless'],
    ['https://example.com/paperless/api', 'https://example.com/paperless'],
  ])('%s → %s', (input, expected) => expect(normalizeBaseUrl(input)).toBe(expected));

  it.each([
    'http://paperless.example.com',
    'https://u:p@paperless.example.com',
    'https://x.example.com/?a=1',
    'https://x.example.com/#f',
    'ftp://x',
    'not a url',
  ])('refuses %s', (input) => expect(() => normalizeBaseUrl(input)).toThrow());
});

describe('buildPath', () => {
  it('builds list, detail and action paths', () => {
    expect(buildPath({ resource: 'documents' })).toBe('/api/documents/');
    expect(buildPath({ resource: 'documents', id: 7 })).toBe('/api/documents/7/');
    expect(buildPath({ resource: 'documents', id: 7, sub: 'notes' })).toBe(
      '/api/documents/7/notes/',
    );
    expect(buildPath({ resource: 'documents', sub: 'bulk_edit' })).toBe(
      '/api/documents/bulk_edit/',
    );
  });

  it('refuses anything that could change the path structure', () => {
    for (const id of [0, -1, 1.5, Number.NaN, 2 ** 40, '1/../2' as unknown as number]) {
      expect(() => buildPath({ resource: 'documents', id })).toThrow(TypeError);
    }
    expect(() => buildPath({ resource: '../admin' as 'documents' })).toThrow(TypeError);
    expect(() => buildPath({ resource: 'documents', sub: 'x/y' as 'notes' })).toThrow(TypeError);
  });
});

describe('encodeMultipart', () => {
  it('keeps binary content intact and escapes header values', () => {
    const data = Uint8Array.from([0, 255, 13, 10, 45, 45, 128]);
    const { body, contentType } = encodeMultipart({
      fields: [
        ['tags', '1'],
        ['tags', '2'],
      ],
      file: { field: 'document', filename: 'a"b\r\nc.pdf', contentType: 'application/pdf', data },
    });
    const boundary = /boundary=(.+)$/.exec(contentType)![1]!;
    const text = body.toString('latin1');
    expect(text.split(`--${boundary}`).length).toBe(5); // 2 fields + file + preamble + closing
    expect(text).toContain('name="tags"');
    expect(text).toContain('filename="a_b  c.pdf"');
    expect(body.includes(Buffer.from(data))).toBe(true);
  });
});

describe('PaperlessClient against the fake', () => {
  let fake: FakePaperless;
  let client: PaperlessClient;
  beforeEach(async () => {
    fake = await startFakePaperless();
    client = createFakeClient(fake);
  });
  afterEach(async () => {
    await client.close();
    await fake.close();
  });

  it('sends the token and the pinned API version', async () => {
    const res = await client.callFull('GET', { resource: 'ui_settings' });
    expect(res.status).toBe(200);
    expect(res.headers['x-version']).toBe(fake.version);
  });

  it('maps a wrong token to unauthenticated without leaking it', async () => {
    const bad = createFakeClient(fake, { apiToken: 'wrong-token-1234567890' });
    try {
      const err = await bad.get({ resource: 'statistics' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PaperlessError);
      expect((err as PaperlessError).code).toBe('unauthenticated');
      expect((err as PaperlessError).message).not.toContain('wrong-token');
    } finally {
      await bad.close();
    }
  });

  it('reports an unsupported API version as unsupported', async () => {
    fake.supportedApiVersions = [10];
    const err = (await client
      .get({ resource: 'statistics' })
      .catch((e: unknown) => e)) as PaperlessError;
    expect(err.code).toBe('unsupported');
    expect(err.message).toContain('version 9');
  });

  it.each([
    [403, 'permission_denied', false],
    [404, 'not_found', false],
    [429, 'unavailable', true],
    [503, 'unavailable', true],
    [500, 'upstream_error', false],
  ])('maps HTTP %i to %s', async (status, code, retryable) => {
    fake.injectError({ path: '/api/statistics/', status });
    const err = (await client
      .get({ resource: 'statistics' })
      .catch((e: unknown) => e)) as PaperlessError;
    expect(err.code).toBe(code);
    expect(err.retryable).toBe(retryable);
    expect(err.status).toBe(status);
  });

  it('maps validation errors to invalid_argument with the fields', async () => {
    fake.injectError({
      path: '/api/statistics/',
      status: 400,
      body: { title: ['Ensure this field has no more than 128 characters.'] },
    });
    const err = (await client
      .get({ resource: 'statistics' })
      .catch((e: unknown) => e)) as PaperlessError;
    expect(err.code).toBe('invalid_argument');
    expect(err.details).toEqual({
      fields: { title: 'Ensure this field has no more than 128 characters.' },
    });
  });

  it('maps a token that appears in an error message to ***', async () => {
    fake.injectError({
      path: '/api/statistics/',
      status: 500,
      body: { detail: `boom ${FAKE_API_TOKEN}` },
    });
    const err = (await client
      .get({ resource: 'statistics' })
      .catch((e: unknown) => e)) as PaperlessError;
    expect(err.message).not.toContain(FAKE_API_TOKEN);
  });

  it('rejects a malformed token before any request', () => {
    expect(
      () => new PaperlessClient({ baseUrl: fake.url, apiToken: 'x y', tls: fake.tls() }),
    ).toThrow(PaperlessError);
  });
});
