import { inspect } from 'node:util';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { proxmoxConfigSchema, proxmoxConnector, proxmoxSecretSchema } from './index.ts';
import { toolRequirements } from './permissions.ts';

const CATALOGUE = {
  read: [
    'pve_cluster_status',
    'pve_node_list',
    'pve_node_status',
    'pve_resource_list',
    'pve_guest_list',
    'pve_guest_status',
    'pve_guest_config',
    'pve_guest_agent_info',
    'pve_snapshot_list',
    'pve_storage_list',
    'pve_storage_content',
    'pve_backup_list',
    'pve_backup_job_list',
    'pve_task_list',
    'pve_task_status',
    'pve_task_log',
    'pve_network_list',
    'pve_firewall_rules',
    'pve_guest_migrate_check',
  ],
  write: [
    'pve_guest_start',
    'pve_guest_shutdown',
    'pve_guest_reboot',
    'pve_snapshot_create',
    'pve_backup_create',
    'pve_guest_clone',
    'pve_guest_migrate',
    'pve_guest_config_update',
    'pve_guest_create',
  ],
  destructive: [
    'pve_guest_stop',
    'pve_snapshot_rollback',
    'pve_snapshot_delete',
    'pve_backup_delete',
    'pve_guest_delete',
  ],
};

describe('proxmox connector', () => {
  it('declares its identity', () => {
    expect(proxmoxConnector.type).toBe('proxmox');
    expect(proxmoxConnector.version).toBe('1.2.0');
  });

  it('exposes exactly the tool catalogue with the declared risks', () => {
    const byRisk = { read: [] as string[], write: [] as string[], destructive: [] as string[] };
    for (const tool of proxmoxConnector.tools) byRisk[tool.risk].push(tool.name);
    expect(byRisk).toEqual(CATALOGUE);
  });

  it('documents every tool for an LLM caller and maps it to privileges', () => {
    const reqs = toolRequirements(9);
    for (const tool of proxmoxConnector.tools) {
      expect(tool.title.length, tool.name).toBeGreaterThan(3);
      expect(tool.description.length, tool.name).toBeGreaterThan(120);
      expect(reqs, tool.name).toHaveProperty(tool.name);
      // Every input converts to JSON Schema and documents its properties.
      const schema = z.toJSONSchema(tool.input, { io: 'input' }) as {
        properties?: Record<string, { description?: string }>;
      };
      for (const [prop, def] of Object.entries(schema.properties ?? {})) {
        expect(def.description, `${tool.name}.${prop}`).toBeTruthy();
      }
    }
    expect(Object.keys(reqs).sort()).toEqual(proxmoxConnector.tools.map((t) => t.name).sort());
  });

  describe('guest create and config update schemas', () => {
    type JsonSchema = {
      properties?: Record<string, JsonSchema & { description?: string }>;
      description?: string;
    };
    const tool = (name: string) => proxmoxConnector.tools.find((t) => t.name === name)!;
    const schemaOf = (name: string) =>
      z.toJSONSchema(tool(name).input, { io: 'input' }) as JsonSchema;
    const features = (name: string): JsonSchema => {
      const root = schemaOf(name);
      const holder = name === 'pve_guest_config_update' ? root.properties!.changes! : root;
      return holder.properties!.features!;
    };

    const propertyNames = (schema: JsonSchema): string[] =>
      Object.entries(schema.properties ?? {}).flatMap(([key, def]) => [key, ...propertyNames(def)]);

    it('mentions the new options in the model-facing descriptions', () => {
      const update = tool('pve_guest_config_update').description;
      for (const word of [
        'features',
        'nesting',
        'startup',
        'onboot',
        'protection',
        'swap',
        'agent',
        'sockets',
        'machine',
        'bios',
        'ostype',
        'numa',
        'tablet',
        'hotplug',
      ]) {
        expect(update, `pve_guest_config_update description mentions ${word}`).toContain(word);
      }
      const create = tool('pve_guest_create').description;
      for (const word of ['features', 'startup', 'onboot', 'protection', 'nesting']) {
        expect(create, `pve_guest_create description mentions ${word}`).toContain(word);
      }
    });

    it('documents every property of changes and of the nested features objects', () => {
      const changes = schemaOf('pve_guest_config_update').properties!.changes!;
      const changeProps = Object.entries(changes.properties ?? {});
      expect(changeProps.length).toBeGreaterThan(15);
      for (const [prop, def] of changeProps) {
        expect(def.description?.trim(), `changes.${prop}`).toBeTruthy();
      }
      for (const name of ['pve_guest_create', 'pve_guest_config_update']) {
        const f = features(name);
        expect(f.description?.trim(), `${name} features`).toBeTruthy();
        expect(Object.keys(f.properties ?? {}).sort(), `${name} features keys`).toEqual([
          'nesting',
        ]);
        for (const [prop, def] of Object.entries(f.properties!)) {
          expect(def.description?.trim(), `${name} features.${prop}`).toBeTruthy();
        }
      }
    });

    it('never exposes unprivileged, and update has no creation-only keys', () => {
      for (const name of ['pve_guest_create', 'pve_guest_config_update']) {
        // As a property name anywhere in the schema (descriptions may explain unprivileged
        // containers).
        expect(propertyNames(schemaOf(name)), name).not.toContain('unprivileged');
        expect(tool(name).risk, name).toBe('write');
      }
      const update = schemaOf('pve_guest_config_update');
      const keys = [
        ...Object.keys(update.properties ?? {}),
        ...Object.keys(update.properties!.changes!.properties ?? {}),
      ];
      for (const creationOnly of [
        'template',
        'storage',
        'disk_gb',
        'ssh_public_keys',
        'unprivileged',
      ]) {
        expect(keys, `update exposes ${creationOnly}`).not.toContain(creationOnly);
      }
    });
  });

  it('never exposes forbidden capabilities', () => {
    const names = proxmoxConnector.tools.map((t) => t.name).join(' ');
    expect(names).not.toMatch(/exec|file|password|console|vnc|term|access|apt|cert|ceph|remote/);
    for (const tool of proxmoxConnector.tools) {
      const props = Object.keys(
        (z.toJSONSchema(tool.input, { io: 'input' }) as { properties?: object }).properties ?? {},
      );
      for (const bad of [
        'skiplock',
        'args',
        'hookscript',
        'hostpci',
        'usb',
        'all',
        'pool_all',
        'script',
        'dumpdir',
        'tmpdir',
        'force',
      ]) {
        expect(props, `${tool.name} exposes ${bad}`).not.toContain(bad);
      }
    }
  });

  it('requires two-step confirmation arguments on destructive tools only', () => {
    for (const tool of proxmoxConnector.tools) {
      const props = Object.keys(
        (z.toJSONSchema(tool.input, { io: 'input' }) as { properties?: object }).properties ?? {},
      );
      expect(props.includes('confirmation_token'), tool.name).toBe(tool.risk === 'destructive');
    }
  });

  it('accepts https base URLs only', () => {
    expect(proxmoxConfigSchema.safeParse({ baseUrl: 'https://pve.example.com:8006' }).success).toBe(
      true,
    );
    expect(proxmoxConfigSchema.safeParse({ baseUrl: 'http://pve.example.com:8006' }).success).toBe(
      false,
    );
  });

  it('validates the token id and secret format', () => {
    const good = { tokenId: 'mcp@pve!gateway', tokenSecret: 's' };
    expect(proxmoxSecretSchema.safeParse(good).success).toBe(true);
    expect(proxmoxSecretSchema.safeParse({ ...good, tokenId: 'mcp' }).success).toBe(false);
    expect(proxmoxSecretSchema.safeParse({ ...good, tokenId: 'mcp@pve' }).success).toBe(false);
    expect(proxmoxSecretSchema.safeParse({ ...good, tokenId: 'a@b!c!d' }).success).toBe(false);
    expect(proxmoxSecretSchema.safeParse({ ...good, tokenSecret: 'a b' }).success).toBe(false);
    expect(proxmoxSecretSchema.safeParse({ ...good, tokenSecret: 'a\nb' }).success).toBe(false);
  });

  it('creates a client with a normalised base URL and hides the secret', async () => {
    const client = await proxmoxConnector.createClient(
      { baseUrl: 'https://pve.example.com/' },
      { tokenId: 'mcp@pve!gateway', tokenSecret: 'super-secret-value' },
      { mode: 'system' },
    );
    try {
      expect(client.baseUrl).toBe('https://pve.example.com:8006/api2/json');
      expect(client.tokenUser).toBe('mcp@pve');
      expect(JSON.stringify(client)).not.toContain('super-secret-value');
      expect(inspect(client, { showHidden: true, depth: 5 })).not.toContain('super-secret-value');
      expect(Object.values(client).join(' ')).not.toContain('super-secret-value');
    } finally {
      await proxmoxConnector.disposeClient!(client);
    }
  });

  it('refuses invalid TLS settings when creating a client', async () => {
    await expect(
      proxmoxConnector.createClient(
        { baseUrl: 'https://pve.example.com' },
        { tokenId: 'mcp@pve!gateway', tokenSecret: 's' },
        { mode: 'pinned' },
      ),
    ).rejects.toThrow(/fingerprint/);
  });
});
