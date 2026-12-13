import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import type { SMTPServerSession } from 'smtp-server';

/**
 * In-process SMTP submission server for tests, built on `smtp-server`: PLAIN/LOGIN
 * authentication against a user table, STARTTLS or implicit TLS, the SIZE extension, recorded
 * deliveries and error injection per SMTP stage. Never use it outside tests.
 */

export interface FakeDelivery {
  from: string;
  to: string[];
  raw: Buffer;
  user: string;
  at: Date;
}

export type SmtpStage = 'connect' | 'auth' | 'mail' | 'rcpt' | 'data';

export interface SmtpRule {
  code?: number;
  message?: string;
  /** Applies to this recipient only (stage `rcpt`). */
  rcpt?: string;
  drop?: boolean;
  delayMs?: number;
}

export interface SmtpHooks {
  /** A client reached the greeting. */
  connected(): void;
  /** An AUTH command or credentials were received (also when refused). */
  credentials(): void;
  auth(entry: { user: string; ok: boolean; secure: boolean }): void;
  delivery(delivery: FakeDelivery): void;
  /** Takes (and counts) the injection rule for a stage, if any. */
  rule(stage: SmtpStage, rcpt?: string): SmtpRule | undefined;
}

export interface FakeSmtpOptions {
  security: 'tls' | 'starttls';
  users: Record<string, string>;
  key: string;
  cert: string;
  /** In `starttls` mode: offer STARTTLS (default true). Without it AUTH is accepted in plaintext. */
  starttls: boolean;
  sizeLimit: number;
  hooks: SmtpHooks;
}

export interface FakeSmtpServer {
  readonly port: number;
  close(): Promise<void>;
}

class SmtpError extends Error {
  responseCode: number;
  constructor(code: number, message: string) {
    super(message);
    this.responseCode = code;
  }
}

/** Starts the fake SMTP server on an ephemeral port on 127.0.0.1. */
export async function startFakeSmtp(options: FakeSmtpOptions): Promise<FakeSmtpServer> {
  const { hooks } = options;
  const timers = new Set<{ timer: NodeJS.Timeout; done: () => void }>();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const entry = {
        timer: setTimeout(() => {
          timers.delete(entry);
          resolve();
        }, ms),
        done: resolve,
      };
      timers.add(entry);
    });

  const quiet = () => undefined;
  // Observing AUTH commands on a connection that is not encrypted is the only way to see
  // credentials the server refuses (538) before onAuth runs.
  const sessions = new Map<string, SMTPServerSession>();
  const logger = {
    trace: quiet,
    debug: (entry: { tnx?: string; command?: string; cid?: string }) => {
      if (entry.tnx !== 'command' || entry.command !== 'AUTH') return;
      const session = entry.cid ? sessions.get(entry.cid) : undefined;
      if (session && !session.secure) hooks.credentials();
    },
    info: quiet,
    warn: quiet,
    error: quiet,
    fatal: quiet,
  };

  const server: SMTPServer = new SMTPServer({
    secure: options.security === 'tls',
    key: options.key,
    cert: options.cert,
    name: 'fake-smtp.example.test',
    authMethods: ['PLAIN', 'LOGIN'],
    allowInsecureAuth: false,
    disabledCommands: options.security === 'starttls' && !options.starttls ? ['STARTTLS'] : [],
    size: options.sizeLimit,
    disableReverseLookup: true,
    hideENHANCEDSTATUSCODES: true,
    logger,
    socketTimeout: 30_000,

    onConnect(session, callback) {
      sessions.set(session.id, session);
      hooks.connected();
      void inject('connect', session, undefined, callback).then((handled) => {
        if (!handled) callback();
      });
    },
    onClose(session) {
      sessions.delete(session.id);
    },
    onAuth(auth, session, callback) {
      hooks.credentials();
      void inject('auth', session, undefined, callback).then((handled) => {
        if (handled) return;
        const user = auth.username ?? '';
        const ok =
          Object.hasOwn(options.users, user) && options.users[user] === (auth.password ?? '');
        hooks.auth({ user, ok, secure: session.secure });
        if (ok) callback(null, { user });
        else
          callback(null, {
            message: 'Error: Authentication credentials invalid',
            responseCode: 535,
          });
      });
    },
    onMailFrom(_address, session, callback) {
      void inject('mail', session, undefined, callback).then((handled) => {
        if (!handled) callback();
      });
    },
    onRcptTo(address, session, callback) {
      void inject('rcpt', session, address.address, callback).then((handled) => {
        if (!handled) callback();
      });
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        if (stream.sizeExceeded) {
          return callback(new SmtpError(552, 'Error: message exceeds fixed maximum message size'));
        }
        void inject('data', session, undefined, callback).then((handled) => {
          if (handled) return;
          const envelope = session.envelope;
          hooks.delivery({
            from: envelope.mailFrom ? envelope.mailFrom.address : '',
            to: envelope.rcptTo.map((r) => r.address),
            raw: Buffer.concat(chunks),
            user: typeof session.user === 'string' ? session.user : '',
            at: new Date(),
          });
          callback(null, 'OK: queued');
        });
      });
    },
  });
  server.on('error', quiet);
  server.server.on('connection', (socket) => socket.setNoDelay(true));

  /** Applies an injection rule; true when it answered or dropped, so the caller must not. */
  async function inject(
    stage: SmtpStage,
    session: SMTPServerSession,
    rcpt: string | undefined,
    callback: (err?: Error | null) => void,
  ): Promise<boolean> {
    const rule = hooks.rule(stage, rcpt);
    if (!rule) return false;
    if (rule.delayMs) await sleep(rule.delayMs);
    if (rule.drop) {
      for (const connection of server.connections) {
        if (connection.session.id === session.id) connection._socket.destroy();
      }
      return true;
    }
    if (rule.code !== undefined) {
      callback(new SmtpError(rule.code, rule.message ?? 'Injected error'));
      return true;
    }
    return false;
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.server.address() as AddressInfo).port,
    async close() {
      for (const { timer, done } of timers) {
        clearTimeout(timer);
        done();
      }
      timers.clear();
      for (const connection of server.connections) connection._socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
