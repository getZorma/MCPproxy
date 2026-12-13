import { defineConnector } from '@zorma/connector-sdk';
import { z } from 'zod';
import { ProxmoxClient } from './client.ts';
import { TOKEN_ID_RE } from './ids.ts';
import { probe } from './probe.ts';
import {
  clusterStatus,
  firewallRules,
  networkList,
  nodeList,
  nodeStatus,
  resourceList,
} from './tools/cluster.ts';
import { guestCreate } from './tools/create.ts';
import {
  backupDelete,
  guestDelete,
  guestStop,
  snapshotDelete,
  snapshotRollback,
} from './tools/destructive.ts';
import {
  guestAgentInfo,
  guestConfig,
  guestList,
  guestMigrateCheck,
  guestStatus,
  snapshotList,
} from './tools/guests.ts';
import { backupJobList, backupList, storageContent, storageList } from './tools/storage.ts';
import { taskList, taskLog, taskStatus } from './tools/tasks.ts';
import {
  backupCreate,
  guestClone,
  guestConfigUpdate,
  guestMigrate,
  guestReboot,
  guestShutdown,
  guestStart,
  snapshotCreate,
} from './tools/write.ts';

export { ProxmoxClient, normalizeBaseUrl } from './client.ts';
export type { ProxmoxClientOptions } from './client.ts';
export { PveError } from './errors.ts';
export type { PveErrorCode } from './errors.ts';
export { toolRequirements } from './permissions.ts';

export const proxmoxConfigSchema = z.object({
  baseUrl: z.url({ protocol: /^https$/, error: 'Must be an https:// URL' }).meta({
    title: 'Base URL',
    description:
      'Proxmox VE API address, e.g. https://pve.example.com:8006 (port 8006 is used when none is given; /api2/json is added).',
  }),
});

export const proxmoxSecretSchema = z.object({
  tokenId: z
    .string()
    .regex(TOKEN_ID_RE, 'Expected user@realm!tokenname')
    .meta({ title: 'API token ID', description: 'user@realm!tokenname' }),
  tokenSecret: z
    .string()
    .min(1)
    .regex(/^[\x21-\x7e]+$/, 'The secret must not contain spaces or control characters')
    .meta({ title: 'API token secret' }),
});

export type ProxmoxConfig = z.infer<typeof proxmoxConfigSchema>;
export type ProxmoxSecrets = z.infer<typeof proxmoxSecretSchema>;

/** Tool catalogue. Names are a permission contract: never rename. */
export const proxmoxTools = [
  clusterStatus,
  nodeList,
  nodeStatus,
  resourceList,
  guestList,
  guestStatus,
  guestConfig,
  guestAgentInfo,
  snapshotList,
  storageList,
  storageContent,
  backupList,
  backupJobList,
  taskList,
  taskStatus,
  taskLog,
  networkList,
  firewallRules,
  guestMigrateCheck,
  guestStart,
  guestShutdown,
  guestReboot,
  snapshotCreate,
  backupCreate,
  guestClone,
  guestMigrate,
  guestConfigUpdate,
  guestCreate,
  guestStop,
  snapshotRollback,
  snapshotDelete,
  backupDelete,
  guestDelete,
];

export const proxmoxConnector = defineConnector({
  type: 'proxmox',
  displayName: 'Proxmox VE',
  version: '1.2.0',
  configSchema: proxmoxConfigSchema,
  secretSchema: proxmoxSecretSchema,
  async createClient(cfg, secrets, tls): Promise<ProxmoxClient> {
    return new ProxmoxClient({
      baseUrl: cfg.baseUrl,
      tokenId: secrets.tokenId,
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
      proxmoxTools.map((t) => t.name),
    );
  },
  tools: proxmoxTools,
});
