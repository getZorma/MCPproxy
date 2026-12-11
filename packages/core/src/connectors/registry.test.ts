import { describe, expect, it } from 'vitest';
import { createFakeConnector } from '../testing.ts';
import {
  createConnectorRegistry,
  getConnector,
  listConnectorDescriptions,
  listConnectors,
} from './registry.ts';

describe('connector registry', () => {
  it('looks connectors up by type', () => {
    const { connector } = createFakeConnector();
    const registry = createConnectorRegistry([connector]);
    expect(registry.get('fake')).toBe(connector);
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.list()).toEqual([connector]);
    expect(registry.describe('fake')?.fields.length).toBeGreaterThan(0);
  });

  it('rejects duplicate types', () => {
    const { connector } = createFakeConnector();
    expect(() => createConnectorRegistry([connector, connector])).toThrow(/Duplicate/);
  });

  it('knows the compiled-in connectors', () => {
    expect(getConnector('proxmox')?.displayName).toBe('Proxmox VE');
    expect(listConnectors().map((c) => c.type)).toContain('proxmox');
    expect(listConnectorDescriptions().find((d) => d.type === 'proxmox')?.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'baseUrl', kind: 'url', secret: false }),
        expect.objectContaining({ name: 'tokenSecret', secret: true }),
      ]),
    );
  });
});
