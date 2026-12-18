import { inspect } from 'node:util';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { patchmonConfigSchema, patchmonConnector, patchmonSecretSchema } from './index.ts';
import { toolRequirements } from './permissions.ts';

const CATALOGUE = {
  read: [
    'patchmon_host_list',
    'patchmon_fleet_summary',
    'patchmon_host_get',
    'patchmon_host_packages',
    'patchmon_host_report_list',
    'patchmon_host_job_list',
  ],
  write: [],
  destructive: ['patchmon_host_delete'],
};

const KEY = 'patchmon_ae_0123456789abcdef0123456789abcdef';

describe('patchmon connector', () => {
  it('declares its identity', () => {
    expect(patchmonConnector.type).toBe('patchmon');
    expect(patchmonConnector.displayName).toBe('PatchMon');
  });

  it('exposes exactly the tool catalogue with the declared risks', () => {
    const byRisk = { read: [] as string[], write: [] as string[], destructive: [] as string[] };
    for (const tool of patchmonConnector.tools) byRisk[tool.risk].push(tool.name);
    expect(byRisk).toEqual(CATALOGUE);
  });

  it('documents every tool for an LLM caller and maps it to scopes', () => {
    const reqs = toolRequirements();
    for (const tool of patchmonConnector.tools) {
      expect(tool.title.length, tool.name).toBeGreaterThan(3);
      expect(tool.description.length, tool.name).toBeGreaterThan(120);
      expect(reqs, tool.name).toHaveProperty(tool.name);
      const schema = z.toJSONSchema(tool.input, { io: 'input' }) as {
        properties?: Record<string, { description?: string }>;
      };
      for (const [prop, def] of Object.entries(schema.properties ?? {})) {
        expect(def.description, `${tool.name}.${prop}`).toBeTruthy();
      }
    }
    expect(Object.keys(reqs).sort()).toEqual(patchmonConnector.tools.map((t) => t.name).sort());
  });

  it('tells the model about the two-step confirmation of destructive tools', () => {
    for (const tool of patchmonConnector.tools.filter((t) => t.risk === 'destructive')) {
      expect(tool.description, tool.name).toContain('confirmation_token');
      expect(Object.keys(z.toJSONSchema(tool.input, { io: 'input' }).properties ?? {})).toContain(
        'confirmation_token',
      );
    }
  });

  describe('config and secret schemas', () => {
    it('accepts https URLs only', () => {
      expect(
        patchmonConfigSchema.safeParse({ baseUrl: 'https://patchmon.example.com', tokenKey: KEY })
          .success,
      ).toBe(true);
      expect(
        patchmonConfigSchema.safeParse({ baseUrl: 'http://patchmon.example.com', tokenKey: KEY })
          .success,
      ).toBe(false);
    });

    it('refuses a token key that would break Basic auth', () => {
      for (const tokenKey of ['short', 'key:with-colon-inside', 'has space in it 12345']) {
        expect(
          patchmonConfigSchema.safeParse({ baseUrl: 'https://p.example.com', tokenKey }).success,
          tokenKey,
        ).toBe(false);
      }
    });

    it('validates the secret shape', () => {
      expect(patchmonSecretSchema.safeParse({ tokenSecret: 'a'.repeat(64) }).success).toBe(true);
      expect(patchmonSecretSchema.safeParse({ tokenSecret: 'short' }).success).toBe(false);
      expect(patchmonSecretSchema.safeParse({ tokenSecret: 'has space 1234567' }).success).toBe(
        false,
      );
    });

    it('keeps the secret out of the client representation', async () => {
      const secret = 'abcd1234'.repeat(8);
      const client = await patchmonConnector.createClient(
        { baseUrl: 'https://patchmon.example.com', tokenKey: KEY },
        { tokenSecret: secret },
        { mode: 'system' },
      );
      try {
        expect(JSON.stringify(client)).not.toContain(secret);
        expect(inspect(client)).not.toContain(secret);
        expect(String(Object.values(client))).not.toContain(secret);
        expect(JSON.stringify(client)).not.toContain(
          Buffer.from(`${KEY}:${secret}`).toString('base64'),
        );
      } finally {
        await patchmonConnector.disposeClient!(client);
      }
    });
  });
});
