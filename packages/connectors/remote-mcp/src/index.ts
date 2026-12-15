import { defineConnector } from '@zorma/connector-sdk';
import { RemoteMcpClient } from './client.ts';
import { probe } from './probe.ts';
import { checkRemoteMcpInput, remoteMcpConfigSchema, remoteMcpSecretSchema } from './schema.ts';

export { REMOTE_MCP_MAX_CONNECTIONS, RemoteMcpClient } from './client.ts';
export type { ForwardOptions, RemoteMcpAuth, RemoteMcpClientOptions } from './client.ts';
export { PROBE_PROTOCOL_VERSION } from './probe.ts';
export {
  checkRemoteMcpInput,
  isAllowedHeaderName,
  isPlainHttp,
  remoteMcpConfigSchema,
  remoteMcpSecretSchema,
} from './schema.ts';
export type { RemoteMcpConfig, RemoteMcpSecrets } from './schema.ts';

/** Connector type id of a remote MCP server that the gateway only proxies (`connector_types.id`). */
export const REMOTE_MCP_CONNECTOR_TYPE = 'remote-mcp';

/**
 * An existing MCP server (Streamable HTTP) that the gateway forwards to instead of serving tools
 * of its own: the caller's gateway token is checked and removed, the instance's upstream
 * credential (a static token in a configurable header, or a gateway-managed OAuth access token)
 * is added. Passthrough connector: no tool catalogue, all-or-nothing access.
 */
export const remoteMcpConnector = defineConnector({
  type: REMOTE_MCP_CONNECTOR_TYPE,
  displayName: 'Remote MCP server',
  version: '1.0.0',
  configSchema: remoteMcpConfigSchema,
  secretSchema: remoteMcpSecretSchema,
  passthrough: true,
  allowPlainHttp: true,
  checkInput: checkRemoteMcpInput,
  async createClient(cfg, secrets, tls, runtime): Promise<RemoteMcpClient> {
    return new RemoteMcpClient({
      endpoint: cfg.baseUrl,
      tls,
      auth:
        cfg.auth === 'token'
          ? {
              mode: 'token',
              headerName: cfg.headerName,
              headerScheme: cfg.headerScheme,
              token: secrets.token ?? '',
            }
          : { mode: 'oauth', ...(runtime?.accessTokens && { accessTokens: runtime.accessTokens }) },
    });
  },
  async disposeClient(client) {
    await client.close();
  },
  testConnection(client, signal) {
    return probe(client, signal);
  },
  tools: [],
});
