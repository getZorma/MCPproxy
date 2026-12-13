import { createTestCertificates } from '@zorma/connector-sdk/testing';
import type { TestCertificates } from '@zorma/connector-sdk/testing';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { MemoryMailStore, startFakeImap } from './fake-imap.ts';
import type { FakeImapServer, FakeMailStore, ImapRule } from './fake-imap.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import type { FakeDelivery, FakeSmtpServer, SmtpRule, SmtpStage } from './fake-smtp.ts';
import { seedMailbox } from './fixtures.ts';

/**
 * In-process fake mail system for tests: an IMAP server (`fake-imap.ts`) and an SMTP submission
 * server (`fake-smtp.ts`) on 127.0.0.1 with TLS from the SDK's test certificates, one in-memory
 * mailbox, recorded SMTP deliveries, statistics (including whether any credentials were ever
 * sent) and error injection. The real client libraries talk to it over real sockets. Never use it
 * outside tests.
 */

export { MemoryMailStore } from './fake-imap.ts';
export type { FakeFolder, FakeMailStore, FakeMessage, FakeSpecialUse } from './fake-imap.ts';
export type { FakeDelivery } from './fake-smtp.ts';
export * from './fixtures.ts';

export const FAKE_USER = 'assistant@example.test';
export const FAKE_PASSWORD = 'fake-mail-password-0123456789';

export type FakeSecurity = 'tls' | 'starttls';

export interface FakeMailOptions {
  /** `tls`: TLS from the first byte (default). `starttls`: plaintext listener that offers STARTTLS. */
  imapSecurity?: FakeSecurity;
  smtpSecurity?: FakeSecurity;
  /** Start an SMTP server (default true). */
  smtp?: boolean;
  /** Username → password (default `{ [FAKE_USER]: FAKE_PASSWORD }`). */
  users?: Record<string, string>;
  /** Certificates for both servers (default: fresh ones for 127.0.0.1 and localhost). */
  certificates?: TestCertificates;
  /** A different certificate for SMTP, e.g. for pinned-fingerprint tests. */
  smtpCertificates?: TestCertificates;
  imapCapabilities?: {
    move?: boolean;
    uidplus?: boolean;
    specialUse?: boolean;
    /** In `starttls` mode: false = the server does not offer STARTTLS. */
    starttls?: boolean;
    authPlain?: boolean;
    /** Advertise LOGINDISABLED and refuse LOGIN/AUTHENTICATE without TLS (default true). */
    loginDisabledBeforeTls?: boolean;
  };
  smtpCapabilities?: { starttls?: boolean; sizeLimit?: number };
  /** Fill the mailbox with the standard seed (default true). */
  seed?: boolean;
}

export interface FakeMail {
  readonly imap: { host: '127.0.0.1'; port: number; security: FakeSecurity };
  readonly smtp: { host: '127.0.0.1'; port: number; security: FakeSecurity } | undefined;
  readonly certificates: TestCertificates;
  /** The same object as `certificates` unless `smtpCertificates` was given. */
  readonly smtpCertificates: TestCertificates;
  readonly caPem: string;
  /** SHA-256 of the IMAP leaf certificate. */
  readonly fingerprintSha256: string;
  /** `UpstreamTls` that trusts the IMAP server in the given mode. */
  tls(mode?: UpstreamTls['mode']): UpstreamTls;
  readonly store: FakeMailStore;
  /** Messages the SMTP server accepted, in order. */
  readonly deliveries: FakeDelivery[];
  readonly stats: {
    /** Sessions that reached the greeting. */
    imapConnections: number;
    imapLogins: { user: string; ok: boolean; secure: boolean }[];
    /** Upper-case command names in order, e.g. `LOGIN`, `UID FETCH`; never their arguments. */
    imapCommands: string[];
    smtpConnections: number;
    smtpAuths: { user: string; ok: boolean; secure: boolean }[];
    /** True once any connection (IMAP or SMTP) received a LOGIN/AUTHENTICATE/AUTH attempt. */
    credentialsSeen: boolean;
  };
  /** Makes matching commands/stages misbehave; rules are checked in order. */
  inject(rule: FakeMailRule): void;
  clearInjections(): void;
  /** Destroys open sockets and stops both servers. */
  close(): Promise<void>;
}

export type FakeMailRule =
  | {
      protocol: 'imap';
      /** Upper-case command, e.g. `SELECT`, `UID FETCH`, `APPEND`, or `*`. A `LOGIN` rule also applies to AUTHENTICATE. */
      command: string;
      respond?: { status: 'NO' | 'BAD'; code?: string; text?: string };
      /** Send `* BYE <text>` and close. */
      bye?: string;
      /** Destroy the socket without answering. */
      drop?: boolean;
      /** Wait before answering (or before normal handling when nothing else is set). */
      delayMs?: number;
      /** How many times it applies (default 1, `Infinity` for always). */
      times?: number;
    }
  | {
      protocol: 'smtp';
      stage: SmtpStage;
      code?: number;
      message?: string;
      /** Stage `rcpt` only: applies to this recipient address only. */
      rcpt?: string;
      /** Destroy the socket (stage `data`: after the message was received, before answering). */
      drop?: boolean;
      delayMs?: number;
      times?: number;
    };

type StoredRule = FakeMailRule & { remaining: number };

/** Starts the fake mail servers. Call `close()` when done. */
export async function startFakeMail(options: FakeMailOptions = {}): Promise<FakeMail> {
  const imapSecurity = options.imapSecurity ?? 'tls';
  const smtpSecurity = options.smtpSecurity ?? 'tls';
  const users = options.users ?? { [FAKE_USER]: FAKE_PASSWORD };
  const certificates =
    options.certificates ?? createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
  const smtpCertificates = options.smtpCertificates ?? certificates;

  const store = new MemoryMailStore();
  if (options.seed ?? true) await seedMailbox(store);

  const stats: FakeMail['stats'] = {
    imapConnections: 0,
    imapLogins: [],
    imapCommands: [],
    smtpConnections: 0,
    smtpAuths: [],
    credentialsSeen: false,
  };
  const deliveries: FakeDelivery[] = [];
  let rules: StoredRule[] = [];

  const take = (match: (rule: StoredRule) => boolean): StoredRule | undefined => {
    const rule = rules.find((r) => r.remaining > 0 && match(r));
    if (rule) rule.remaining -= 1;
    return rule;
  };

  const caps = options.imapCapabilities ?? {};
  const imap: FakeImapServer = await startFakeImap({
    security: imapSecurity,
    store,
    users,
    key: certificates.leaf.keyPem,
    cert: certificates.leaf.certPem,
    capabilities: {
      move: caps.move ?? true,
      uidplus: caps.uidplus ?? true,
      specialUse: caps.specialUse ?? true,
      starttls: caps.starttls ?? true,
      authPlain: caps.authPlain ?? true,
      loginDisabledBeforeTls: caps.loginDisabledBeforeTls ?? true,
    },
    hooks: {
      connected: () => {
        stats.imapConnections++;
      },
      command: (name) => {
        stats.imapCommands.push(name);
      },
      credentials: () => {
        stats.credentialsSeen = true;
      },
      login: (entry) => {
        stats.imapLogins.push(entry);
      },
      rule: (name): ImapRule | undefined => {
        const rule = take(
          (r) => r.protocol === 'imap' && (r.command === '*' || r.command === name),
        );
        if (!rule || rule.protocol !== 'imap') return undefined;
        return {
          ...(rule.respond ? { respond: rule.respond } : {}),
          ...(rule.bye !== undefined ? { bye: rule.bye } : {}),
          ...(rule.drop ? { drop: true } : {}),
          ...(rule.delayMs ? { delayMs: rule.delayMs } : {}),
        };
      },
    },
  });

  let smtp: FakeSmtpServer | undefined;
  if (options.smtp ?? true) {
    smtp = await startFakeSmtp({
      security: smtpSecurity,
      users,
      key: smtpCertificates.leaf.keyPem,
      cert: smtpCertificates.leaf.certPem,
      starttls: options.smtpCapabilities?.starttls ?? true,
      sizeLimit: options.smtpCapabilities?.sizeLimit ?? 30 * 1024 * 1024,
      hooks: {
        connected: () => {
          stats.smtpConnections++;
        },
        credentials: () => {
          stats.credentialsSeen = true;
        },
        auth: (entry) => {
          stats.smtpAuths.push(entry);
        },
        delivery: (delivery) => {
          deliveries.push(delivery);
        },
        rule: (stage, rcpt): SmtpRule | undefined => {
          const rule = take(
            (r) =>
              r.protocol === 'smtp' &&
              r.stage === stage &&
              (r.rcpt === undefined || r.rcpt.toLowerCase() === rcpt?.toLowerCase()),
          );
          if (!rule || rule.protocol !== 'smtp') return undefined;
          return {
            ...(rule.code !== undefined ? { code: rule.code } : {}),
            ...(rule.message !== undefined ? { message: rule.message } : {}),
            ...(rule.drop ? { drop: true } : {}),
            ...(rule.delayMs ? { delayMs: rule.delayMs } : {}),
          };
        },
      },
    });
  }

  return {
    imap: { host: '127.0.0.1', port: imap.port, security: imapSecurity },
    smtp: smtp ? { host: '127.0.0.1', port: smtp.port, security: smtpSecurity } : undefined,
    certificates,
    smtpCertificates,
    caPem: certificates.ca.certPem,
    fingerprintSha256: certificates.leaf.fingerprintSha256,
    tls(mode: UpstreamTls['mode'] = 'custom_ca'): UpstreamTls {
      if (mode === 'custom_ca') return { mode, caPem: certificates.ca.certPem };
      if (mode === 'pinned')
        return { mode, fingerprintSha256: certificates.leaf.fingerprintSha256 };
      return { mode };
    },
    store,
    deliveries,
    stats,
    inject(rule) {
      rules.push({ ...rule, remaining: rule.times ?? 1 });
    },
    clearInjections() {
      rules = [];
    },
    async close() {
      await Promise.all([imap.close(), smtp?.close()]);
    },
  };
}
