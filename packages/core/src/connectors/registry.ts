import type { AnyConnectorDefinition } from '@zorma/connector-sdk';
import { emailConnector } from '@zorma/connector-email';
import { m365MailConnector } from '@zorma/connector-m365-mail';
import { paperlessConnector } from '@zorma/connector-paperless';
import { patchmonConnector } from '@zorma/connector-patchmon';
import { proxmoxConnector } from '@zorma/connector-proxmox';
import { remoteMcpConnector } from '@zorma/connector-remote-mcp';
import { describeConnector, type ConnectorDescription } from './describe.ts';

/** Lookup over a fixed set of connectors. Connectors are compiled in; there is no plugin loading. */
export interface ConnectorRegistry {
  get(type: string): AnyConnectorDefinition | undefined;
  list(): readonly AnyConnectorDefinition[];
  /** Form description of one connector, computed once at registry creation. */
  describe(type: string): ConnectorDescription | undefined;
}

/**
 * Builds a registry. Duplicate types and connectors whose schemas cannot be rendered as a form
 * are rejected here, so such bugs surface at startup rather than on a dashboard request.
 */
export function createConnectorRegistry(
  definitions: readonly AnyConnectorDefinition[],
): ConnectorRegistry {
  const byType = new Map<string, AnyConnectorDefinition>();
  const descriptions = new Map<string, ConnectorDescription>();
  for (const def of definitions) {
    if (byType.has(def.type)) throw new Error(`Duplicate connector type "${def.type}"`);
    byType.set(def.type, def);
    descriptions.set(def.type, describeConnector(def));
  }
  const list = [...definitions];
  return {
    get: (type) => byType.get(type),
    list: () => list,
    describe: (type) => descriptions.get(type),
  };
}

/** Connectors shipped with this build. */
export const compiledInConnectors: readonly AnyConnectorDefinition[] = [
  proxmoxConnector,
  emailConnector,
  paperlessConnector,
  m365MailConnector,
  patchmonConnector,
  remoteMcpConnector,
];

let defaultRegistry: ConnectorRegistry | undefined;

/** The registry over {@link compiledInConnectors}. */
export function getConnectorRegistry(): ConnectorRegistry {
  return (defaultRegistry ??= createConnectorRegistry(compiledInConnectors));
}

export function getConnector(type: string): AnyConnectorDefinition | undefined {
  return getConnectorRegistry().get(type);
}

export function listConnectors(): readonly AnyConnectorDefinition[] {
  return getConnectorRegistry().list();
}

/** Form descriptions of every compiled-in connector, for the "new instance" dialog. */
export function listConnectorDescriptions(): ConnectorDescription[] {
  const registry = getConnectorRegistry();
  return registry.list().flatMap((def) => registry.describe(def.type) ?? []);
}
