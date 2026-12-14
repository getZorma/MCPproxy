import { describe, expect, it } from 'vitest';
import { createFakeConnector, createFakeEndpointConnector } from '../testing.ts';
import { describeConnector } from './describe.ts';
import { createConnectorRegistry } from './registry.ts';

describe('describeConnector', () => {
  const { connector } = createFakeConnector();
  const description = describeConnector(connector);

  it('lists config fields, then secret fields', () => {
    expect(description.type).toBe('fake');
    expect(description.displayName).toBe('Fake system');
    expect(description.fields.map((f) => [f.name, f.secret])).toEqual([
      ['baseUrl', false],
      ['region', false],
      ['retries', false],
      ['verbose', false],
      ['token', true],
    ]);
  });

  it('maps kinds, labels and placeholders', () => {
    const byName = Object.fromEntries(description.fields.map((f) => [f.name, f]));
    expect(byName.baseUrl).toMatchObject({
      kind: 'url',
      required: true,
      title: 'Base URL',
      description: 'API origin',
      placeholder: 'https://fake.example.test:8006',
    });
    expect(byName.region).toMatchObject({
      kind: 'enum',
      required: false,
      options: ['eu', 'us'],
      defaultValue: 'eu',
    });
    expect(byName.retries).toMatchObject({ kind: 'number', integer: true, min: 0, max: 5 });
    expect(byName.verbose).toMatchObject({ kind: 'boolean', required: false, title: 'verbose' });
    expect(byName.token).toMatchObject({
      kind: 'string',
      required: true,
      secret: true,
      minLength: 8,
    });
  });

  it("names the endpoint keys: baseUrl by default, the connector's own otherwise", () => {
    expect(description.endpointKeys).toEqual(['baseUrl']);
    expect(describeConnector(createFakeEndpointConnector()).endpointKeys).toEqual(['host', 'port']);
  });

  it('marks passthrough connectors', () => {
    expect(description.passthrough).toBe(false);
    expect(describeConnector({ ...connector, passthrough: true, tools: [] }).passthrough).toBe(
      true,
    );
  });

  it('is plain JSON', () => {
    expect(JSON.parse(JSON.stringify(description))).toEqual(description);
  });

  it('rejects field types a form cannot render', async () => {
    const { z } = await import('zod');
    const { connector: base } = createFakeConnector('nested');
    const bad = { ...base, configSchema: z.object({ list: z.array(z.string()) }) };
    expect(() => describeConnector(bad)).toThrow(/Unsupported form field type/);
    expect(() => createConnectorRegistry([bad])).toThrow(/Unsupported/);
  });
});
