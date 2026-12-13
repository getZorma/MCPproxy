import { defineConnector } from '@zorma/connector-sdk';
import { EmailClient } from './client.ts';
import {
  EMAIL_ENDPOINT_KEYS,
  allowListLoosening,
  emailConfigSchema,
  emailSecretSchema,
} from './config.ts';
import { HEALTH_CHECK_INTERVAL_MS } from './limits.ts';
import { probe } from './probe.ts';
import { folderDelete, messageDelete } from './tools/destructive.ts';
import { folderCreate, folderList } from './tools/folders.ts';
import { attachmentGet, messageGet, messageList, threadGet } from './tools/messages.ts';
import { messageForward, messageReply, messageSend } from './tools/send.ts';
import { draftSave, messageCopy, messageMark, messageMove } from './tools/write.ts';

export { EmailClient } from './client.ts';
export type { EmailClientOptions } from './client.ts';
export { EMAIL_ENDPOINT_KEYS, emailConfigSchema, emailSecretSchema } from './config.ts';
export type { EmailConfig, EmailSecrets, SecurityMode } from './config.ts';
export { EmailError } from './errors.ts';
export type { EmailErrorCode } from './errors.ts';
export { toolRequirements } from './capabilities.ts';

/** Tool catalogue. Names are a permission contract: never rename. */
export const emailTools = [
  folderList,
  messageList,
  messageGet,
  attachmentGet,
  threadGet,
  messageMark,
  messageMove,
  messageCopy,
  folderCreate,
  draftSave,
  messageSend,
  messageReply,
  messageForward,
  messageDelete,
  folderDelete,
];

export const emailConnector = defineConnector({
  type: 'email',
  displayName: 'E-mail (IMAP/SMTP)',
  version: '1.0.0',
  configSchema: emailConfigSchema,
  secretSchema: emailSecretSchema,
  endpointKeys: EMAIL_ENDPOINT_KEYS,
  configLoosening: allowListLoosening,
  healthCheckIntervalMs: HEALTH_CHECK_INTERVAL_MS,
  async createClient(cfg, secrets, tls): Promise<EmailClient> {
    return new EmailClient({ config: cfg, password: secrets.password, tls });
  },
  async disposeClient(client) {
    await client.close();
  },
  testConnection(client, signal) {
    return probe(
      client,
      signal,
      emailTools.map((t) => t.name),
    );
  },
  tools: emailTools,
});
