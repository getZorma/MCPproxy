import { defineConnector } from '@zorma/connector-sdk';
import { M365MailClient, MICROSOFT_ENDPOINTS } from './client.ts';
import type { GraphEndpoints } from './client.ts';
import {
  checkM365MailInput,
  m365MailConfigSchema,
  m365MailSecretSchema,
  m365MailConfigLoosening,
  parseDomains,
  parseMailboxes,
} from './config.ts';
import type { M365MailConfig, M365MailSecrets } from './config.ts';
import { M365Error } from './errors.ts';
import { parseCertificate, parsePrivateKey } from './pem.ts';
import { probe } from './probe.ts';
import type { ClientCredential } from './token.ts';
import { draftAttachmentAdd, draftCreate, draftSend, draftUpdate } from './tools/drafts.ts';
import { folderCreate, folderList, mailboxList } from './tools/folders.ts';
import {
  attachmentGet,
  messageDelete,
  messageGet,
  messageMove,
  messageSearch,
  messageUpdate,
  threadGet,
} from './tools/messages.ts';
import { messageForward, messageReply, messageSend } from './tools/send.ts';

export { M365MailClient, MICROSOFT_ENDPOINTS } from './client.ts';
export type { GraphEndpoints, M365MailClientOptions } from './client.ts';
export {
  m365MailConfigSchema,
  m365MailSecretSchema,
  parseMailboxes,
  parseDomains,
  MAILBOX_RIGHTS,
} from './config.ts';
export type { M365MailConfig, M365MailSecrets, MailboxEntry, MailboxRight } from './config.ts';
export { M365Error } from './errors.ts';
export type { M365ErrorCode } from './errors.ts';

export const M365_MAIL_CONNECTOR_TYPE = 'm365-mail';

/** Tool catalogue. Names are a permission contract: never rename. */
export const m365MailTools = [
  mailboxList,
  folderList,
  messageSearch,
  messageGet,
  threadGet,
  attachmentGet,
  messageUpdate,
  messageMove,
  folderCreate,
  draftCreate,
  draftUpdate,
  draftAttachmentAdd,
  messageSend,
  messageReply,
  messageForward,
  draftSend,
  messageDelete,
];

function credentialOf(cfg: M365MailConfig, secrets: M365MailSecrets): ClientCredential {
  if (cfg.authMethod === 'client_secret') {
    if (!secrets.clientSecret)
      throw new M365Error('invalid_argument', 'The client secret is missing');
    return { kind: 'client_secret', secret: secrets.clientSecret };
  }
  const cert = parseCertificate(secrets.certificatePem ?? '');
  const key = parsePrivateKey(secrets.privateKeyPem ?? '');
  if (!cert.ok) throw new M365Error('invalid_argument', cert.error);
  if (!key.ok) throw new M365Error('invalid_argument', key.error);
  return { kind: 'certificate', certificate: cert.value, privateKey: key.value };
}

/**
 * Builds the connector. `endpoints` exists for tests (a fake token endpoint and Graph); the
 * compiled-in connector always talks to Microsoft's global cloud.
 */
export function createM365MailConnector(endpoints: GraphEndpoints = MICROSOFT_ENDPOINTS) {
  return defineConnector({
    type: M365_MAIL_CONNECTOR_TYPE,
    displayName: 'Microsoft 365 Mail',
    version: '1.0.0',
    configSchema: m365MailConfigSchema,
    secretSchema: m365MailSecretSchema,
    checkInput: checkM365MailInput,
    configLoosening: m365MailConfigLoosening,
    async createClient(cfg, secrets, tls): Promise<M365MailClient> {
      const mailboxes = parseMailboxes(cfg.mailboxes);
      const domains = parseDomains(cfg.allowedRecipientDomains);
      if (!mailboxes.ok) throw new M365Error('invalid_argument', mailboxes.errors.join('; '));
      if (!domains.ok) throw new M365Error('invalid_argument', domains.errors.join('; '));
      return new M365MailClient({
        tenantId: cfg.tenantId,
        clientId: cfg.clientId,
        credential: credentialOf(cfg, secrets),
        mailboxes: mailboxes.value,
        allowedRecipientDomains: domains.value,
        maxRecipients: cfg.maxRecipients,
        tls,
        endpoints,
      });
    },
    async disposeClient(client) {
      await client.close();
    },
    testConnection(client, signal) {
      return probe(
        client,
        signal,
        m365MailTools.map((t) => t.name),
      );
    },
    tools: m365MailTools,
  });
}

export const m365MailConnector = createM365MailConnector();
