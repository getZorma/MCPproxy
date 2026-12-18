import { formatFingerprint, inspectPeerCertificate } from '@zorma/connector-sdk';
import type {
  ObservedCertificate,
  ProbeFailureKind,
  ProbeResult,
  ProbeStep,
  ProbeWarning,
} from '@zorma/connector-sdk';
import { SCOPE_PROBE_ID } from './client.ts';
import type { PatchMonClient } from './client.ts';
import { isIpRefusal, toPatchMonError } from './errors.ts';
import type { PatchMonError } from './errors.ts';
import type { HostList } from './kit.ts';
import { capabilityMatrix } from './permissions.ts';
import type { Scope } from './permissions.ts';

function kindOf(err: PatchMonError): ProbeFailureKind {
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
 * Connection test. PatchMon has no endpoint that lists a key's scopes, so each scope is tried:
 *
 * 1. `GET /hosts?include=stats` authenticates and needs `host:get` (a 403 for the scope still
 *    proves the credentials valid). It also yields the facts.
 * 2. `DELETE /hosts/zorma-scope-check` needs `host:delete`. The id is not a UUID: PatchMon checks
 *    the scope first (403 without it) and then refuses the id with 400 before it looks up or
 *    deletes anything, so nothing is changed.
 */
export async function probe(
  client: PatchMonClient,
  signal: AbortSignal,
  toolNames: string[],
): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const warnings: ProbeWarning[] = [];
  const facts: Record<string, string | number | boolean | null> = {};
  const held: Partial<Record<Scope, boolean>> = {};

  let started = Date.now();
  let hosts: HostList | undefined;
  try {
    hosts = await client.get<HostList>({}, { query: { include: 'stats' }, signal });
    held['host:get'] = true;
    steps.push({ name: 'authentication', status: 'ok', durationMs: Date.now() - started });
  } catch (err) {
    const e = toPatchMonError(err);
    if (e.code === 'permission_denied' && !isIpRefusal(e)) {
      held['host:get'] = false;
      steps.push({
        name: 'authentication',
        status: 'ok',
        durationMs: Date.now() - started,
        message: 'The API key is valid but may not read hosts (scope host:get missing).',
      });
    } else {
      steps.push({
        name: 'authentication',
        status: 'failed',
        durationMs: Date.now() - started,
        message: e.message,
      });
      steps.push({ name: 'delete_scope', status: 'skipped' });
      let certificate = e.certificate;
      if (e.code === 'tls_error' && !certificate) {
        certificate = (
          await inspectPeerCertificate(client.origin, { signal, timeoutMs: 5_000 }).catch(
            () => undefined,
          )
        )?.certificate;
      }
      return {
        ok: false,
        kind: kindOf(e),
        message:
          e.code === 'tls_error' && certificate
            ? `${e.message} Presented certificate: ${certText(certificate)}.`
            : e.message,
        ...(certificate
          ? { observedFingerprintSha256: certificate.fingerprintSha256, certificate }
          : {}),
        steps,
      };
    }
  }

  started = Date.now();
  try {
    await client.call('DELETE', { hostId: SCOPE_PROBE_ID }, { signal });
    // A 2xx here would mean the server accepted a non-UUID id: do not guess.
    steps.push({
      name: 'delete_scope',
      status: 'failed',
      durationMs: Date.now() - started,
      message: 'Unexpected answer; whether the key may delete hosts is unknown.',
    });
  } catch (err) {
    const e = toPatchMonError(err);
    if (e.code === 'invalid_argument') {
      held['host:delete'] = true;
      steps.push({ name: 'delete_scope', status: 'ok', durationMs: Date.now() - started });
    } else if (e.code === 'permission_denied') {
      held['host:delete'] = false;
      steps.push({ name: 'delete_scope', status: 'ok', durationMs: Date.now() - started });
    } else {
      steps.push({
        name: 'delete_scope',
        status: 'failed',
        durationMs: Date.now() - started,
        message: e.message,
      });
    }
  }
  if (held['host:delete'] === undefined) {
    warnings.push({
      code: 'delete_scope_unknown',
      message:
        'Could not find out whether the API key may delete hosts; patchmon_host_delete is shown as not allowed.',
    });
  }

  facts.scope_host_get = held['host:get'] ?? null;
  facts.scope_host_delete = held['host:delete'] ?? null;
  const list = Array.isArray(hosts?.hosts) ? hosts.hosts : undefined;
  if (list) {
    facts.hosts_total = list.length;
    facts.hosts_security_required = list.filter((h) => (h.security_updates_count ?? 0) > 0).length;
    facts.hosts_needing_updates = list.filter((h) => (h.updates_count ?? 0) > 0).length;
    facts.hosts_needs_reboot = list.filter((h) => h.needs_reboot === true).length;
    if (list.length === 0) {
      warnings.push({
        code: 'no_hosts',
        message: 'PatchMon reports no hosts yet. Enroll agents in PatchMon first.',
      });
    }
  }

  if (held['host:get'] === false) {
    warnings.push({
      code: 'no_read_scope',
      message:
        'The API key lacks the scope host:get, so no tool works. Create a key with "host: get" in PatchMon (Settings → Integrations).',
    });
  }
  if (held['host:delete'] === true) {
    warnings.push({
      code: 'delete_scope',
      message:
        'The API key may delete hosts (scope host:delete). That is only needed for patchmon_host_delete; a key with "host: get" alone is safer.',
    });
  }

  const certificate = client.observedCertificate();
  if (client.tls.mode === 'insecure') {
    warnings.push({
      code: 'tls_insecure',
      message: `TLS verification is disabled for this instance. Consider "pinned" mode with the presented certificate: ${certificate ? certText(certificate) : 'unknown'}.`,
    });
  }

  const capabilities = capabilityMatrix(held, toolNames);
  const usable = capabilities.filter((c) => c.status === 'allowed').length;
  return {
    ok: true,
    message: `Connected to PatchMon with API key "${client.tokenKey}"${list ? ` (${list.length} hosts)` : ''}; the key can use ${usable} of ${capabilities.length} tools.`,
    steps,
    warnings,
    capabilities,
    facts,
    ...(certificate ? { certificate } : {}),
  };
}
