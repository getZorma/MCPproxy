import { describe, expect, it } from 'vitest';
import { proxmoxConfigSchema, proxmoxConnector, proxmoxSecretSchema } from './index.ts';

describe('proxmox connector', () => {
  it('declares its identity', () => {
    expect(proxmoxConnector.type).toBe('proxmox');
    expect(proxmoxConnector.tools).toEqual([]);
  });

  it('accepts https base URLs only', () => {
    expect(proxmoxConfigSchema.safeParse({ baseUrl: 'https://pve.example.com:8006' }).success).toBe(
      true,
    );
    expect(proxmoxConfigSchema.safeParse({ baseUrl: 'http://pve.example.com:8006' }).success).toBe(
      false,
    );
  });

  it('validates the token id format', () => {
    const good = { tokenId: 'mcp@pve!gateway', tokenSecret: 's' };
    expect(proxmoxSecretSchema.safeParse(good).success).toBe(true);
    expect(proxmoxSecretSchema.safeParse({ ...good, tokenId: 'mcp' }).success).toBe(false);
  });

  it('builds the PVEAPIToken header', async () => {
    const client = await proxmoxConnector.createClient(
      { baseUrl: 'https://pve.example.com:8006/' },
      { tokenId: 'mcp@pve!gateway', tokenSecret: 'secret' },
      { mode: 'system' },
    );
    expect(client.baseUrl).toBe('https://pve.example.com:8006');
    expect(client.authorization()).toBe('PVEAPIToken=mcp@pve!gateway=secret');
  });
});
