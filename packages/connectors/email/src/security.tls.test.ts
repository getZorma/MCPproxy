import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { EmailClient } from './client.ts';
import { isEmailError } from './errors.ts';
import type { EmailError } from './errors.ts';

/**
 * Hostile plaintext servers on the STARTTLS ports: a network attacker who strips STARTTLS,
 * answers with PREAUTH, accepts STARTTLS and keeps talking plaintext, or refuses the upgrade.
 * Whatever they do, no credential may be written and the session must fail.
 */

const PASSWORD = 'hostile-test-password-42';
const USER = 'assistant@example.test';

interface Recorder {
  server: Server;
  port: number;
  received: () => string;
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

/** A line-based plaintext server; `onLine` answers each client line. */
async function hostile(
  greeting: string,
  onLine: (line: string, socket: Socket) => void,
): Promise<Recorder> {
  let received = '';
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.write(greeting);
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
      buffer += chunk.toString('latin1');
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).replace(/\r$/, '');
        buffer = buffer.slice(i + 1);
        onLine(line, socket);
      }
    });
  });
  const originalClose = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    for (const s of sockets) s.destroy();
    return originalClose(cb);
  }) as typeof server.close;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { server, port: (server.address() as AddressInfo).port, received: () => received };
}

function client(options: { imapPort?: number; smtpPort?: number }) {
  return new EmailClient({
    config: {
      imapHost: '127.0.0.1',
      imapPort: options.imapPort ?? 1,
      imapSecurity: 'starttls',
      smtpHost: '127.0.0.1',
      smtpPort: options.smtpPort ?? 1,
      smtpSecurity: 'starttls',
      username: USER,
      fromAddress: USER,
      saveSentCopy: true,
    },
    password: PASSWORD,
    tls: { mode: 'insecure' },
    connectTimeoutMs: 2_000,
    greetingTimeoutMs: 2_000,
    operationTimeoutMs: 3_000,
    sendTimeoutMs: 3_000,
  });
}

async function failure(promise: Promise<unknown>): Promise<EmailError> {
  try {
    await promise;
  } catch (err) {
    if (isEmailError(err)) return err;
    throw err;
  }
  throw new Error('expected a failure');
}

function expectNoCredential(received: string): void {
  expect(received).not.toContain(PASSWORD);
  expect(received).not.toContain(Buffer.from(PASSWORD).toString('base64').slice(0, 16));
  expect(received).not.toMatch(/\bLOGIN\b|\bAUTHENTICATE\b|^AUTH /im);
}

function imapTag(line: string): string {
  return line.split(' ')[0] ?? '*';
}

describe('IMAP STARTTLS against a hostile plaintext server', () => {
  it('fails on a PREAUTH greeting without using the session', async () => {
    const srv = await hostile('* PREAUTH [CAPABILITY IMAP4rev1 STARTTLS] ready\r\n', (line, s) => {
      const tag = imapTag(line);
      s.write(`* LIST () "/" INBOX\r\n${tag} OK done\r\n`);
    });
    const c = client({ imapPort: srv.port });
    try {
      const err = await failure(c.listFolders());
      expect(err.code).toBe('tls_error');
      expectNoCredential(srv.received());
      expect(srv.received()).not.toMatch(/\bLIST\b|\bSELECT\b|\bAPPEND\b/);
    } finally {
      await c.close();
    }
  });

  it('fails when STARTTLS is accepted but the server keeps talking plaintext', async () => {
    const srv = await hostile(
      '* OK [CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN] hi\r\n',
      (line, s) => {
        const tag = imapTag(line);
        if (/STARTTLS/i.test(line)) s.write(`${tag} OK begin\r\n`);
        else if (/CAPABILITY/i.test(line))
          s.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK\r\n`);
        else s.write(`${tag} OK\r\n`);
      },
    );
    const c = client({ imapPort: srv.port });
    try {
      const err = await failure(c.imapInfo());
      expect(['tls_error', 'timeout', 'unavailable']).toContain(err.code);
      expectNoCredential(srv.received());
    } finally {
      await c.close();
    }
  });

  it('fails when the server refuses STARTTLS', async () => {
    const srv = await hostile(
      '* OK [CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN] hi\r\n',
      (line, s) => {
        const tag = imapTag(line);
        if (/STARTTLS/i.test(line)) s.write(`${tag} BAD not now\r\n`);
        else s.write(`${tag} OK\r\n`);
      },
    );
    const c = client({ imapPort: srv.port });
    try {
      const err = await failure(c.imapInfo());
      expect(err.code).toBe('tls_error');
      expectNoCredential(srv.received());
    } finally {
      await c.close();
    }
  });
});

describe('SMTP STARTTLS against a hostile plaintext server', () => {
  const ehlo = (extensions: string[]) =>
    ['250-smtp.example.test', ...extensions.map((e) => `250-${e}`), '250 8BITMIME'].join('\r\n') +
    '\r\n';

  it('fails when STARTTLS is not offered, even though AUTH is', async () => {
    const srv = await hostile('220 smtp.example.test ESMTP\r\n', (line, s) => {
      if (/^EHLO/i.test(line)) s.write(ehlo(['AUTH PLAIN LOGIN']));
      else if (/^STARTTLS/i.test(line)) s.write('502 5.5.1 unknown command\r\n');
      else s.write('235 ok\r\n');
    });
    const c = client({ smtpPort: srv.port });
    try {
      const err = await failure(c.verifySmtp());
      expect(err.code).toBe('tls_error');
      expectNoCredential(srv.received());
    } finally {
      await c.close();
    }
  });

  it('fails when STARTTLS is accepted but the server keeps talking plaintext', async () => {
    const srv = await hostile('220 smtp.example.test ESMTP\r\n', (line, s) => {
      if (/^EHLO/i.test(line)) s.write(ehlo(['STARTTLS', 'AUTH PLAIN LOGIN']));
      else if (/^STARTTLS/i.test(line)) s.write(`220 go ahead\r\n${ehlo(['AUTH PLAIN'])}`);
      else s.write('235 ok\r\n');
    });
    const c = client({ smtpPort: srv.port });
    try {
      const err = await failure(c.verifySmtp());
      expect(['tls_error', 'timeout', 'unavailable']).toContain(err.code);
      expectNoCredential(srv.received());
    } finally {
      await c.close();
    }
  });

  it('never sends a message over a server that refuses the upgrade', async () => {
    const srv = await hostile('220 smtp.example.test ESMTP\r\n', (line, s) => {
      if (/^EHLO/i.test(line)) s.write(ehlo(['STARTTLS', 'AUTH PLAIN']));
      else if (/^STARTTLS/i.test(line)) s.write('454 4.7.0 TLS not available\r\n');
      else s.write('250 ok\r\n');
    });
    const c = client({ smtpPort: srv.port });
    try {
      const err = await failure(
        c.sendRaw({ from: USER, to: ['friend@example.org'] }, Buffer.from('Subject: x\r\n\r\nx')),
      );
      expect(err.code).toBe('tls_error');
      expectNoCredential(srv.received());
      expect(srv.received()).not.toMatch(/MAIL FROM|RCPT TO|DATA/);
    } finally {
      await c.close();
    }
  });
});
