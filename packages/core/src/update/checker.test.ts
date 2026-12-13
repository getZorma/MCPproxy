import { describe, expect, it, vi } from 'vitest';
import { createUpdateChecker } from './checker.ts';

const RELEASE_URL = 'https://github.com/getZorma/MCPproxy/releases/latest/download';
const release = (extra: Record<string, unknown> = {}) => ({
  tag_name: 'v1.4.0',
  body: 'What is new',
  html_url: 'https://github.com/getZorma/MCPproxy/releases/tag/v1.4.0',
  published_at: '2026-12-01T10:00:00Z',
  ...extra,
});
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const fail = (status: number) => ({ ok: false, status, json: async () => ({}) });

function setup(current: string | null, answers: unknown[]) {
  let time = 1_000_000;
  const fetch = vi.fn(async () => (answers.shift() ?? fail(500)) as ReturnType<typeof fail>);
  const checker = createUpdateChecker({
    current,
    releaseUrl: RELEASE_URL,
    fetch,
    now: () => time,
  });
  return { checker, fetch, advance: (ms: number) => (time += ms) };
}

describe('createUpdateChecker', () => {
  it('reports a newer release with notes and link', async () => {
    const { checker, fetch } = setup('1.3.0', [ok(release())]);
    const info = await checker.get();
    expect(info).toMatchObject({
      current: '1.3.0',
      latest: '1.4.0',
      available: true,
      notes: 'What is new',
      releaseUrl: 'https://github.com/getZorma/MCPproxy/releases/tag/v1.4.0',
      error: null,
    });
    expect(fetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/getZorma/MCPproxy/releases/latest',
      expect.anything(),
    );
  });

  it('is not available when the running version is current, newer, unknown or dev', async () => {
    for (const current of ['1.4.0', '1.5.0', null, 'dev']) {
      const { checker } = setup(current, [ok(release())]);
      expect((await checker.get()).available).toBe(false);
    }
  });

  it('keeps the result for six hours', async () => {
    const { checker, fetch, advance } = setup('1.3.0', [
      ok(release()),
      ok(release({ tag_name: 'v1.5.0' })),
    ]);
    await checker.get();
    advance(5 * 60 * 60 * 1000);
    expect((await checker.get()).latest).toBe('1.4.0');
    advance(2 * 60 * 60 * 1000);
    expect((await checker.get()).latest).toBe('1.5.0');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('forces a new check, but at most every 30 seconds', async () => {
    const { checker, fetch, advance } = setup('1.3.0', [
      ok(release()),
      ok(release({ tag_name: 'v1.5.0' })),
    ]);
    await checker.get();
    advance(5_000);
    expect((await checker.get(true)).latest).toBe('1.4.0');
    advance(30_000);
    expect((await checker.get(true)).latest).toBe('1.5.0');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the last known version when a later check fails, and retries after ten minutes', async () => {
    const { checker, fetch, advance } = setup('1.3.0', [ok(release()), fail(503), ok(release())]);
    await checker.get();
    advance(7 * 60 * 60 * 1000);
    const failed = await checker.get();
    expect(failed).toMatchObject({ latest: '1.4.0', available: true });
    expect(failed.error).toContain('status 503');
    advance(5 * 60 * 1000);
    expect((await checker.get()).error).toContain('status 503');
    advance(6 * 60 * 1000);
    expect((await checker.get()).error).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('explains a missing release and a strange tag', async () => {
    expect((await setup('1.0.0', [fail(404)]).checker.get()).error).toContain(
      'no published release',
    );
    expect(
      (await setup('1.0.0', [ok(release({ tag_name: 'nightly' }))]).checker.get()).error,
    ).toContain('nightly');
  });

  it('ignores a release link that does not point to GitHub', async () => {
    const { checker } = setup('1.0.0', [ok(release({ html_url: 'https://evil.example/x' }))]);
    expect((await checker.get()).releaseUrl).toBeNull();
  });

  it('has nothing to ask without a usable update address', async () => {
    const fetch = vi.fn(async () => fail(500));
    for (const releaseUrl of [undefined, 'https://example.com/releases']) {
      const info = await createUpdateChecker({ current: 'dev', releaseUrl, fetch }).get();
      expect(info.latest).toBeNull();
      expect(info.error).not.toBeNull();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shares one request between concurrent callers; peek never waits', async () => {
    const { checker, fetch } = setup('1.3.0', [ok(release())]);
    expect(checker.peek().latest).toBeNull();
    const [a, b] = await Promise.all([checker.get(), checker.get()]);
    expect(a).toBe(b);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(checker.peek().latest).toBe('1.4.0');
  });
});
