import type { SecretBox } from '@zorma/auth';
import {
  type AnyConnectorDefinition,
  type ClientRuntime,
  type Logger,
  noopLogger,
  type UpstreamTargets,
  withUpstreamTargets,
} from '@zorma/connector-sdk';
import { instanceSecretAad } from '@zorma/core';
import { getRuntime } from '@zorma/shared';
import type { GatewayInstance } from './types.ts';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    /** Connector clients per instance, shared by every gateway in the process. */
    gatewayClientCache?: ClientCache;
  }
}

export interface ClientLease {
  client: unknown;
  release(): void;
}

interface Entry {
  instanceId: string;
  revision: number;
  /** Target-address policy the client was built under. */
  targets: UpstreamTargets;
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
 * decrypted with `instanceSecretAad(id)` from `@zorma/core`). A newer revision swaps the client; the old one is disposed
 * after a drain period and once its in-flight calls have finished. Idle clients are disposed.
 *
 * The target-address policy (`instance.tls.targets`) is part of the key: a client's connections
 * are bound to the policy it was built under, so a changed policy always gets a new client.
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
    /**
     * What the connector gets besides config and secrets (`ClientRuntime`, e.g. the instance's
     * access-token source). Called only when a client is built; the result is not part of the
     * key, so it must not depend on anything but the instance id.
     */
    runtime?: () => ClientRuntime,
  ): Promise<ClientLease> {
    this.ensureSweeper();
    const targets = targetsOf(instance);
    let entry = this.entries.get(instance.id);
    if (
      entry &&
      (instance.revision > entry.revision ||
        entry.connector !== connector ||
        entry.targets !== targets)
    ) {
      this.retire(entry);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        instanceId: instance.id,
        revision: instance.revision,
        targets,
        connector,
        client: buildClient(instance, connector, secretBox, runtime),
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
  runtime: (() => ClientRuntime) | undefined,
): Promise<unknown> {
  if (instance.sealedSecrets === null) throw new Error('instance has no secrets');
  const plaintext = await secretBox.open(instance.sealedSecrets, instanceSecretAad(instance.id));
  let secretsJson: unknown;
  try {
    secretsJson = JSON.parse(plaintext.toString('utf8'));
  } finally {
    plaintext.fill(0);
  }
  const config = connector.configSchema.parse(instance.config);
  const secrets = connector.secretSchema.parse(secretsJson);
  // The policy travels in `instance.tls`; the ambient context covers a connector that builds its
  // dispatcher without passing the TLS object through unchanged.
  const extra = runtime?.();
  return withUpstreamTargets(targetsOf(instance), () =>
    extra === undefined
      ? connector.createClient(config, secrets, instance.tls)
      : connector.createClient(config, secrets, instance.tls, extra),
  );
}

/** The target-address policy of an instance's connections; absent means unrestricted. */
export function targetsOf(instance: Pick<GatewayInstance, 'tls'>): UpstreamTargets {
  return instance.tls.targets === 'public' ? 'public' : 'any';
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
