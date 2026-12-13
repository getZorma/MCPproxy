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
    expect(getConnector('email')?.displayName).toBe('E-mail (IMAP/SMTP)');
    const email = listConnectorDescriptions().find((d) => d.type === 'email');
    expect(email?.endpointKeys).toEqual(['imapHost', 'imapPort', 'smtpHost', 'smtpPort']);
    expect(email?.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'imapHost', kind: 'string', required: true }),
        expect.objectContaining({ name: 'imapPort', kind: 'number', defaultValue: 993 }),
        expect.objectContaining({
          name: 'imapSecurity',
          kind: 'enum',
          options: ['tls', 'starttls'],
        }),
        expect.objectContaining({ name: 'saveSentCopy', kind: 'boolean', defaultValue: true }),
        expect.objectContaining({ name: 'password', secret: true, required: true }),
      ]),
    );
  });

  it('includes Paperless-ngx with a write-only API token', () => {
    expect(getConnector('paperless')?.displayName).toBe('Paperless-ngx');
    expect(listConnectors().map((c) => c.type)).toContain('paperless');
    expect(listConnectorDescriptions().find((d) => d.type === 'paperless')?.fields).toEqual([
      expect.objectContaining({ name: 'baseUrl', kind: 'url', secret: false }),
      expect.objectContaining({ name: 'apiToken', secret: true }),
    ]);
  });
});
