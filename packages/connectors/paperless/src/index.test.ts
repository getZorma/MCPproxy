import { inspect } from 'node:util';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { paperlessConfigSchema, paperlessConnector, paperlessSecretSchema } from './index.ts';
import { toolRequirements } from './permissions.ts';

const CATALOGUE = {
  read: [
    'paperless_document_search',
    'paperless_document_get',
    'paperless_document_suggestions',
    'paperless_metadata_list',
    'paperless_statistics',
    'paperless_task_list',
  ],
  write: [
    'paperless_document_update',
    'paperless_document_note_add',
    'paperless_document_upload',
    'paperless_documents_bulk_update',
    'paperless_metadata_create',
  ],
  destructive: ['paperless_document_delete', 'paperless_metadata_delete'],
};

describe('paperless connector', () => {
  it('declares its identity', () => {
    expect(paperlessConnector.type).toBe('paperless');
    expect(paperlessConnector.displayName).toBe('Paperless-ngx');
  });

  it('exposes exactly the tool catalogue with the declared risks', () => {
    const byRisk = { read: [] as string[], write: [] as string[], destructive: [] as string[] };
    for (const tool of paperlessConnector.tools) byRisk[tool.risk].push(tool.name);
    expect(byRisk).toEqual(CATALOGUE);
  });

  it('documents every tool for an LLM caller and maps it to permissions', () => {
    const reqs = toolRequirements();
    for (const tool of paperlessConnector.tools) {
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
    expect(Object.keys(reqs).sort()).toEqual(paperlessConnector.tools.map((t) => t.name).sort());
  });

  it('tells the model about the two-step confirmation of destructive tools', () => {
    for (const tool of paperlessConnector.tools.filter((t) => t.risk === 'destructive')) {
      expect(tool.description, tool.name).toContain('confirmation_token');
      expect(Object.keys(z.toJSONSchema(tool.input, { io: 'input' }).properties ?? {})).toContain(
        'confirmation_token',
      );
    }
  });

  describe('config and secret schemas', () => {
    it('accepts https URLs only', () => {
      expect(
        paperlessConfigSchema.safeParse({ baseUrl: 'https://paperless.example.com' }).success,
      ).toBe(true);
      expect(
        paperlessConfigSchema.safeParse({ baseUrl: 'http://paperless.example.com' }).success,
      ).toBe(false);
    });

    it('validates the token shape', () => {
      expect(paperlessSecretSchema.safeParse({ apiToken: 'a'.repeat(40) }).success).toBe(true);
      expect(paperlessSecretSchema.safeParse({ apiToken: 'short' }).success).toBe(false);
      expect(paperlessSecretSchema.safeParse({ apiToken: 'has space in it 12345' }).success).toBe(
        false,
      );
    });

    it('keeps the token out of the client representation', async () => {
      const token = 'abcd1234'.repeat(5);
      const client = await paperlessConnector.createClient(
        { baseUrl: 'https://paperless.example.com' },
        { apiToken: token },
        { mode: 'system' },
      );
      try {
        expect(JSON.stringify(client)).not.toContain(token);
        expect(inspect(client)).not.toContain(token);
        expect(String(Object.values(client))).not.toContain(token);
      } finally {
        await paperlessConnector.disposeClient!(client);
      }
    });
  });
});
