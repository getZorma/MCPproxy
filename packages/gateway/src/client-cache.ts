import type { SecretBox } from '@zorma/auth';
import { type AnyConnectorDefinition, type Logger, noopLogger } from '@zorma/connector-sdk';
import { getRuntime } from '@zorma/shared';
import type { GatewayInstance } from './types.ts';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    /** Connector clients per instance, shared by every gateway in the process. */
    gatewayClientCache?: ClientCache;
  }
}

/** AAD used to seal an instance's upstream secrets. */
export function instanceSecretsAad(instanceId: string): string {
  return instanceId;
}

export interface ClientLease {
  client: unknown;
  release(): void;
}

interface Entry {
  instanceId: string;
  revision: number;
  connector: AnyConnectorDefinition;
  client: Promise<unknown>;
  inflight: number;
  lastUsed: number;
  /** Set once the entry is replaced or evicted; disposal waits for in-flight calls. */
  retired: boolean;
  disposed: boolean;
}

export interface ClientCacheOptions {
  drainMs?: number;
  idleMs?: number;
  sweepIntervalMs?: number;
  log?: Logger;
  now?: () => number;
}

/**
 * Connector clients keyed by instance id + revision. A client is built once per revision (secrets
 * decrypted with AAD = instance id). A newer revision swaps the client; the old one is disposed
 * after a drain period and once its in-flight calls have finished. Idle clients are disposed.
 */
export class ClientCache {
  private readonly entries = new Map<string, Entry>();
  private readonly retired = new Set<Entry>();
  private readonly drainMs: number;
  private readonly idleMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private readonly sweepIntervalMs: number;

  constructor(options: ClientCacheOptions = {}) {
    this.drainMs = options.drainMs ?? 30_000;
    this.idleMs = options.idleMs ?? 15 * 60_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    this.log = options.log ?? noopLogger;
    this.now = options.now ?? Date.now;
  }

  /** Number of live (non-retired) clients; for tests and diagnostics. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Returns the client for this instance revision, building it on first use. Concurrent callers
   * share one build. A failed build is not cached.
   */
  async acquire(
    instance: GatewayInstance,
    connector: AnyConnectorDefinition,
    secretBox: SecretBox,
  ): Promise<ClientLease> {
    this.ensureSweeper();
    let entry = this.entries.get(instance.id);
    if (entry && (instance.revision > entry.revision || entry.connector !== connector)) {
      this.retire(entry);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        instanceId: instance.id,
        revision: instance.revision,
        connector,
        client: buildClient(instance, connector, secretBox),
        inflight: 0,
        lastUsed: this.now(),
        retired: false,
        disposed: false,
      };
      this.entries.set(instance.id, entry);
      const built = entry;
      built.client.catch(() => {
        if (this.entries.get(built.instanceId) === built) this.entries.delete(built.instanceId);
        built.disposed = true;
      });
    }
    // An older revision than the cached one (out-of-order read) uses the newer client.
    entry.inflight++;
    entry.lastUsed = this.now();
    const current = entry;
    let client: unknown;
    try {
      client = await current.client;
    } catch (error) {
      current.inflight--;
      throw error;
    }
    let released = false;
    return {
      client,
      release: () => {
        if (released) return;
        released = true;
        current.inflight--;
        current.lastUsed = this.now();
        if (current.retired && current.inflight === 0) void this.dispose(current);
      },
    };
  }

  /** Disposes every client immediately. */
  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    const all = [...this.entries.values(), ...this.retired];
    this.entries.clear();
    this.retired.clear();
    await Promise.all(all.map((e) => this.dispose(e)));
  }

  /** Disposes clients idle for longer than the idle timeout. Runs periodically. */
  sweep(): void {
    const cutoff = this.now() - this.idleMs;
    for (const entry of this.entries.values()) {
      if (entry.inflight === 0 && entry.lastUsed <= cutoff) {
        this.entries.delete(entry.instanceId);
        void this.dispose(entry);
      }
    }
  }

  private retire(entry: Entry): void {
    if (this.entries.get(entry.instanceId) === entry) this.entries.delete(entry.instanceId);
    entry.retired = true;
    this.retired.add(entry);
    const timer = setTimeout(() => {
      this.retired.delete(entry);
      if (entry.inflight === 0) void this.dispose(entry);
      // Otherwise the last release() disposes it.
    }, this.drainMs);
    timer.unref?.();
  }

  private async dispose(entry: Entry): Promise<void> {
    if (entry.disposed) return;
    entry.disposed = true;
    this.retired.delete(entry);
    try {
      const client = await entry.client;
      await entry.connector.disposeClient?.(client);
    } catch (error) {
      this.log.warn('connector client disposal failed', {
        instanceId: entry.instanceId,
        revision: entry.revision,
        error: errorName(error),
      });
    }
  }

  private ensureSweeper(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }
}

async function buildClient(
  instance: GatewayInstance,
  connector: AnyConnectorDefinition,
  secretBox: SecretBox,
): Promise<unknown> {
  if (instance.sealedSecrets === null) throw new Error('instance has no secrets');
  const plaintext = await secretBox.open(instance.sealedSecrets, instanceSecretsAad(instance.id));
  let secretsJson: unknown;
  try {
    secretsJson = JSON.parse(plaintext.toString('utf8'));
  } finally {
    plaintext.fill(0);
  }
  const config = connector.configSchema.parse(instance.config);
  const secrets = connector.secretSchema.parse(secretsJson);
  return connector.createClient(config, secrets, instance.tls);
}

/** Error class name only; messages may contain upstream details or secrets. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The process-wide cache on the `zorma.runtime` object; `options` apply when it is created. */
export function sharedClientCache(options: ClientCacheOptions = {}): ClientCache {
  const runtime = getRuntime();
  return (runtime.gatewayClientCache ??= new ClientCache(options));
}
