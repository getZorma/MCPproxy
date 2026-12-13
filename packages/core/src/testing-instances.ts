import type { SealedSecret, SecretBox } from '@zorma/auth';
import {
  defineConnector,
  defineTool,
  ok as okResult,
  type ProbeResult,
  type UpstreamTls,
} from '@zorma/connector-sdk';
import { z } from 'zod';

/** Reversible byte flip so stored test ciphertexts do not contain the plaintext. */
function scramble(bytes: Buffer): Buffer {
  return Buffer.from(bytes.map((b) => b ^ 0x5a));
}

/**
 * Test double for `SecretBox`: reversible, binds the AAD like the real one, and is not
 * encryption. Never use outside tests.
 */
export class FakeSecretBox implements SecretBox {
  readonly sealed: Array<{ aad: string; plaintext: string }> = [];

  async seal(plaintext: Uint8Array, aad: string): Promise<SealedSecret> {
    const text = Buffer.from(plaintext).toString('utf8');
    this.sealed.push({ aad, plaintext: text });
    return { keyId: 'test-key', ciphertext: scramble(Buffer.from(JSON.stringify({ aad, text }))) };
  }

  async open(sealed: SealedSecret, aad: string): Promise<Buffer> {
    const parsed = JSON.parse(scramble(sealed.ciphertext).toString('utf8')) as {
      aad: string;
      text: string;
    };
    if (parsed.aad !== aad) throw new Error('AAD mismatch');
    return Buffer.from(parsed.text, 'utf8');
  }
}

export type FakeBehaviour = 'ok' | 'auth_fail' | 'throw' | 'hang' | 'tls_fail';

/** A small connector with every kind of form field, for service tests. */
export function createFakeConnector(type = 'fake') {
  const state = {
    behaviour: 'ok' as FakeBehaviour,
    created: [] as Array<{ config: unknown; secrets: unknown; tls: UpstreamTls }>,
    disposed: 0,
  };

  const connector = defineConnector({
    type,
    displayName: 'Fake system',
    version: '1.0.0',
    configSchema: z.object({
      baseUrl: z.url().meta({
        title: 'Base URL',
        description: 'API origin',
        placeholder: 'https://fake.example.test:8006',
      }),
      region: z.enum(['eu', 'us']).default('eu').meta({ title: 'Region' }),
      retries: z.number().int().min(0).max(5).optional().meta({ title: 'Retries' }),
      verbose: z.boolean().optional(),
    }),
    secretSchema: z.object({
      token: z.string().min(8).meta({ title: 'Token', description: 'API token' }),
    }),
    async createClient(cfg, secrets, tls): Promise<{ secrets: { token: string } }> {
      state.created.push({ config: cfg, secrets, tls });
      return { secrets };
    },
    async disposeClient() {
      state.disposed++;
    },
    async testConnection(client: { secrets: { token: string } }, signal): Promise<ProbeResult> {
      switch (state.behaviour) {
        case 'ok':
          return { ok: true, version: '9.9' };
        case 'auth_fail':
          // A careless connector that echoes the secret in its message.
          return { ok: false, kind: 'auth', message: `Rejected token ${client.secrets.token}` };
        case 'tls_fail':
          return {
            ok: false,
            kind: 'tls',
            message: 'Untrusted certificate',
            observedFingerprintSha256: 'ab'.repeat(32),
          };
        case 'throw':
          throw new Error(`boom with ${client.secrets.token}`);
        case 'hang':
          await new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
          throw new Error('unreachable');
      }
    },
    tools: [
      defineTool({
        name: 'fake_list',
        title: 'List things',
        description: 'Lists things',
        risk: 'read',
        input: z.object({}),
        handler: async () => okResult('ok'),
      }),
      defineTool({
        name: 'fake_restart',
        title: 'Restart thing',
        description: 'Restarts a thing',
        risk: 'write',
        input: z.object({}),
        handler: async () => okResult('ok'),
      }),
      defineTool({
        name: 'fake_delete',
        title: 'Delete thing',
        description: 'Deletes a thing',
        risk: 'destructive',
        input: z.object({}),
        handler: async () => okResult('ok'),
      }),
      defineTool({
        name: 'fake_purge',
        title: 'Purge things',
        description: 'Purges everything',
        risk: 'destructive',
        input: z.object({}),
        handler: async () => okResult('ok'),
      }),
    ],
  });

  return { connector, state };
}

/**
 * A connector without `baseUrl` whose endpoint is `host` and `port` (like an e-mail server), with
 * `label` as a config key that does not decide where the secret goes.
 */
export function createFakeEndpointConnector(type = 'fake-endpoint') {
  return defineConnector({
    type,
    displayName: 'Fake host system',
    version: '1.0.0',
    endpointKeys: ['host', 'port'],
    configSchema: z.object({
      host: z.string().min(1).meta({ title: 'Host' }),
      port: z.number().int().min(1).max(65535).default(993).meta({ title: 'Port' }),
      label: z.string().optional().meta({ title: 'Label' }),
      limit: z.string().optional().meta({ title: 'Limit' }),
    }),
    // Removing a limit that was set widens what the connector may do.
    configLoosening: (before, after) =>
      before.limit !== undefined && after.limit === undefined ? 'remove the limit' : undefined,
    secretSchema: z.object({
      password: z.string().min(8).meta({ title: 'Password' }),
    }),
    async createClient() {
      return {};
    },
    async testConnection(): Promise<ProbeResult> {
      return { ok: true };
    },
    tools: [
      defineTool({
        name: 'fake_host_list',
        title: 'List things',
        description: 'Lists things',
        risk: 'read',
        input: z.object({}),
        handler: async () => okResult('ok'),
      }),
    ],
  });
}

// A syntactically valid, self-signed certificate generated for tests only.
export const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBtjCCAVugAwIBAgITBmyf1XSXNmY/Owua2eiedgPySjAKBggqhkjOPQQDAjA5
MQswCQYDVQQGEwJVUzEPMA0GA1UEChMGQW1hem9uMRkwFwYDVQQDExBBbWF6b24g
Um9vdCBDQSAzMB4XDTE1MDUyNjAwMDAwMFoXDTQwMDUyNjAwMDAwMFowOTELMAkG
A1UEBhMCVVMxDzANBgNVBAoTBkFtYXpvbjEZMBcGA1UEAxMQQW1hem9uIFJvb3Qg
Q0EgMzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABCmXp8ZBf8ANm+gBG1bG8lKl
ui2yEujSLtf6ycXYqm0fc4E7O5hrOXwzpcVOho6AF2hiRVd9RFgdszflZwjrZt6j
QjBAMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgGGMB0GA1UdDgQWBBSr
ttvXBp43rDCGB5Fwx5zEGbF4wDAKBggqhkjOPQQDAgNJADBGAiEA4IWSoxe3jfkr
BqWTrBqYaGFy+uGh0PsceGUmR5xQnc0CIQD9nPpVZrUrWqW/iANZ0rlmXTPoGWAh
Oi/MPE0VPF3ieQ==
-----END CERTIFICATE-----`;
