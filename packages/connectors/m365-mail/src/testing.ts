/**
 * Test helpers for the Microsoft 365 Mail connector: a fake Entra ID + Graph server and a
 * connector bound to it. Import from `@zorma/connector-m365-mail/testing` in tests only.
 */
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import { createM365MailConnector } from './index.ts';
import type { FakeGraph } from './testing/fake-graph.ts';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FAKE_TENANT } from './testing/fake-graph.ts';

export * from './testing/fake-graph.ts';

/** A connector whose token endpoint and Graph are the fake server. */
export function fakeConnector(fake: FakeGraph) {
  return createM365MailConnector(fake.endpoints);
}

export const DEFAULT_MAILBOXES =
  'support@contoso.com | modify, send, delete | Support (shared)\nboss@contoso.com | | Management';

/** Config + secrets for the fake server, with a client secret. */
export function fakeInstance(
  fake: FakeGraph,
  overrides: Partial<{
    mailboxes: string;
    allowedRecipientDomains: string;
    maxRecipients: number;
  }> = {},
) {
  return {
    config: {
      tenantId: FAKE_TENANT,
      clientId: FAKE_CLIENT_ID,
      authMethod: 'client_secret' as const,
      mailboxes: overrides.mailboxes ?? DEFAULT_MAILBOXES,
      allowedRecipientDomains: overrides.allowedRecipientDomains ?? '',
      maxRecipients: overrides.maxRecipients ?? 20,
    },
    secrets: { clientSecret: FAKE_CLIENT_SECRET },
    tls: fake.tls(),
  };
}

/** An RSA certificate + key for the certificate credential; register `certPem` on the fake. */
export function createClientCertificate(days = 365) {
  const { leaf } = createTestCertificates({ hosts: ['zorma-test-client'], leafKey: 'rsa', days });
  return { certPem: leaf.certPem, keyPem: leaf.keyPem };
}
