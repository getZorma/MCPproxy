import { describe, expect, it, vi } from 'vitest';
import { createUpdaterClient, UpdaterError } from './updater-client.ts';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('createUpdaterClient', () => {
  it('sends the token and reads the status', async () => {
    const fetch = vi.fn(async () =>
      json(200, { state: 'idle', startedAt: null, finishedAt: null, log: '' }),
    );
    const client = createUpdaterClient({
      url: 'http://updater:8090',
      token: 'secret-token-value',
      fetch,
    });
    expect((await client.status()).state).toBe('idle');
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.href).toBe('http://updater:8090/status');
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ authorization: 'Bearer secret-token-value' });
  });

  it('starts an update with POST /apply', async () => {
    const fetch = vi.fn(async () => json(202, { ok: true }));
    await createUpdaterClient({ url: 'http://updater:8090', token: 't'.repeat(16), fetch }).apply();
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.pathname).toBe('/apply');
    expect(init.method).toBe('POST');
  });

  it('passes on the message and status of a refusal', async () => {
    const fetch = vi.fn(async () => json(409, { error: 'An update is already running.' }));
    const error = await createUpdaterClient({
      url: 'http://updater:8090',
      token: 't'.repeat(16),
      fetch,
    })
      .apply()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpdaterError);
    expect(error).toMatchObject({ message: 'An update is already running.', status: 409 });
  });

  it('reports an unreachable service without a status', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const error = await createUpdaterClient({
      url: 'http://updater:8090',
      token: 't'.repeat(16),
      fetch,
    })
      .status()
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      message: 'The updater service cannot be reached.',
      status: null,
    });
  });
});
