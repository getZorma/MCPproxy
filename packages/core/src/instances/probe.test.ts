import { describe, expect, it } from 'vitest';
import { createFakeConnector } from '../testing.ts';
import { redactMessage, runProbe } from './probe.ts';

const config = { baseUrl: 'https://fake.example.test' };
const secrets = { token: 'super-secret-token' };
const tls = { mode: 'system' as const };

describe('runProbe', () => {
  it('returns the connector result and disposes the client', async () => {
    const { connector, state } = createFakeConnector();
    const result = await runProbe(connector, config, secrets, tls);
    expect(result).toEqual({ ok: true, version: '9.9' });
    expect(state.created).toEqual([{ config, secrets, tls }]);
    expect(state.disposed).toBe(1);
  });

  it('redacts secrets from failure messages', async () => {
    const { connector, state } = createFakeConnector();
    state.behaviour = 'auth_fail';
    const result = await runProbe(connector, config, secrets, tls);
    expect(result).toEqual({ ok: false, kind: 'auth', message: 'Rejected token ***' });
    expect(state.disposed).toBe(1);
  });

  it('turns thrown errors into a failed result and still disposes', async () => {
    const { connector, state } = createFakeConnector();
    state.behaviour = 'throw';
    const result = await runProbe(connector, config, secrets, tls);
    expect(result).toEqual({ ok: false, kind: 'unexpected', message: 'boom with ***' });
    expect(state.disposed).toBe(1);
  });

  it('times out, aborts the connector and disposes the client', async () => {
    const { connector, state } = createFakeConnector();
    state.behaviour = 'hang';
    const started = Date.now();
    const result = await runProbe(connector, config, secrets, tls, 50);
    expect(result).toMatchObject({ ok: false, kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(state.disposed).toBe(1);
  });

  it('survives a connector that cannot build a client', async () => {
    const { connector } = createFakeConnector();
    let disposed = 0;
    const broken = {
      ...connector,
      createClient: async () => {
        throw new Error('no route');
      },
      disposeClient: async () => {
        disposed++;
      },
    };
    expect(await runProbe(broken, config, secrets, tls)).toEqual({
      ok: false,
      kind: 'unexpected',
      message: 'no route',
    });
    expect(disposed).toBe(0);
  });
});

describe('redactMessage', () => {
  it('ignores very short values and truncates long messages', () => {
    expect(redactMessage('a b c', { x: 'a' })).toBe('a b c');
    expect(redactMessage('x'.repeat(600), {}).length).toBe(501);
  });
});
