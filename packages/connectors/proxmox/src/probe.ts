import { formatFingerprint, inspectPeerCertificate } from '@zorma/connector-sdk';
import type {
  ObservedCertificate,
  ProbeFailureKind,
  ProbeResult,
  ProbeStep,
  ProbeWarning,
} from '@zorma/connector-sdk';
import type { ProxmoxClient } from './client.ts';
import { toPveError } from './errors.ts';
import type { PveError } from './errors.ts';
import { capabilityMatrix, privilegeWarnings } from './permissions.ts';
import type { PermissionMap } from './permissions.ts';

interface VersionInfo {
  version?: string;
  release?: string;
  repoid?: string;
}

export function majorVersion(v: VersionInfo): number | undefined {
  const m = /^(\d+)\./.exec(v.release ?? v.version ?? '');
  return m ? Number(m[1]) : undefined;
}

function kindOf(err: PveError): ProbeFailureKind {
  switch (err.code) {
    case 'tls_error':
      return 'tls';
    case 'unauthenticated':
    case 'permission_denied':
      return 'auth';
    case 'timeout':
      return 'timeout';
    case 'unavailable':
      return 'network';
    default:
      return 'unexpected';
  }
}

function certText(c: ObservedCertificate): string {
  return `issuer "${c.issuer}", subject "${c.subject}", SHA-256 ${formatFingerprint(c.fingerprintSha256)}`;
}

/**
 * Connection test: `GET /version` → `GET /access/permissions` → `GET /cluster/status` and
 * `GET /nodes`. Version and permissions must succeed; the cluster steps only add facts and
 * warnings (they need Sys.Audit, which a narrowly scoped token may lack).
 */
export async function probe(
  client: ProxmoxClient,
  signal: AbortSignal,
  toolNames: string[],
): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const warnings: ProbeWarning[] = [];
  const facts: Record<string, string | number | boolean | null> = {};

  async function step<T>(name: string, fn: () => Promise<T>): Promise<T | PveError> {
    const started = Date.now();
    try {
      const value = await fn();
      steps.push({ name, status: 'ok', durationMs: Date.now() - started });
      return value;
    } catch (err) {
      const e = toPveError(err);
      steps.push({ name, status: 'failed', durationMs: Date.now() - started, message: e.message });
      return e;
    }
  }
  const failed = (v: unknown): v is PveError => v instanceof Error;
  const skip = (...names: string[]) => {
    for (const name of names) steps.push({ name, status: 'skipped' });
  };

  const version = await step('version', () => client.call<VersionInfo>('version', { signal }));
  if (failed(version)) {
    skip('permissions', 'cluster_status', 'nodes');
    let certificate = version.certificate;
    if (version.code === 'tls_error' && !certificate) {
      certificate = (
        await inspectPeerCertificate(client.origin, { signal, timeoutMs: 5_000 }).catch(
          () => undefined,
        )
      )?.certificate;
    }
    return {
      ok: false,
      kind: kindOf(version),
      message:
        version.code === 'tls_error' && certificate
          ? `${version.message} Presented certificate: ${certText(certificate)}.`
          : version.message,
      ...(certificate
        ? { observedFingerprintSha256: certificate.fingerprintSha256, certificate }
        : {}),
      steps,
    };
  }
  const major = majorVersion(version);
  facts.pve_version = version.version ?? null;
  facts.pve_release = version.release ?? null;
  if (major !== undefined && major < 8) {
    warnings.push({
      code: 'unsupported_version',
      message: `Proxmox VE ${version.release ?? version.version} is older than 8.x; this connector targets 9.x (8.x best effort).`,
    });
  }

  const perms = await step('permissions', () =>
    client.call<PermissionMap>('permissions', { signal }),
  );
  if (failed(perms)) {
    skip('cluster_status', 'nodes');
    return { ok: false, kind: kindOf(perms), message: perms.message, steps, facts };
  }

  const [cluster, nodes] = await Promise.all([
    step('cluster_status', () =>
      client.call<{ type: string; name: string; quorate?: number; nodes?: number }[]>(
        'clusterStatus',
        { signal },
      ),
    ),
    step('nodes', () => client.call<{ node: string; status?: string }[]>('nodes', { signal })),
  ]);
  if (!failed(cluster)) {
    const c = cluster.find((e) => e.type === 'cluster');
    facts.cluster_name = c?.name ?? null;
    facts.quorate = c ? c.quorate === 1 : null;
  } else {
    warnings.push({
      code: 'cluster_status_unavailable',
      message: `Cluster status could not be read (${cluster.message}). pve_cluster_status needs Sys.Audit on /.`,
    });
  }
  if (!failed(nodes)) {
    facts.node_count = nodes.length;
    facts.nodes_online = nodes.filter((n) => n.status === 'online').length;
  }

  warnings.push(...privilegeWarnings(perms, client.tokenId, major));
  const capabilities = capabilityMatrix(perms, toolNames, major);
  if (capabilities.length > 0 && capabilities.every((c) => c.status === 'denied')) {
    warnings.push({
      code: 'no_capabilities',
      message: 'The token cannot run any tool of this connector.',
    });
  }

  const certificate = client.observedCertificate();
  if (client.tls.mode === 'insecure') {
    warnings.push({
      code: 'tls_insecure',
      message: `TLS verification is disabled for this instance. Consider "pinned" mode with the presented certificate: ${certificate ? certText(certificate) : 'unknown'}.`,
    });
  }

  const usable = capabilities.filter((c) => c.status !== 'denied').length;
  return {
    ok: true,
    version: version.version,
    message: `Connected to Proxmox VE ${version.release ?? version.version ?? ''}${typeof facts.node_count === 'number' ? ` with ${facts.node_count} node(s)` : ''}; the token can use ${usable} of ${capabilities.length} tools.`,
    steps,
    warnings,
    capabilities,
    facts,
    ...(certificate ? { certificate } : {}),
  };
}
