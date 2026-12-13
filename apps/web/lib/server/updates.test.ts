import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUpdates, getUpdateOverview } from './updates';

afterEach(() => vi.unstubAllEnvs());

describe('createUpdates', () => {
  it('has an updater client only with a token of reasonable length', () => {
    expect(createUpdates({}).updater).toBeNull();
    expect(createUpdates({ UPDATER_TOKEN: '' }).updater).toBeNull();
    expect(createUpdates({ UPDATER_TOKEN: 'short' }).updater).toBeNull();
    expect(createUpdates({ UPDATER_TOKEN: 'a-token-of-16-chars' }).updater).not.toBeNull();
  });

  it('takes the running version from the image', async () => {
    vi.stubEnv('ZORMA_VERSION', '1.2.3');
    expect((await createUpdates({}).checker.get()).current).toBe('1.2.3');
  });

  it('reports a missing update address instead of asking anyone', async () => {
    const info = await createUpdates({ ZORMA_RELEASE_URL: '' }).checker.get();
    expect(info.latest).toBeNull();
    expect(info.error).toContain('no update address');
  });
});

describe('getUpdateOverview', () => {
  it('says there is no updater when the installation has none', async () => {
    vi.stubEnv('ZORMA_RELEASE_URL', '');
    vi.stubEnv('UPDATER_TOKEN', '');
    const overview = await getUpdateOverview();
    expect(overview.updater).toMatchObject({ configured: false, reachable: false, status: null });
  });
});
