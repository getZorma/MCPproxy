import { defineConnector } from '@zorma/connector-sdk';
import { z } from 'zod';
import { PatchMonClient, TOKEN_KEY_RE, TOKEN_SECRET_RE } from './client.ts';
import { probe } from './probe.ts';
import {
  fleetSummary,
  hostDelete,
  hostGet,
  hostJobList,
  hostList,
  hostPackages,
  hostReportList,
} from './tools/hosts.ts';

export { normalizeBaseUrl, PatchMonClient } from './client.ts';
export type { PatchMonClientOptions } from './client.ts';
export { PatchMonError } from './errors.ts';
export type { PatchMonErrorCode } from './errors.ts';
export { toolRequirements } from './permissions.ts';

export const patchmonConfigSchema = z.object({
  baseUrl: z.url({ protocol: /^https$/, error: 'Must be an https:// URL' }).meta({
    title: 'Base URL',
    description:
      'Address of the PatchMon web interface, e.g. https://patchmon.example.com (/api/v1/api is added).',
  }),
  tokenKey: z
    .string()
    .regex(TOKEN_KEY_RE, 'The token key must be 8-128 letters, digits, "_", "." or "-"')
    .meta({
      title: 'Token key',
      description:
        'The "Token Key" of an API credential (patchmon_ae_…) from Settings → Integrations in PatchMon, usage type "API".',
    }),
});

export const patchmonSecretSchema = z.object({
  tokenSecret: z
    .string()
    .regex(TOKEN_SECRET_RE, 'The token secret must be 8-256 visible characters without spaces')
    .meta({
      title: 'Token secret',
      description: 'The "Token Secret" PatchMon showed once when the credential was created.',
    }),
});

export type PatchMonConfig = z.infer<typeof patchmonConfigSchema>;
export type PatchMonSecrets = z.infer<typeof patchmonSecretSchema>;

/** Tool catalogue. Names are a permission contract: never rename. */
export const patchmonTools = [
  hostList,
  fleetSummary,
  hostGet,
  hostPackages,
  hostReportList,
  hostJobList,
  hostDelete,
];

export const patchmonConnector = defineConnector({
  type: 'patchmon',
  displayName: 'PatchMon',
  version: '1.0.0',
  configSchema: patchmonConfigSchema,
  secretSchema: patchmonSecretSchema,
  async createClient(cfg, secrets, tls): Promise<PatchMonClient> {
    return new PatchMonClient({
      baseUrl: cfg.baseUrl,
      tokenKey: cfg.tokenKey,
      tokenSecret: secrets.tokenSecret,
      tls,
    });
  },
  async disposeClient(client) {
    await client.close();
  },
  testConnection(client, signal) {
    return probe(
      client,
      signal,
      patchmonTools.map((t) => t.name),
    );
  },
  tools: patchmonTools,
});
