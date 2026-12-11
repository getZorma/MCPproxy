import { defineConnector } from '@zorma/connector-sdk';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { z } from 'zod';

export const proxmoxConfigSchema = z.object({
  baseUrl: z.url({ protocol: /^https$/, error: 'Must be an https:// URL' }).meta({
    title: 'Base URL',
    description: 'Proxmox VE API origin, e.g. https://pve.example.com:8006',
  }),
});

export const proxmoxSecretSchema = z.object({
  tokenId: z
    .string()
    .regex(/^[^@!\s]+@[^@!\s]+![^@!\s]+$/, 'Expected user@realm!tokenname')
    .meta({ title: 'API token ID', description: 'user@realm!tokenname' }),
  tokenSecret: z.string().min(1).meta({ title: 'API token secret' }),
});

export type ProxmoxConfig = z.infer<typeof proxmoxConfigSchema>;
export type ProxmoxSecrets = z.infer<typeof proxmoxSecretSchema>;

/** Placeholder client; the HTTP implementation (undici dispatcher honouring `tls`) comes later. */
export interface ProxmoxClient {
  baseUrl: string;
  tls: UpstreamTls;
  /** Value for the `Authorization` header. Never log it. */
  authorization(): string;
}

export const proxmoxConnector = defineConnector({
  type: 'proxmox',
  displayName: 'Proxmox VE',
  version: '0.1.0',
  configSchema: proxmoxConfigSchema,
  secretSchema: proxmoxSecretSchema,
  async createClient(cfg, secrets, tls): Promise<ProxmoxClient> {
    const header = `PVEAPIToken=${secrets.tokenId}=${secrets.tokenSecret}`;
    return { baseUrl: cfg.baseUrl.replace(/\/+$/, ''), tls, authorization: () => header };
  },
  async testConnection() {
    return { ok: false, kind: 'unexpected', message: 'Connection test is not implemented yet' };
  },
  tools: [],
});
