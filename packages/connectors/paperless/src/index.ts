import { defineConnector } from '@zorma/connector-sdk';
import { z } from 'zod';
import { PaperlessClient, TOKEN_RE } from './client.ts';
import { probe } from './probe.ts';
import {
  documentDelete,
  documentGet,
  documentNoteAdd,
  documentSearch,
  documentSuggestions,
  documentUpdate,
  documentUpload,
  documentsBulkUpdate,
} from './tools/documents.ts';
import { metadataCreate, metadataDelete, metadataList } from './tools/labels.ts';
import { statistics, taskList } from './tools/system.ts';

export { PaperlessClient, normalizeBaseUrl } from './client.ts';
export type { PaperlessClientOptions } from './client.ts';
export { PaperlessError } from './errors.ts';
export type { PaperlessErrorCode } from './errors.ts';
export { toolRequirements } from './permissions.ts';

export const paperlessConfigSchema = z.object({
  baseUrl: z.url({ protocol: /^https$/, error: 'Must be an https:// URL' }).meta({
    title: 'Base URL',
    description:
      'Address of Paperless-ngx, e.g. https://paperless.example.com (add the path if it runs under one, e.g. https://example.com/paperless; /api is added).',
  }),
});

export const paperlessSecretSchema = z.object({
  apiToken: z
    .string()
    .regex(TOKEN_RE, 'The token must be 8-256 visible characters without spaces')
    .meta({
      title: 'API token',
      description: 'From "My Profile" in Paperless-ngx (the key icon). Use a dedicated user.',
    }),
});

export type PaperlessConfig = z.infer<typeof paperlessConfigSchema>;
export type PaperlessSecrets = z.infer<typeof paperlessSecretSchema>;

/** Tool catalogue. Names are a permission contract: never rename. */
export const paperlessTools = [
  documentSearch,
  documentGet,
  documentSuggestions,
  metadataList,
  statistics,
  taskList,
  documentUpdate,
  documentNoteAdd,
  documentUpload,
  documentsBulkUpdate,
  metadataCreate,
  documentDelete,
  metadataDelete,
];

export const paperlessConnector = defineConnector({
  type: 'paperless',
  displayName: 'Paperless-ngx',
  version: '1.0.0',
  configSchema: paperlessConfigSchema,
  secretSchema: paperlessSecretSchema,
  async createClient(cfg, secrets, tls): Promise<PaperlessClient> {
    return new PaperlessClient({ baseUrl: cfg.baseUrl, apiToken: secrets.apiToken, tls });
  },
  async disposeClient(client) {
    await client.close();
  },
  testConnection(client, signal) {
    return probe(
      client,
      signal,
      paperlessTools.map((t) => t.name),
    );
  },
  tools: paperlessTools,
});
