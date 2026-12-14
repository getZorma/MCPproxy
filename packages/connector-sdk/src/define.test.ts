import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  connectorEndpointKeys,
  defineConnector,
  defineTool,
  isPassthroughClient,
  ok,
  toolError,
} from './index.ts';
import { createTestToolContext } from './testing.ts';

const echo = defineTool<{ prefix: string }, z.ZodObject<{ text: z.ZodString }>>({
  name: 'echo',
  title: 'Echo',
  description: 'Echoes the input',
  risk: 'read',
  input: z.object({ text: z.string() }),
  handler: async (args, ctx) => ok(`${ctx.client.prefix}${args.text}`),
});

function connector(tools = [echo], endpointKeys?: readonly string[]) {
  return defineConnector({
    ...(endpointKeys ? { endpointKeys } : {}),
    type: 'echo',
    displayName: 'Echo',
    version: '1.0.0',
    configSchema: z.object({ prefix: z.string() }),
    secretSchema: z.object({}),
    createClient: async (cfg) => ({ prefix: cfg.prefix }),
    testConnection: async () => ({ ok: true }),
    tools,
  });
}

describe('defineConnector', () => {
  it('runs tool handlers with a test context', async () => {
    const def = connector();
    const client = await def.createClient({ prefix: '> ' }, {}, { mode: 'system' });
    const result = await def.tools[0]!.handler({ text: 'hi' }, createTestToolContext(client));
    expect(result).toEqual({ content: [{ type: 'text', text: '> hi' }] });
  });

  it('rejects duplicate and malformed tool names', () => {
    expect(() => connector([echo, echo])).toThrow(/Duplicate tool/);
    expect(() => connector([{ ...echo, name: 'Bad-Name' }])).toThrow(/Invalid tool name/);
  });

  it('refuses a passthrough connector that declares tools', () => {
    const base = {
      type: 'proxy',
      displayName: 'Proxy',
      version: '1.0.0',
      configSchema: z.object({}),
      secretSchema: z.object({}),
      createClient: async () => ({
        forward: async () => ({ status: 200, headers: {}, body: null }),
      }),
      testConnection: async () => ({ ok: true as const }),
      passthrough: true,
    };
    expect(defineConnector({ ...base, tools: [] }).passthrough).toBe(true);
    expect(() => defineConnector({ ...base, tools: [echo as never] })).toThrow(
      /must not declare tools/,
    );
  });

  it('recognises passthrough clients', () => {
    expect(isPassthroughClient({ forward: async () => undefined })).toBe(true);
    expect(isPassthroughClient({ forward: 'no' })).toBe(false);
    expect(isPassthroughClient(null)).toBe(false);
  });
});

describe('endpoint keys', () => {
  it('defaults to baseUrl', () => {
    expect(connectorEndpointKeys(connector())).toEqual(['baseUrl']);
  });

  it('returns the declared keys', () => {
    expect(connectorEndpointKeys(connector([echo], ['prefix']))).toEqual(['prefix']);
  });

  it('rejects a key that is not in the config schema', () => {
    expect(() => connector([echo], ['host'])).toThrow(/Endpoint key "host"/);
    expect(() => connector([echo], ['prefix', 'port'])).toThrow(/Endpoint key "port"/);
  });
});

describe('config loosening hook', () => {
  it('is optional and passed through as declared', () => {
    expect(connector().configLoosening).toBeUndefined();
    const hook = () => 'loosen it';
    const def = defineConnector({ ...connector(), configLoosening: hook });
    expect(def.configLoosening).toBe(hook);
  });
});

describe('tool results', () => {
  it('serialises objects as text and structured content', () => {
    expect(ok({ a: 1 })).toEqual({
      content: [{ type: 'text', text: '{\n  "a": 1\n}' }],
      structuredContent: { a: 1 },
    });
    expect(ok([1])).not.toHaveProperty('structuredContent');
  });

  it('marks errors', () => {
    expect(toolError('boom')).toEqual({ content: [{ type: 'text', text: 'boom' }], isError: true });
  });
});
