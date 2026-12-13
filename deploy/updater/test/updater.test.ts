import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createUpdater,
  createUpdaterServer,
  HELPER_SCRIPT,
  type Docker,
  type UpdaterConfig,
} from '../src/updater.ts';

const TOKEN = 'a-long-enough-updater-token';
const config: UpdaterConfig = {
  dir: '/opt/zorma-mcp',
  image: 'ghcr.io/example/mcpproxy:1.0.0-updater',
  hasInstaller: () => true,
};

type Call = string[];
/** A fake Docker: `inspect` answers with `state` (or fails when there is none), everything else succeeds. */
type Result = Awaited<ReturnType<Docker>>;
function fakeDocker(state?: object, extra?: (args: string[]) => Result | undefined) {
  const calls: Call[] = [];
  const docker: Docker = async (args) => {
    calls.push(args);
    const custom = extra?.(args);
    if (custom) return custom;
    if (args[0] === 'inspect') {
      return state
        ? { code: 0, stdout: JSON.stringify(state), stderr: '' }
        : { code: 1, stdout: '', stderr: 'No such object' };
    }
    if (args[0] === 'logs') return { code: 0, stdout: 'line one\n', stderr: 'line two\n' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { docker, calls };
}

const running = {
  Running: true,
  ExitCode: 0,
  StartedAt: '2026-12-12T10:00:00Z',
  FinishedAt: '0001-01-01T00:00:00Z',
};
const succeeded = {
  Running: false,
  ExitCode: 0,
  StartedAt: '2026-12-12T10:00:00Z',
  FinishedAt: '2026-12-12T10:02:00Z',
};
const failed = { ...succeeded, ExitCode: 1 };

describe('status', () => {
  it('is idle when there never was an update', async () => {
    const { docker } = fakeDocker();
    expect(await createUpdater(docker, config).status()).toEqual({
      state: 'idle',
      startedAt: null,
      finishedAt: null,
      log: '',
    });
  });

  it('maps the container state and includes its output', async () => {
    const check = async (state: object) => createUpdater(fakeDocker(state).docker, config).status();
    expect(await check(running)).toMatchObject({
      state: 'running',
      finishedAt: null,
      log: 'line one\nline two\n',
    });
    expect(await check(succeeded)).toMatchObject({
      state: 'succeeded',
      finishedAt: '2026-12-12T10:02:00Z',
    });
    expect(await check(failed)).toMatchObject({ state: 'failed' });
  });
});

describe('apply', () => {
  it('starts the helper container with the installation folder and the Docker socket', async () => {
    const { docker, calls } = fakeDocker();
    await createUpdater(docker, config).apply();
    expect(calls.map((c) => c[0])).toEqual(['inspect', 'rm', 'run']);
    const run = calls[2]!;
    expect(run).toEqual(
      expect.arrayContaining(['-v', '/opt/zorma-mcp:/opt/zorma-mcp', '-w', '/opt/zorma-mcp']),
    );
    expect(run).toEqual(
      expect.arrayContaining(['-v', '/var/run/docker.sock:/var/run/docker.sock']),
    );
    expect(run.slice(-3)).toEqual([config.image, '-c', HELPER_SCRIPT]);
    expect(HELPER_SCRIPT).toContain('./setup.sh update');
  });

  it('refuses a second update while one is running', async () => {
    const { docker, calls } = fakeDocker(running);
    await expect(createUpdater(docker, config).apply()).rejects.toThrow('already running');
    expect(calls.some((c) => c[0] === 'run')).toBe(false);
  });

  it('refuses without an installer in the installation folder', async () => {
    const { docker, calls } = fakeDocker();
    await expect(
      createUpdater(docker, { ...config, hasInstaller: () => false }).apply(),
    ).rejects.toThrow('setup.sh');
    expect(calls.some((c) => c[0] === 'run')).toBe(false);
  });

  it('reports why the helper could not be started', async () => {
    const { docker } = fakeDocker(undefined, (args) =>
      args[0] === 'run'
        ? { code: 125, stdout: '', stderr: 'pull access denied\nimage not found' }
        : undefined,
    );
    await expect(createUpdater(docker, config).apply()).rejects.toThrow('image not found');
  });
});

describe('http interface', () => {
  const servers: { close(): void }[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function start(docker: Docker) {
    const server = createUpdaterServer(createUpdater(docker, config), TOKEN);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return (method: string, path: string, token: string | null = TOKEN) =>
      fetch(base + path, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
  }

  it('answers the health check without a token', async () => {
    const call = await start(fakeDocker().docker);
    expect((await call('GET', '/health', null)).status).toBe(200);
  });

  it('rejects a missing or wrong token', async () => {
    const { docker, calls } = fakeDocker();
    const call = await start(docker);
    expect((await call('GET', '/status', null)).status).toBe(401);
    expect((await call('POST', '/apply', 'wrong')).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('serves the status and starts an update', async () => {
    const call = await start(fakeDocker().docker);
    const status = await call('GET', '/status');
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ state: 'idle' });
    expect((await call('POST', '/apply')).status).toBe(202);
  });

  it('answers 409 while an update is running', async () => {
    const call = await start(fakeDocker(running).docker);
    expect((await call('POST', '/apply')).status).toBe(409);
  });

  it('knows nothing else', async () => {
    const call = await start(fakeDocker().docker);
    expect((await call('GET', '/apply')).status).toBe(404);
    expect((await call('POST', '/exec')).status).toBe(404);
  });
});
