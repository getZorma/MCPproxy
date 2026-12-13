import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { withUpstreamTargets } from '@zorma/connector-sdk';
import { isEmailError } from './errors.ts';
import { classifyImapError } from './classify.ts';
import { connectPlain, connectTls, createImapTransport, createTlsPolicy } from './tls.ts';

/**
 * A user-owned instance may only reach public addresses (SDK `address-guard.ts`). IMAP and SMTP
 * sockets are opened by this connector, so it has to apply the guard itself: nothing may connect
 * to loopback or private addresses, and the refusal must look like an unresolvable name.
 */

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

/** A loopback listener that counts connections: the guard must keep this at zero. */
async function listener(): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    socket.on('error', () => undefined);
    socket.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    connections: () => connections,
  };
}

const guardedPolicy = () => createTlsPolicy({ mode: 'insecure', targets: 'public' });
const openOptions = (host: string, port: number) => ({
  host,
  port,
  protocol: 'smtp' as const,
  timeoutMs: 2000,
});

describe('guarded e-mail connections', () => {
  it('marks a policy guarded by its setting, and by the ambient policy', () => {
    expect(createTlsPolicy({ mode: 'insecure' }).guarded).toBe(false);
    expect(guardedPolicy().guarded).toBe(true);
    expect(withUpstreamTargets('public', () => createTlsPolicy({ mode: 'insecure' }).guarded)).toBe(
      true,
    );
  });

  it.each(['127.0.0.1', 'localhost', '10.1.2.3', '::1'])(
    'refuses a plain connection to %s without connecting',
    async (host) => {
      const target = await listener();
      await expect(
        connectPlain(guardedPolicy(), openOptions(host, target.port)),
      ).rejects.toMatchObject({ code: 'ENOTFOUND' });
      expect(target.connections()).toBe(0);
    },
  );

  it('refuses an implicit-TLS connection to loopback without connecting', async () => {
    const target = await listener();
    await expect(
      connectTls(guardedPolicy(), openOptions('127.0.0.1', target.port)),
    ).rejects.toMatchObject({ code: 'ENOTFOUND' });
    expect(target.connections()).toBe(0);
  });

  it('refuses the IMAP transport, plain and TLS, without connecting', async () => {
    const target = await listener();
    for (const secure of [false, true]) {
      const transport = createImapTransport(guardedPolicy(), () => undefined);
      const failure = await new Promise<unknown>((resolve) => {
        const socket = transport.connect(
          { host: '127.0.0.1', port: target.port, secure } as never,
          () => resolve(undefined),
        );
        (socket as unknown as NodeJS.EventEmitter).once('error', resolve);
      });
      expect(failure).toMatchObject({ code: 'ENOTFOUND' });
    }
    expect(target.connections()).toBe(0);
  });

  it('shows a refused address like any unreachable host', async () => {
    const target = await listener();
    const error = await connectPlain(guardedPolicy(), openOptions('127.0.0.1', target.port)).catch(
      (err: unknown) => classifyImapError(err),
    );
    expect(isEmailError(error)).toBe(true);
    expect(JSON.stringify(error)).not.toMatch(/public|private|loopback|not allowed/i);
  });

  it('leaves unguarded connections alone', async () => {
    const target = await listener();
    const policy = createTlsPolicy({ mode: 'insecure' });
    const { socket } = await connectPlain(policy, openOptions('127.0.0.1', target.port));
    socket.destroy();
    expect(policy.guarded).toBe(false);
  });

  it('refuses a peer that is not public even when the lookup was bypassed', () => {
    const policy = guardedPolicy();
    expect(() => policy.checkPeer({ remoteAddress: '10.0.0.1' }, 'imap')).toThrow();
    expect(() => policy.checkPeer({ remoteAddress: '93.184.216.34' }, 'imap')).not.toThrow();
    expect(() =>
      createTlsPolicy({ mode: 'insecure' }).checkPeer({ remoteAddress: '10.0.0.1' }, 'imap'),
    ).not.toThrow();
  });
});
