/**
 * Test helpers for the e-mail connector: in-process fake IMAP and SMTP servers and a client bound
 * to them. Import from `@zorma/connector-email/testing` in tests only.
 */
import type { UpstreamTls } from '@zorma/connector-sdk';
import { EmailClient } from './client.ts';
import type { EmailClientOptions } from './client.ts';
import { emailConfigSchema } from './config.ts';
import type { EmailConfig } from './config.ts';
import { FAKE_PASSWORD, FAKE_USER } from './testing/fake-mail.ts';
import type { FakeMail } from './testing/fake-mail.ts';

export * from './testing/fake-mail.ts';

/** Instance config + secrets that point at a fake (for `createClient` / the gateway). */
export function fakeInstance(fake: FakeMail, mode: UpstreamTls['mode'] = 'custom_ca') {
  const config: EmailConfig = emailConfigSchema.parse({
    imapHost: fake.imap.host,
    imapPort: fake.imap.port,
    imapSecurity: fake.imap.security,
    ...(fake.smtp
      ? { smtpHost: fake.smtp.host, smtpPort: fake.smtp.port, smtpSecurity: fake.smtp.security }
      : {}),
    username: FAKE_USER,
    fromAddress: FAKE_USER,
    fromName: 'Test Assistant',
  });
  return { config, secrets: { password: FAKE_PASSWORD }, tls: fake.tls(mode) };
}

export interface FakeClientOverrides extends Partial<Omit<EmailClientOptions, 'config'>> {
  config?: Partial<EmailConfig>;
  mode?: UpstreamTls['mode'];
}

/** An `EmailClient` for a fake with short timeouts suitable for tests. */
export function createFakeClient(fake: FakeMail, overrides: FakeClientOverrides = {}): EmailClient {
  const { config: configOverrides, mode, ...rest } = overrides;
  const instance = fakeInstance(fake, mode);
  return new EmailClient({
    config: { ...instance.config, ...configOverrides },
    password: instance.secrets.password,
    tls: instance.tls,
    connectTimeoutMs: 3_000,
    greetingTimeoutMs: 3_000,
    operationTimeoutMs: 5_000,
    sendTimeoutMs: 5_000,
    idleCloseMs: 2_000,
    ...rest,
  });
}
